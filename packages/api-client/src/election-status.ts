import type {
  QuestionStatus,
  VotingProcessBase,
  VotingProcessQuestion,
  VotingProcessResponse,
  VotingProcessResultsResponse,
} from '@vocdoni/api-types'
import { normalizeQuestionChoiceMeta } from './choice-meta'
import { normalizeOrganizationAddress } from './ids'

/**
 * The backend emits `READY` for a live question at runtime — the same semantic
 * state as `ONGOING`, which is the only name {@link QuestionStatus} declares.
 * Normalize it away at the read boundary so `status === 'ONGOING'` comparisons
 * hold; the wire name `ready` then only exists in the write API
 * (`SetElectionStatusRequest` / `bulkSetQuestionStatus`).
 */
export const normalizeQuestionStatus = (status: string): QuestionStatus =>
  (status === 'READY' ? 'ONGOING' : status) as QuestionStatus

/**
 * Normalizes a process read: question statuses (`READY` → `ONGOING`), choice info
 * (see {@link normalizeQuestionChoiceMeta}) and `orgAddress` (`0x` lowercase hex).
 * Idempotent, so it is safe on data that already went through the client.
 */
export const normalizeVotingProcess = <T extends VotingProcessResponse>(process: T): T => ({
  ...process,
  ...(typeof process.orgAddress === 'string' && process.orgAddress
    ? { orgAddress: normalizeOrganizationAddress(process.orgAddress) }
    : {}),
  questions: process.questions.map((q) =>
    normalizeQuestionChoiceMeta({ ...q, status: normalizeQuestionStatus(q.status) }),
  ),
})

/** Options for {@link computeProcessStatus}. */
export interface ComputeProcessStatusOptions {
  /**
   * The process's scheduled start. While it is ahead, live questions derive as
   * `UPCOMING`: the chain rejects votes before the start, but the wire still
   * says `READY`. Absent or unparseable disables the check.
   */
  startDate?: string | Date | null
  /** The instant to compare `startDate` against. Defaults to now. */
  now?: Date
}

