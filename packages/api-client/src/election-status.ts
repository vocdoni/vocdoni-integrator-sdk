import type {
  QuestionStatus,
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