const parseDate = (value: string | Date | null | undefined): Date | undefined => {
  if (!value) return undefined
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/**
 * True when `startDate` is a parseable instant after `now`. Missing or
 * unparseable counts as started, so this can never lock a votable process.
 */
export const isBeforeStart = (startDate: string | Date | null | undefined, now: Date = new Date()): boolean => {
  const start = parseDate(startDate)
  return start !== undefined && start.getTime() > now.getTime()
}

/** Anything that carries a schedule (`startDate` / `endDate`) and/or a real `endedAt`. */
export interface EndDates {
  startDate?: string | Date | null
  endDate?: string | Date | null
  endedAt?: string | Date | null
}

/**
 * When a process's voting actually stopped: `endedAt` when it was ended before
 * its schedule, otherwise the scheduled `endDate`. Falls back to `endDate` when
 * `endedAt` is absent, unparseable, or before `startDate` (cancelled before it
 * began — showing it would render an inverted start–end range); `undefined`
 * when nothing usable parses.
 *
 * The process-level `endedAt` is omitted while any question is still open, so
 * this is the scheduled end for a partly-ended process — see
 * {@link questionsEndedAt} for the end of a subset of its questions (questions
 * carry no scheduled `endDate`).
 */
export const resolveEndDate = (item: EndDates | null | undefined): Date | undefined => {
  const endedAt = parseDate(item?.endedAt)
  const startDate = parseDate(item?.startDate)
  if (endedAt && !(startDate && endedAt < startDate)) return endedAt
  return parseDate(item?.endDate)
}

/**
 * The latest `endedAt` of `questions`: when the last of them stopped. Only
 * defined once every one has a parseable `endedAt` — while any is still open
 * the moment they all stopped is unknown. `undefined` for an empty list.
 */
export const questionsEndedAt = (questions: readonly Pick<EndDates, 'endedAt'>[]): Date | undefined => {
  let latest: Date | undefined
  for (const q of questions) {
    const ended = parseDate(q.endedAt)
    if (!ended) return undefined
    if (!latest || ended > latest) latest = ended
  }
  return latest
}

/**
 * Derive a single {@link QuestionStatus} for a process, by precedence:
 * 1. Any question `ONGOING` → `ONGOING` (loudest running state wins)
 * 2. All questions share the same status → that status (all `RESULTS`, all `PAUSED`)
 * 3. All questions in `{ENDED, RESULTS}` → `ENDED` (some results still computing)
 * 4. No questions or mixed state → `PROCESS_UNKNOWN`
 *
 * Statuses are normalized first (`READY` → `ONGOING`), so raw wire data derives
 * correctly too. A future `options.startDate` turns live questions into
 * `UPCOMING` before the rules run; {@link isLive} / {@link isUpcoming} pass it.
 */
export const computeProcessStatus = (
  questions: VotingProcessQuestion[],
  options: ComputeProcessStatusOptions = {},
): QuestionStatus => {
  if (questions.length === 0) return 'PROCESS_UNKNOWN'

  const beforeStart = isBeforeStart(options.startDate, options.now)
  const statuses = questions.map((q) => {
    // normalizeQuestionStatus already folded the wire's READY into ONGOING, so
    // this covers both names; `QuestionStatus` has no READY left to test for.
    const status = normalizeQuestionStatus(q.status)
    return beforeStart && status === 'ONGOING' ? 'UPCOMING' : status
  })

  if (statuses.includes('ONGOING')) return 'ONGOING'

  const first = statuses[0]
  if (statuses.every((s) => s === first)) return first

  if (statuses.every((s) => s === 'ENDED' || s === 'RESULTS')) return 'ENDED'

  return 'PROCESS_UNKNOWN'
}

/** Derives the process status honouring the process's own `startDate`. */
const processStatus = (process: VotingProcessResponse, now?: Date): QuestionStatus =>
  computeProcessStatus(process.questions, { startDate: process.startDate, now })

/** True when the process is accepting votes (`ONGOING`) as of `now`, default the current time. */
export const isLive = (process: VotingProcessResponse, now?: Date): boolean =>
  processStatus(process, now) === 'ONGOING'

/**
 * True when the process is scheduled but not open (`UPCOMING`): reported as
 * such, or live on the wire with `startDate` still ahead of `now`.
 */
export const isUpcoming = (process: VotingProcessResponse, now?: Date): boolean =>
  processStatus(process, now) === 'UPCOMING'

/** True when all question results are final (`RESULTS`). */
export const hasResults = (process: VotingProcessResponse): boolean =>
  computeProcessStatus(process.questions) === 'RESULTS'

/** True when any question hides its tallies until the vote ends. */
export const isSecretUntilTheEnd = (process: VotingProcessResponse): boolean =>
  process.questions.some((q) => q.secretUntilTheEnd)

/**
 * Ballots cast for the process: the backend's root `voteCount`, else the highest per-question
 * count (legacy processes omit the root). A lower bound on distinct voters; a sum would count
 * one voter once per question.
 */
export const processVoteCount = (results: VotingProcessResultsResponse | null | undefined): number =>
  results?.voteCount ?? results?.questions.reduce((max, q) => Math.max(max, q.voteCount ?? 0), 0) ?? 0

/**
 * The state of a whole vote, as {@link deriveVoteState} derives it from its questions and schedule.
 */
export type VoteState = 'draft' | 'ready' | 'live' | 'paused' | 'closed' | 'canceled'

/**
 * The state of one question of a question-by-question vote. `notOpened`: the vote seems to have ended before it
 * opened. The API keeps no opened-at time, so one that was open but got no votes can read the same.
 */
export type QuestionState = 'toOpen' | 'open' | 'paused' | 'closed' | 'canceled' | 'notOpened'

const TERMINAL: ReadonlySet<QuestionStatus> = new Set<QuestionStatus>(['ENDED', 'RESULTS', 'CANCELED'])

/** True when the question's stored status is final: `ENDED`, `RESULTS` or `CANCELED`. */
export const isTerminalQuestion = (question: Pick<VotingProcessQuestion, 'status'>): boolean =>
  TERMINAL.has(question.status)

// A stored status can lag behind its end time; either one says the question is over.
const isOverQuestion = (question: VotingProcessQuestion): boolean => isTerminalQuestion(question) || !!question.endedAt

const isOpenQuestion = (question: Pick<VotingProcessQuestion, 'status'>): boolean =>
  normalizeQuestionStatus(question.status) === 'ONGOING'

/** Stored statuses go stale after the scheduled end (they are reconciled on a single read only), so the clock wins. */
const hasEndedBySchedule = (process: VotingProcessResponse, now: Date): boolean => {
  if (!process.published) return false
  const end = resolveEndDate(process)
  return !!end && now.getTime() >= end.getTime()
}

// Every question is over, or the schedule ended the vote: nothing is left to vote on.
const isVoteOver = (process: VotingProcessResponse, now: Date): boolean =>
  process.questions.every(isOverQuestion) || hasEndedBySchedule(process, now)

const NO_IDS: ReadonlySet<string> = new Set()

/**
 * Whether the vote was published with every question paused, to be opened one by one (`initialStatus`).
 */
export const isQuestionByQuestion = (process: Pick<VotingProcessBase, 'initialStatus'> | null | undefined): boolean =>
  process?.initialStatus === 'PAUSED'

/**
 * The paused questions a pause holds, i.e. that were open before: the remembered ones when there are any, else the
 * paused questions with votes. Only the single read carries vote counts, so a list item needs the memory.
 */
const pausedHoldIds = (process: VotingProcessResponse, remembered: ReadonlySet<string> = NO_IDS): string[] => {
  if (!isQuestionByQuestion(process)) return []
  const paused = process.questions.filter((question) => question.status === 'PAUSED')
  const fromMemory = paused.filter((question) => remembered.has(question.id))
  const held = fromMemory.length ? fromMemory : paused.filter((question) => (question.results?.voteCount ?? 0) > 0)
  return held.map(({ id }) => id)
}

/**
 * First match wins. Raw `READY` reads as `ONGOING`. `remembered` holds the question ids the caller paused
 * itself, and is never the source of the state on its own.
 */
export const deriveVoteState = (
  process: VotingProcessResponse,
  now: Date = new Date(),
  remembered: ReadonlySet<string> = NO_IDS
): VoteState => {
  if (!process.published) return 'draft'
  const { questions } = process
  // A published process with no questions has nothing open nor closed: only its schedule can end it.
  if (!questions.length) return hasEndedBySchedule(process, now) ? 'closed' : 'ready'
  if (questions.every((question) => question.status === 'CANCELED')) return 'canceled'
  // A question-by-question vote whose questions are all over is closed too: nothing is left to end on chain.
  if (isVoteOver(process, now)) return 'closed'
  const anyOngoing = questions.some(isOpenQuestion)
  if (isQuestionByQuestion(process)) {
    if (anyOngoing) return 'live'
    // Started, nothing open and a question that was open now paused: nobody can vote, so the vote is paused.
    if (!isBeforeStart(process.startDate, now) && pausedHoldIds(process, remembered).length) return 'paused'
    // Otherwise its questions start paused and open later: ready until one opens or closes, live between questions.
    return questions.some(isOverQuestion) ? 'live' : 'ready'
  }
  if (isBeforeStart(process.startDate, now)) return 'ready'
  return anyOngoing ? 'live' : 'paused'
}

// The questions one "end the vote" closes carry endedAt times about a block (10 s) apart, so a gap of up to two blocks
// stays inside the batch. A heuristic: a transaction resent after a stall lands later and splits it.
const CHAIN_GAP_MS = 25_000
const endTime = (question: VotingProcessQuestion) => (question.endedAt ? new Date(question.endedAt).getTime() : NaN)

/**
 * Whether the vote seems to have ended before this question opened: no votes, and either still stored as paused past
 * the scheduled end or closed in the last batch (ends chained back from the latest, each under one gap). A question closed
 * by hand, or canceled, within one gap joins the batch: the API has no signal to tell it apart.
 */
const endedUnopened = (question: VotingProcessQuestion, process: VotingProcessResponse, now: Date): boolean => {
  if (!isQuestionByQuestion(process) || (question.results?.voteCount ?? 0) > 0) return false
  if (!isOverQuestion(question)) return question.status === 'PAUSED' && hasEndedBySchedule(process, now)
  // Until the vote is over, a question that closed may just be the last batch so far: the rule waits for the end.
  if (!isVoteOver(process, now)) return false
  const own = endTime(question)
  if (!Number.isFinite(own)) return false
  const ends = process.questions
    .map(endTime)
    .filter(Number.isFinite)
    .sort((a, b) => b - a)
  let floor = 0
  while (floor + 1 < ends.length && ends[floor] - ends[floor + 1] < CHAIN_GAP_MS) floor++
  const batchStart = ends[floor]
  return own >= batchStart && ends.filter((time) => time >= batchStart).length > 1
}

/**
 * State of one question of a question-by-question vote. Needs the single process read: missing `results` (list items,
 * or a failed tally read) count as no votes.
 */
export const deriveQuestionState = (
  question: VotingProcessQuestion,
  process: VotingProcessResponse,
  now: Date = new Date()
): QuestionState => {
  if (question.status === 'CANCELED') return 'canceled'
  if (endedUnopened(question, process, now)) return 'notOpened'
  if (isOverQuestion(question) || hasEndedBySchedule(process, now)) return 'closed'
  if (isOpenQuestion(question)) return 'open'
  // A paused question with no votes cannot be told apart from one never opened: both show as "to open".
  if (question.status === 'PAUSED' && (question.results?.voteCount ?? 0) > 0) return 'paused'
  return 'toOpen'
}

/**
 * True when every counted question carries the chain's final tally. A canceled question, or one the vote ended before
 * it opened, has nothing to wait for; a question without `results` still counts, so a missing tally is not final.
 * The epoch keeps the schedule out of {@link deriveQuestionState}: the device clock never decides it.
 */
export const resultsFinal = (process: VotingProcessResponse): boolean => {
  const counted = process.questions.filter(
    (question) =>
      question.status !== 'CANCELED' &&
      (question.results === undefined || deriveQuestionState(question, process, new Date(0)) !== 'notOpened'),
  )
  if (!counted.length) return true
  return counted.every((question) => question.results?.finalResults === true)
}

/**
 * Nothing will change any more: every question is over on the server (a terminal status, or its end recorded) and the
 * results are final. The device clock never decides it: a device ahead of the server would read questions still paused
 * as never opened, and stop polling too early.
 */
export const isSettledProcess = (process: VotingProcessResponse | null | undefined): boolean =>
  !!process?.questions.length && process.questions.every(isOverQuestion) && resultsFinal(process)
