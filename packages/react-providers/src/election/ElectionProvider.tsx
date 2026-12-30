import type {
  ProcessCheckResponse,
  ProcessQuestionStatus,
  QuestionStatus,
  SignRefusal,
  VoteJobResult,
  VotingProcessResponse,
  VotingProcessResultsResponse,
} from '@vocdoni/api-types'
import {
  buildVoteTransaction,
  EphemeralSigner,
  MAX_MEMO_BYTES,
  ProofCA_Type,
  strip0x,
  voteNullifier,
} from '@vocdoni/api-voting'
import { useQuery, type UseQueryOptions } from '@tanstack/react-query'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  computeProcessStatus,
  explorerUrl as explorerBaseUrl,
  isBeforeStart,
  JobFailedError,
  normalizeVotingProcess,
  resolveEndDate,
  signRefusal,
  VocdoniApiError,
  type VocdoniApiClient,
} from '@vocdoni/api-client'
import { useClient } from '../client/ClientProvider'
import {
  clearPendingVotes,
  listPendingVotes,
  removePendingVote,
  savePendingVote,
  type PendingVote,
} from './pending-votes'
import {
  ElectionAuthContext,
  useVoterSession,
  type ElectionAuthContextValue,
} from './use-election-auth'
import { useProcessStatus } from './use-process-status'
import { useVoterRefresh } from './use-voter-refresh'
import {
  isIneligibleQuestion,
  isZeroWeight,
  serverEndKey,
  serverEndOf,
  withServerEnd,
  type ServerEnd,
} from './voter-check'

/**
 * Query keys the election provider reads through. Exported so consumers can
 * pre-seed (`setQueryData`) or invalidate these queries without hardcoding the
 * key shape.
 */
export const electionQueryKeys = {
  election: (id: string) => ['process', id] as const,
  results: (id: string) => ['process-results', id] as const,
}

/**
 * One question's progress through a `vote()` call: CSP-signing the envelope,
 * built and waiting for the batch relay, accepted and awaiting chain
 * confirmation, then confirmed (on chain) or failed. Two states come from the
 * voter's status rather than from a call, and are also set on connect:
 * - `unconfirmed`: the CSP signed the vote but it is not on chain, and this
 *   tab holds no signed tx to re-send (non-anonymous census);
 * - `signed`: the CSP authorized the vote of an anonymous census, and this tab
 *   cannot confirm it on chain (no stored nullifier).
 * Neither can be voted again.
 * - `ineligible`: `canVote` false for an eligibility reason, so never signed. Set on connect.
 */
export type QuestionVoteStatus =
  | 'signing'
  | 'submitting'
  | 'confirming'
  | 'confirmed'
  | 'failed'
  | 'unconfirmed'
  | 'signed'
  | 'ineligible'

/** Hard cap of `POST /votes` — the backend rejects larger batches. */
const MAX_VOTE_BATCH = 100

/** A question the last `vote()` call skipped as not votable now, per the check or a sign refusal. */
export type DroppedQuestion = { questionId: string; reason?: ProcessQuestionStatus['reason'] | SignRefusal['reason'] }

/** Per-call options of {@link ElectionContextValue.vote}. */
export interface VoteCallOptions {
  /** Ids of the questions this call sends. An open question outside `only` gets no signature, tx or voteStatus
   *  entry and stays answerable; a pending one outside it is re-sent only by a call that sends a named one. */
  only?: readonly string[]
}

/**
 * Election data, results and the vote flow, plus the voter's CSP auth session
 * (inherited from {@link ElectionAuthContextValue} — `auth0`/`auth1`/`resend`
 * to authenticate, `check`/`signBatch` for advanced UIs; the session's `clear` is
 * exposed here as {@link clearVoter}).
 */
export interface ElectionContextValue extends Omit<ElectionAuthContextValue, 'clear'> {
  election: VotingProcessResponse | null
  /**
   * Derived process status from all question statuses. A process whose
   * `startDate` is still ahead reads as `UPCOMING` and flips to `ONGOING` by
   * itself at the start. It reads `ENDED` while {@link endedByServer} holds.
   */
  status: QuestionStatus | null
  /** Vochain chain id the process's votes are signed against. */
  chainId: string | null
  /**
   * Block-explorer base URL (no trailing slash), from the `explorerUrl` prop or
   * the network of {@link chainId}. `null` when neither resolves.
   */
  explorerUrl: string | null
  /** Per-question results from `GET /processes/{id}/results`. */
  results: VotingProcessResultsResponse | null
  loading: boolean
  error: Error | null

  /** Whether the voter belongs to this process's census. */
  isInCensus: boolean
  /**
   * Per-question voter state (`canVote`/`hasVoted`/`hasSigned`/`votableNow`/`reason`)
   * from the CSP check. `hasVoted` means on chain: an anonymous-census question confirmed
   * through `POST /votes/verify` reads `hasVoted: true` here even though the
   * backend reports `false`. A `canVote: false` question with reason `not_in_census` or
   * `not_eligible` is `ineligible` in {@link voteStatus}, unless {@link isInCensus} is false:
   * a voter outside the census has no entry there. Empty until the membership check resolves.
   */
  voterQuestions: ProcessQuestionStatus[]
  /**
   * true once every question is on chain or ineligible, and at least one is on chain.
   * On a backend without reasons, the check cannot tell an ineligible question from an
   * unvoted one after the end, so a session opened then reads false for such a voter.
   */
  hasVoted: boolean
  /**
   * The voter check said the process is past its end by the server's clock. Kept across
   * {@link clearVoter} for this process and end date; a changed end date or a check that
   * reads a question `canVote` drops it.
   */
  endedByServer: boolean
  /**
   * The last check reports the voter's census weight as zero (`reason: 'zero_weight'`). False
   * once any question is voted or signed, and once the process ended.
   */
  zeroWeight: boolean
  /** A voter check has been applied for this session. False until then, and after {@link clearVoter}. */
  voterLoaded: boolean
  /**
   * Why the last voter check outside {@link vote} failed (a `VocdoniApiError` keeps its status).
   * Kept until any check succeeds; the provider retries by itself, except after a 401 or a final 4xx.
   */
  voterError: Error | null
  /**
   * Reads the voter check again and applies it; never signs or re-sends a stored tx. While
   * another read runs, it checks once more after it. During a {@link vote} or a re-send it
   * sends nothing, and checks a few seconds after that settles. No-op when disconnected.
   */
  refreshVoter(): void
  /**
   * Questions whose signed tx is stored in this tab but not on chain yet,
   * keyed by question id. They are re-sent (the same tx, no new CSP signature)
   * on connect and by the next `vote()` while their question is open, never once the
   * check reads it as closed or canceled. Their ballot is fixed: render them read-only.
   */
  pendingVotes: Record<string, true>
  /**
   * Questions the last `vote()` call skipped, though given a non-empty ballot, because the fresh
   * check read them as not votable now (`votableNow: false`) or the CSP refused to sign them
   * (with its reason). Also a stored vote it did not re-send because the check read its question as
   * closed or canceled. Reset by the next `vote()` and by {@link clearVoter}.
   */
  droppedQuestions: DroppedQuestion[]

  /**
   * Cast votes for all questions in the process. Accepts per-question encoded
   * ballots (`number[][]`, one entry per question) and optional per-question
   * memos (free-text notes, e.g. an open "Other" answer — max 256 UTF-8 bytes
   * each, and ⚠️ always cleartext on the envelope, even for secret questions).
   * Returns the first vote id cast by this call — one vote id is relayed per
   * question, so read {@link voteIds} for all of them.
   *
   * Casting is phased so a failure can't half-vote silently: a fresh check
   * decides each question's state (throws `Could not verify your voting
   * status; try again` when it cannot), every open question is validated and
   * CSP-signed and every transaction built and stored BEFORE anything is
   * relayed, then the whole batch is relayed in ONE call (`POST /votes`) that
   * the backend accepts or rejects as a unit. Questions already on chain are
   * skipped. Questions in {@link pendingVotes} re-send their stored tx — their
   * entry in `encodedBallots` is ignored. Only `ONGOING` questions the voter is
   * eligible for and votable now are signed or re-sent; the rest are skipped, and
   * listed in {@link droppedQuestions} when given a ballot. A sign batch refused with 401
   * drops the questions its `data.ballots` names and signs the rest once; without that
   * data, it gets one re-check. When none is left,
   * throws {@link NoOpenQuestionError}, or {@link NoEligibleQuestionError} when
   * nothing is on chain and only ineligible ones remain, without signing. Eligibility that changed since the
   * form was shown throws {@link EligibilityChangedError}, before signing. A question is
   * confirmed only on on-chain evidence (the relay job, the check's `hasVoted`, or
   * `POST /votes/verify` for an anonymous census). If some votes land and others
   * fail, throws {@link PartialVoteError} naming both sets; if nothing is left to
   * sign or re-send, throws {@link UnconfirmedVoteError}. With {@link VoteCallOptions.only}, only the
   * named questions are sent (their entries in `encodedBallots` and `memos` alone are read), the
   * result is a named question's vote id, and it throws, re-sending nothing, when no named one can be sent
   * ({@link QuestionsAlreadyVotedError} when every named one is already on chain).
   */
  vote(encodedBallots: number[][], memos?: (string | undefined)[], options?: VoteCallOptions): Promise<string>
  /**
   * true exactly while a `vote()` call is in flight — from entry until it
   * settles, whether it resolves or throws. Drive "processing your vote"
   * overlays and disable submit buttons with it (double-submit guard).
   */
  voting: boolean
  /**
   * Per-question progress of the current (or last) `vote()` call, keyed by
   * question id: `signing` → `submitting` → `confirming` → `confirmed` or
   * `failed`. Questions the call skipped because they were already voted
   * appear as `confirmed`; `unconfirmed`/`signed`/`ineligible` questions appear
   * as such from connect on. A `failed` question whose error is `could not confirm
   * the vote on chain yet` is unknown, not rejected. Cleared by
   * {@link clearVoter} and on disconnect.
   */
  voteStatus: Record<string, QuestionVoteStatus>
  /**
   * Every vote id (nullifier) the voter holds for this process, keyed by
   * question id — one entry per question already cast. Populated from the
   * outcomes of `vote()` (including the questions that landed when it throws
   * {@link PartialVoteError}) and, on load, recovered from
   * `POST /processes/{id}/sign-info`, so a voter returning after a reload still
   * sees all of them. Empty until the voter is connected and has voted.
   */
  voteIds: Record<string, string>
  /**
   * The first vote id cast by the last `vote()` call — or, before any call in
   * this session, the first one recovered from sign-info.
   *
   * @deprecated Votes are relayed per question, so a process with more than one
   * question yields more than one vote id. Read {@link voteIds} instead; this
   * field only ever exposes one of them.
   */
  voteId: string | null
  /**
   * Connected, in the census, not fully voted, and some open (`ONGOING`)
   * question the voter is eligible for is either not signed yet or pending a
   * re-send.
   */
  isAbleToVote: boolean
  /** Clears the voter's auth session and vote state (the tab's stored txs are kept). */
  clearVoter(): void
}

/**
 * Extra react-query options for the election read. `queryKey`, `queryFn`,
 * `enabled` and `initialData` are provider-owned.
 */
export type ElectionQueryOptions = Omit<
  UseQueryOptions<VotingProcessResponse, Error>,
  'queryKey' | 'queryFn' | 'enabled' | 'initialData'
>

/** Extra react-query options for the results read — same rules as {@link ElectionQueryOptions}. */
export type ElectionResultsQueryOptions = Omit<
  UseQueryOptions<VotingProcessResultsResponse | null, Error>,
  'queryKey' | 'queryFn' | 'enabled' | 'initialData'
>

/**
 * Tuning for the vote relay's unknown-outcome reconciliation. When the relay
 * response is lost (network error, proxy-authored 502/504) or the job wait
 * gives up, the backend may still land the votes, so the provider polls the
 * on-chain evidence (`check()`, plus `POST /votes/verify` for an anonymous
 * census) before declaring failure. The default window (48 × 2.5 s) covers the
 * backend's worst case. Mainly for tests.
 */
export interface VoteReconcileOptions {
  /** How many polls before giving up. Default 48. */
  attempts?: number
  /** Delay between polls, in milliseconds. Default 2500. */
  intervalMs?: number
}

export interface VoteOptions {
  reconcile?: VoteReconcileOptions
  /**
   * How long to wait for the relay job before falling back to voter-state
   * reconciliation, in milliseconds. Defaults to the api-client's job wait
   * default (5 min).
   */
  jobTimeoutMs?: number
}

export interface ElectionProviderBaseProps {
  children: ReactNode
  /** Election ID (the voting process Mongo ObjectID) — fetches the election on mount. */
  id?: string
  /**
   * Prefetched election, rendered immediately instead of a loading state.
   * Seeded into the query cache as `initialData`, so the provider still
   * refetches — by `id`, or by `election.id` when `id` is omitted — whenever
   * the query goes stale (immediately, under the default `staleTime` of 0).
   */
  election?: VotingProcessResponse
  /**
   * Extra react-query options for the election read, e.g. `refetchInterval`
   * to poll for status changes or `staleTime` to trust prefetched data.
   */
  queryOptions?: ElectionQueryOptions
  /**
   * Extra react-query options for the results read, e.g. `refetchInterval`
   * for live tallies.
   */
  resultsQueryOptions?: ElectionResultsQueryOptions
  /** Vote relay tuning — see {@link VoteOptions}. */
  voteOptions?: VoteOptions
  /** Block-explorer base URL, overriding the network default. An empty value falls back to the default. */
  explorerUrl?: string
}

/** At least one of `id` or `election` must be provided. */
export type ElectionProviderProps = ElectionProviderBaseProps &
  ({ id: string } | { election: VotingProcessResponse })

/**
 * Thrown by `vote()` when some questions' votes landed on chain and others
 * failed. The voter is partially voted: calling `vote()` again with the same
 * ballots resumes — already-voted questions are skipped — so the UI should
 * offer a retry, not treat the whole cast as lost. With `only`, read `succeeded`
 * to see what landed; if the failed ones are outside `only`, the retry must name
 * them (or drop `only`), and a connect also re-sends them.
 */
export class PartialVoteError extends Error {
  constructor(
    /** Questions whose vote landed, with the vote id (nullifier) of each. */
    readonly succeeded: Array<{ questionId: string; voteId: string }>,
    /** Questions whose vote failed, with the error that failed each one. */
    readonly failed: Array<{ questionId: string; error: unknown }>,
  ) {
    super(
      `Vote partially failed: ${succeeded.length} question(s) cast, ${failed.length} failed ` +
        `(${failed.map((f) => f.questionId).join(', ')}); call vote() again to retry the failed ones`,
    )
    this.name = 'PartialVoteError'
  }
}

/**
 * Thrown by `vote()` when no question is left to sign or re-send: the rest are
 * signed by the CSP but cannot be confirmed from this tab — `unconfirmed` (not
 * on chain, no stored tx) or `signed` (anonymous census, no stored nullifier).
 * Retrying does not help; the voter should contact the organizer.
 */
export class UnconfirmedVoteError extends Error {
  constructor(readonly questions: Array<{ questionId: string; status: 'unconfirmed' | 'signed' }>) {
    super(
      `No question left to vote: ${questions.map((q) => `${q.questionId} (${q.status})`).join(', ')} ` +
        'were signed but cannot be confirmed on chain from this tab',
    )
    this.name = 'UnconfirmedVoteError'
  }
}

/**
 * Thrown by `vote()` when the voter still has questions to vote but none of
 * them is open (`PAUSED`, `UPCOMING`, `ENDED`…), e.g. a question-by-question
 * vote between two questions. Nothing was signed; retry once one opens.
 * `reason` is the check's `votableNow: false` reason, when it gave one.
 */
export class NoOpenQuestionError extends Error {
  constructor(
    readonly questions: Array<{
      questionId: string
      status: QuestionStatus
      reason?: ProcessQuestionStatus['reason']
    }>,
  ) {
    super(
      `No question open for voting: ${questions.map((q) => `${q.questionId} (${q.status})`).join(', ')}`,
    )
    this.name = 'NoOpenQuestionError'
  }
}

/**
 * Thrown by `vote()` when no question is on chain and every question left is
 * `ineligible`: nothing was signed or relayed, and a retry does not help.
 * With a question on chain, the voter is done and the already-voted error applies.
 */
export class NoEligibleQuestionError extends Error {
  constructor(readonly questions: Array<{ questionId: string }>) {
    super(`No question eligible for this voter: ${questions.map((q) => q.questionId).join(', ')}`)
    this.name = 'NoEligibleQuestionError'
  }
}

/**
 * Thrown by `vote()` with {@link VoteCallOptions.only} when every question it names is already on chain.
 * Nothing was signed or re-sent.
 */
export class QuestionsAlreadyVotedError extends Error {
  constructor(readonly questions: Array<{ questionId: string }>) {
    super('Every question named in `only` has already been voted')
    this.name = 'QuestionsAlreadyVotedError'
  }
}

/**
 * Thrown by `vote()` when a question's eligibility changed since the form was
 * shown: one now eligible but passed `[]`, or one now ineligible but passed a
 * ballot. Nothing was signed; vote again with the fresh state.
 */
export class EligibilityChangedError extends Error {
  constructor(readonly questions: Array<{ questionId: string }>) {
    super('Your eligibility changed since the ballot was shown. Review your answers and vote again.')
    this.name = 'EligibilityChangedError'
  }
}

/**
 * The backend zeroes every `canVote` on its own clock, so a device clock behind
 * it reads a process as still running for a few minutes after its end date.
 */
const END_DATE_SKEW_MS = 5 * 60_000

const COULD_NOT_VERIFY = 'Could not verify your voting status; try again'
/** Error message of a question whose outcome is unknown (the verification failed). */
const COULD_NOT_CONFIRM = 'could not confirm the vote on chain yet'

/** Folds a `succeeded` list into the `questionId → voteId` map shape. */
// Entries with no id are dropped: a vote can land without a recoverable vote id
// (an anonymous census has no nullifier to recover), and mapping the question to
// an empty string would read as "voted, id known to be blank".
const byQuestion = (succeeded: Array<{ questionId: string; voteId: string }>): Record<string, string> =>
  Object.fromEntries(succeeded.filter((s) => !!s.voteId).map((s) => [s.questionId, s.voteId]))

const ElectionContext = createContext<ElectionContextValue | undefined>(undefined)

const sameHex = (a?: string, b?: string) => !!a && !!b && strip0x(a).toLowerCase() === strip0x(b).toLowerCase()

type Question = VotingProcessResponse['questions'][number]

/** A question's state from a fresh check (see {@link resolveVoterState}). */
type QuestionState = 'confirmed' | 'pending' | 'unconfirmed' | 'signed' | 'ineligible' | 'open'

/** The voter is done: some question is on chain, and every other one is on chain or ineligible. */
const isVoterDone = (states: Array<QuestionState | undefined>) =>
  states.includes('confirmed') && states.every((st) => st === 'confirmed' || st === 'ineligible')

/**
 * A question's state for {@link isVoterDone}. Once the process ends the check zeroes
 * every `canVote`, so an ineligible question reads `open` again: one shown ineligible
 * that still reads `canVote: false` stays ineligible, not unvoted.
 */
const doneState = (state: QuestionState | undefined, canVote: boolean | undefined, shown: boolean) =>
  state === 'open' && shown && canVote === false ? 'ineligible' : state

interface VoterState {
  checked: ProcessCheckResponse
  states: Record<string, QuestionState>
  /** The current voter's own stored entry, per question id. */
  own: Record<string, PendingVote>
  /** Nullifiers sign-info reported, per question id (non-anonymous census). */
  consumed: Record<string, string>
  /** sign-info or `/votes/verify` failed where it was needed: the states are a best guess. */
  unverified: boolean
  /** Open questions the check reads, or a sign refusal names, as not votable now, with the reason. */
  notVotable: Record<string, { reason?: ProcessQuestionStatus['reason'] | SignRefusal['reason'] }>
  serverEnd: ServerEnd
  /** The process and end date `serverEnd` was read against (see {@link serverEndKey}). */
  endKey: string | null
  zeroWeight: boolean
}

/** One envelope of a relay: a fresh tx, or a stored one re-sent. */
interface RelayItem {
  question: Question
  /** Question index, to keep the batch in question order. */
  i: number
  txPayload: string
  nullifier: string
}

/**
 * Each question's state, shared by connect and `vote()`:
 * - on chain (`hasVoted`, or an own entry `/votes/verify` confirms) → confirmed;
 * - an own entry with its tx → pending (re-send it);
 * - signed, nothing of ours stored → `unconfirmed` (plain census: the backend
 *   checked the chain) or `signed` (anonymous: it cannot);
 * - not signed, `canVote` false for an eligibility reason (see `isIneligibleQuestion`) → ineligible (never signed);
 * - not signed → open (`votableNow` false: also listed in `notVotable`, which `vote()` skips).
 * An entry is the voter's own only when its owner is this session's, the CSP
 * signed the question, and (plain census) its nullifier is the one sign-info
 * reports. Others' entries are never relayed, verified or deleted. A backend
 * without `hasSigned` reads as today: `hasVoted` → confirmed, else open.
 */
async function resolveVoterState(
  client: VocdoniApiClient,
  election: VotingProcessResponse,
  checked: ProcessCheckResponse,
  owner: string | null,
  authToken: string,
): Promise<VoterState> {
  const anonymous = !!election.census?.anonymous
  const byId = new Map(checked.questions.map((q) => [q.questionId, q]))
  let unverified = false
  // The backend zeroes `canVote` on every question once the process is over, so
  // a `canVote: false` only means "not eligible" while it runs.
  const processStatus = computeProcessStatus(election.questions, { startDate: election.startDate })
  const endDate = resolveEndDate(election)
  const running =
    !['ENDED', 'RESULTS', 'CANCELED'].includes(processStatus) &&
    (!endDate || endDate.getTime() > Date.now() + END_DATE_SKEW_MS)
  const someEligible = checked.questions.some((q) => q.canVote === true)

  // An anonymous census reports no nullifier by design (the CSP blind signs
  // and never learns the address), so sign-info is only worth a request for a
  // plain one: to recover vote ids, and to tell our entries from another tab's.
  let consumed: Record<string, string> = {}
  if (!anonymous && checked.questions.some((q) => q.hasVoted || q.hasSigned)) {
    const info = await client.elections.signInfo(election.id, { authToken }).catch(() => null)
    if (info) {
      consumed = Object.fromEntries(
        info.consumed.filter((c) => !!c.nullifier).map((c) => [c.questionId, c.nullifier!]),
      )
    } else if (checked.questions.some((q) => q.hasSigned && !q.hasVoted)) {
      unverified = true
    }
  }

  const own: Record<string, PendingVote> = {}
  if (owner) {
    for (const question of election.questions) {
      if (!question.upstreamId || byId.get(question.id)?.hasSigned !== true) continue
      const mine = listPendingVotes(question.upstreamId)
        .filter((e) => e.owner === owner && (anonymous || sameHex(e.nullifier, consumed[question.id])))
        .sort((a, b) => b.savedAt - a.savedAt)[0]
      if (mine) own[question.id] = mine
    }
  }

  const verified = new Set<string>()
  const toVerify = anonymous ? Object.entries(own).filter(([id]) => !byId.get(id)?.hasVoted) : []
  if (toVerify.length > 0) {
    try {
      const { votes } = await client.elections.verifyVotes(toVerify.map(([, e]) => e.nullifier))
      for (const [id, e] of toVerify) {
        if (votes.some((v) => v.verified && sameHex(v.nullifier, e.nullifier))) verified.add(id)
      }
    } catch {
      unverified = true
    }
  }

  const states: Record<string, QuestionState> = {}
  const notVotable: VoterState['notVotable'] = {}
  for (const question of election.questions) {
    const q = byId.get(question.id)
    const entry = own[question.id]
    if (q?.hasVoted || verified.has(question.id)) {
      states[question.id] = 'confirmed'
      if (entry && (!anonymous || entry.txPayload)) settleEntry(question, entry, anonymous)
    } else if (entry?.txPayload) {
      states[question.id] = 'pending'
    } else if (q?.hasSigned) {
      states[question.id] = anonymous ? 'signed' : 'unconfirmed'
    } else if (checked.belongsToProcess && q && isIneligibleQuestion(q, someEligible || running)) {
      // Not in the eligibility subset: the CSP would refuse the whole batch.
      states[question.id] = 'ineligible'
    } else {
      states[question.id] = 'open'
      // Only an explicit false: a backend without votableNow leaves every question open.
      if (q?.votableNow === false) notVotable[question.id] = { reason: q.reason }
    }
  }
  return {
    checked,
    states,
    own,
    consumed,
    unverified,
    notVotable,
    serverEnd: serverEndOf(checked),
    endKey: serverEndKey(election),
    zeroWeight: isZeroWeight(checked),
  }
}

/**
 * A confirmed vote's entry: a plain census drops it (`/check` is the truth from
 * now on); an anonymous one keeps the nullifier, without the tx, so a reload of
 * this tab can verify it again.
 */
function settleEntry(question: Question, entry: Pick<PendingVote, 'owner' | 'nullifier'>, anonymous: boolean) {
  if (!question.upstreamId) return
  if (!anonymous) return removePendingVote(question.upstreamId, entry.nullifier)
  const now = Date.now()
  savePendingVote(question.upstreamId, { owner: entry.owner, nullifier: entry.nullifier, savedAt: now, confirmedAt: now })
}

/** The voter state's per-question status for `voteStatus`, before anything is relayed. */
const initialStatus: Record<QuestionState, QuestionVoteStatus> = {
  confirmed: 'confirmed',
  pending: 'submitting',
  unconfirmed: 'unconfirmed',
  signed: 'signed',
  ineligible: 'ineligible',
  open: 'signing',
}

/**
 * The status a `votableNow: false` reason implies, for a NoOpenQuestionError entry.
 * A Map: the backend's reason is free-form, and an object would answer `constructor`.
 */
const NOT_VOTABLE_STATUS = new Map<string, QuestionStatus>([
  ['closed', 'ENDED'],
  ['canceled', 'CANCELED'],
  ['paused', 'PAUSED'],
  ['not_started', 'UPCOMING'],
  ['not_published', 'UPCOMING'],
])

/** A reason for a question that never opens again. */
const isOverReason = (reason: string | undefined) => reason === 'closed' || reason === 'canceled'

/**
 * The reason a question was ended early, while the process may still run. Read from
 * `checked`, since `notVotable` has no entry for a stored question.
 */
const earlyEndOf = (state: VoterState, questionId: string) => {
  const q = state.checked.questions.find((c) => c.questionId === questionId)
  return q?.votableNow === false && isOverReason(q.reason) ? q.reason : undefined
}

/** The NoOpenQuestionError for `questions`, the ones still waiting in `state`. */
const noOpenQuestionError = (questions: Question[], state: VoterState, beforeStart: boolean) =>
  new NoOpenQuestionError(
    questions.map((q) => {
      const reason = state.notVotable[q.id]?.reason
      // Before the start date a live question reads ONGOING on the wire but is UPCOMING.
      // Once running, a reason with no mapped status keeps the wire status.
      const status =
        (reason !== undefined && NOT_VOTABLE_STATUS.get(reason)) || (beforeStart && q.status === 'ONGOING' ? 'UPCOMING' : q.status)
      return reason === undefined ? { questionId: q.id, status } : { questionId: q.id, status, reason }
    }),
  )

/**
 * The questions of `set` a sign refusal's `ballots` name, with their reasons. `undefined` when it names
 * none, or a ballot not in `set`: then nothing is known to be safe to drop. `byIndex` lets a ballot
 * without an id map by its index; a blind-sign index counts only the ballots that got a point.
 */
const refusedIn = (set: Array<{ question: Question }>, ballots: SignRefusal[] | undefined, byIndex: boolean) => {
  if (!ballots?.length) return undefined
  const refused = new Map<string, SignRefusal['reason']>()
  for (const b of ballots) {
    const hit = b.upstreamId
      ? set.find(({ question }) => strip0x(question.upstreamId!).toLowerCase() === strip0x(b.upstreamId).toLowerCase())
      : byIndex
        ? set[b.index]
        : undefined
    if (!hit) return undefined
    refused.set(hit.question.id, b.reason)
  }
  return refused
}

/**
 * Fetches the election and provides its data, results and the vote flow via
 * `useElection()`, plus the voter's CSP auth session — hosted in a separate
 * context readable through `useElectionAuth()`, so auth-only widgets don't
 * re-render on data/results updates.
 */
export function ElectionProvider({
  children,
  id,
  election: prefetched,
  queryOptions,
  resultsQueryOptions,
  voteOptions,
  explorerUrl: explorerOverride,
}: ElectionProviderProps) {
  const { client } = useClient()

  // The id drives every query; a prefetched election carries its own, so
  // passing only `election` still leaves the provider able to refetch.
  const electionId = id ?? prefetched?.id

  // A prefetched process is raw wire data (SSR payload, cache dump) that never
  // went through the client's read boundary, so run it through the same
  // normalization the fetch path applies — otherwise the first paint would show
  // `READY` statuses and choices without their extended info, and only settle
  // once the refetch lands. Idempotent, so an already-normalized process is
  // unaffected.
  const initialElection = useMemo(
    () => (prefetched && prefetched.id === electionId ? normalizeVotingProcess(prefetched) : undefined),
    [prefetched, electionId],
  )

  const {
    data: election = null,
    isLoading: loading,
    error,
  } = useQuery<VotingProcessResponse, Error>({
    ...queryOptions,
    queryKey: electionQueryKeys.election(electionId!),
    queryFn: () => client.elections.get(electionId!),
    enabled: !!electionId,
    // Never seed the cache entry of `id` with a *different* election's data
    // (guarded when building `initialElection`).
    initialData: initialElection,
  })

  const { data: results = null } = useQuery<VotingProcessResultsResponse | null, Error>({
    ...resultsQueryOptions,
    queryKey: electionQueryKeys.results(electionId!),
    // A 404 legitimately means "no results yet" (e.g. before any question is
    // published) — swallow it instead of letting react-query retry the endpoint.
    queryFn: () =>
      client.elections.getResults(electionId!).catch((err) => {
        if (err instanceof VocdoniApiError && err.status === 404) return null
        throw err
      }),
    enabled: !!electionId && !!election,
  })

  const session = useVoterSession(electionId, election)

  const chainId = election?.chainId ?? null

  const explorer = useMemo(() => {
    const override = explorerOverride?.replace(/\/+$/, '')
    return (override || explorerBaseUrl(chainId)) ?? null
  }, [explorerOverride, chainId])

  const wireStatus = useProcessStatus(election)
  const [endedKey, setEndedKey] = useState<string | null>(null)
  const endedByServer = !!endedKey && endedKey === serverEndKey(election)
  // The latch as the last applied check left it: the connect effect reads it without the render's copy.
  const endedKeyRef = useRef<string | null>(null)
  const status = withServerEnd(wireStatus, endedByServer)
  // The CSP authorises a batch as a unit and refuses it whole if any question
  // in it is not open or not eligible, so only those are ever signed or relayed.
  // `status` folds in the start date: live questions before it read UPCOMING.
  const isOpen = (question: Question) => status === 'ONGOING' && question.status === 'ONGOING'
  // Re-runs the stored-tx re-send when a question opens or closes mid-process.
  const questionStatuses = election?.questions.map((q) => q.status).join() ?? ''

  const [voteId, setVoteId] = useState<string | null>(null)
  const [voteIds, setVoteIds] = useState<Record<string, string>>({})
  const [voting, setVoting] = useState(false)
  const [voteStatus, setVoteStatus] = useState<Record<string, QuestionVoteStatus>>({})
  const [hasVoted, setHasVoted] = useState(false)
  const [isInCensus, setIsInCensus] = useState(false)
  const [voterQuestions, setVoterQuestions] = useState<ProcessQuestionStatus[]>([])
  const [pendingVotes, setPendingVotes] = useState<Record<string, true>>({})
  const [droppedQuestions, setDroppedQuestions] = useState<DroppedQuestion[]>([])
  const [zeroWeight, setZeroWeight] = useState(false)
  const [voterLoaded, setVoterLoaded] = useState(false)
  const [voterError, setVoterError] = useState<Error | null>(null)

  // Hard-guards overlapping relays — a vote() call, or the re-send on connect.
  // A second vote() while the first is still relaying would re-sign the same
  // questions with a FRESH ephemeral signer and race the in-flight batch; a
  // StrictMode double effect would relay the stored txs twice.
  const castInFlightRef = useRef(false)
  // Questions this session's relay confirmed, for the session they were cast in.
  // A voter-state snapshot fetched before the relay landed must not downgrade them.
  const relayConfirmedRef = useRef<{ scope: string; ids: Set<string> }>({ scope: '', ids: new Set() })
  // The session scope whose voter check outcome (loaded, error, zero weight) is shown.
  const voterScopeRef = useRef('')
  // Set when the connect effect skipped its re-send because a relay was in flight.
  // The relay's settle then re-runs the effect once, so those txs are re-sent.
  const resyncRef = useRef(false)
  const [resync, setResync] = useState(0)
  // The connect effect's identity. A re-run for a question opening or closing
  // keeps it, so an in-flight re-send still publishes what it confirmed.
  const connectKeyRef = useRef('')
  // Counts the connect effect's runs. A read started by an earlier run applies nothing.
  const connectRunRef = useRef(0)
  // Counts the casts and relays started. A read that spans one applies nothing.
  const castSeqRef = useRef(0)
  // Questions shown `ineligible` to this voter. Kept when a later check stops
  // reading them ineligible: the guard in castVotes needs what the form was shown.
  const shownIneligibleRef = useRef<Set<string>>(new Set())
  // The session scope whose voter state was applied last. Until one is, the
  // form has shown nothing for it, so castVotes has no eligibility to compare.
  const stateScopeRef = useRef('')

  const sessionScope = `${session.connected}|${session.authToken}|${session.owner}|${election?.id}`
  // Read-only: a check that applies a fresh state and never re-sends a stored tx.
  const { refresh: refreshVoter, failed: failedVoterCheck, succeeded: succeededVoterCheck } = useVoterRefresh({
    enabled: session.connected && !!election,
    scope: sessionScope,
    read: async () => {
      // No request while a cast or relay is in flight: its own state wins.
      if (!election || castInFlightRef.current) return false
      const run = connectRunRef.current
      const cast = castSeqRef.current
      // A cast or relay that starts or ends while the check is out makes the answer stale.
      const stale = () => connectRunRef.current !== run || castInFlightRef.current || castSeqRef.current !== cast
      let vs: VoterState
      try {
        vs = await resolveVoterState(client, election, await session.check(), session.owner, session.authToken!)
      } catch (err) {
        if (stale()) return false
        setVoterError(err instanceof Error ? err : new Error(String(err)))
        throw err
      }
      if (stale()) return false
      const failure = applyCheck(vs, sessionScope)
      if (failure) throw failure
      return true
    },
  })

  /** Publishes what `/check` alone proves, whether or not the votes could be verified. */
  const applyCheckFacts = useCallback((vs: VoterState) => {
    if (vs.serverEnd !== null) {
      endedKeyRef.current = vs.serverEnd === 'ended' ? vs.endKey : null
      setEndedKey(endedKeyRef.current)
    }
    setZeroWeight(vs.zeroWeight)
  }, [])

  /** Publishes a fresh voter state: membership, per-question state, recovered vote ids. */
  const applyVoterState = useCallback((vs: VoterState) => {
    const { checked, own, consumed } = vs
    // What this session's relay confirmed stays confirmed, whatever the snapshot says.
    const states = { ...vs.states }
    for (const id of relayConfirmedRef.current.ids) states[id] = 'confirmed'
    for (const [id, st] of Object.entries(states)) if (st === 'ineligible') shownIneligibleRef.current.add(id)
    applyCheckFacts(vs)
    setVoterLoaded(true)
    setVoterError(null)
    succeededVoterCheck()
    setIsInCensus(checked.belongsToProcess)
    setVoterQuestions(
      checked.questions.map((q) => (states[q.questionId] === 'confirmed' && !q.hasVoted ? { ...q, hasVoted: true } : q)),
    )
    setHasVoted(
      isVoterDone(
        checked.questions.map((q) =>
          doneState(states[q.questionId], q.canVote, shownIneligibleRef.current.has(q.questionId)),
        ),
      ),
    )
    setPendingVotes(
      Object.fromEntries(
        Object.entries(states)
          .filter(([, st]) => st === 'pending')
          .map(([id]) => [id, true as const]),
      ),
    )
    setVoteStatus((prev) => {
      const next = { ...prev }
      for (const [id, st] of Object.entries(states)) {
        if (st === 'unconfirmed' || st === 'signed' || st === 'ineligible') next[id] = st
        else if (next[id] === 'unconfirmed' || next[id] === 'signed' || next[id] === 'ineligible') delete next[id]
      }
      return next
    })
    // Vote ids of what is on chain only: sign-info also lists signed questions.
    const recovered: Record<string, string> = {}
    for (const [id, st] of Object.entries(states)) {
      if (st !== 'confirmed') continue
      const voteId = consumed[id] ?? (own[id] ? strip0x(own[id].nullifier) : undefined)
      if (voteId) recovered[id] = voteId
    }
    // Ids cast in this session win: they came straight from the relay job.
    setVoteIds((prev) => ({ ...recovered, ...prev }))
    const first = Object.values(recovered)[0]
    if (first) setVoteId((prev) => prev ?? first)
  }, [applyCheckFacts, succeededVoterCheck])

  /** Applies a check of `scope`'s session. Returns the error to retry on when the votes could not be verified. */
  const applyCheck = (vs: VoterState, scope: string): Error | null => {
    // A failed verify says nothing about the votes: keep what this session applied.
    if (vs.unverified && stateScopeRef.current === scope) applyCheckFacts(vs)
    else applyVoterState(vs)
    stateScopeRef.current = scope
    if (!vs.unverified) return null
    const failure = new Error(COULD_NOT_VERIFY)
    setVoterError(failure)
    return failure
  }

  /**
   * Relays `items` in ONE batch and settles each question on on-chain evidence
   * only: the job said `completed`, or — failed, missing or unknown outcome —
   * `check().hasVoted` / `POST /votes/verify` (anonymous census) says so. A
   * confirmed question's entry is settled; anything else keeps its stored tx
   * for the next `vote()` or connect. Throws a plain error when the batch was
   * rejected as a unit, or when nothing landed after an unknown outcome.
   */
  const relay = useCallback(
    async (
      items: RelayItem[],
      // true once the caller's result no longer applies (the connect effect was
      // cancelled): the relay still settles, but writes no more vote state.
      isStale: () => boolean = () => false,
    ): Promise<{
      succeeded: Array<{ questionId: string; voteId: string }>
      failed: Array<{ questionId: string; error: unknown }>
    }> => {
      const anonymous = !!election?.census?.anonymous
      const owner = session.owner
      const setStatus = (ids: string[], st: QuestionVoteStatus) => {
        if (isStale()) return
        setVoteStatus((prev) => {
          const next = { ...prev }
          for (const id of ids) next[id] = st
          return next
        })
      }
      const allIds = items.map((it) => it.question.id)
      // Every item's tx is stored (when there is an owner to store it under):
      // a batch that was refused or never answered leaves them all pending.
      const keepPending = () => {
        if (!owner || isStale()) return
        setPendingVotes((prev) => ({ ...prev, ...Object.fromEntries(allIds.map((id) => [id, true as const])) }))
      }

      // One job covers the batch; its per-envelope entries settle one by one
      // while the job is pending — mirror every poll into voteStatus. A failed
      // entry stays `confirming`: it is verified on chain before it is final.
      const applyOutcomes = (votes: VoteJobResult[] | undefined) => {
        if (!votes || isStale()) return
        setVoteStatus((st) => {
          const next = { ...st }
          votes.forEach((v, idx) => {
            const question = items[idx]?.question
            if (question) next[question.id] = v.status === 'completed' ? 'confirmed' : 'confirming'
          })
          return next
        })
      }

      // On-chain evidence for `subset`: the check's hasVoted, plus the stored
      // nullifier through /votes/verify for an anonymous census on a backend
      // that reports hasSigned (hasVoted is always false there). Throws when
      // either cannot be read — unknown, never "not voted".
      const onChain = async (subset: RelayItem[]): Promise<Set<string>> => {
        const checked = await session.check()
        const byId = new Map(checked.questions.map((q) => [q.questionId, q]))
        const landed = new Set(subset.filter((it) => byId.get(it.question.id)?.hasVoted).map((it) => it.question.id))
        const toVerify = anonymous
          ? subset.filter((it) => !landed.has(it.question.id) && typeof byId.get(it.question.id)?.hasSigned === 'boolean')
          : []
        if (toVerify.length > 0) {
          const { votes } = await client.elections.verifyVotes(toVerify.map((it) => it.nullifier))
          for (const it of toVerify) {
            if (votes.some((v) => v.verified && sameHex(v.nullifier, it.nullifier))) landed.add(it.question.id)
          }
        }
        return landed
      }

      // An unknown outcome: the backend may still land the votes (it retries a
      // submit for 30 s and waits up to 2 × 40 s for the block), so poll the
      // on-chain evidence for a bounded window; votes land one by one.
      const reconcile = async (): Promise<{ landed: Set<string>; verifyFailed: boolean }> => {
        const attempts = voteOptions?.reconcile?.attempts ?? 48
        const intervalMs = voteOptions?.reconcile?.intervalMs ?? 2500
        const landed = new Set<string>()
        let verifyFailed = false
        for (let attempt = 0; attempt < attempts; attempt++) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, intervalMs))
          try {
            for (const id of await onChain(items)) landed.add(id)
            verifyFailed = false
          } catch {
            verifyFailed = true
            continue
          }
          if (items.every((it) => landed.has(it.question.id))) break
        }
        return { landed, verifyFailed }
      }

      // A response the origin server authored — a 4xx validation error or a
      // backend 5xx like the queue-full 503 — means the batch was definitively
      // rejected AS A UNIT and zero votes are on chain. A missing response
      // (network error) or a proxy-authored 502/504 leaves the outcome unknown.
      const isUnknownRelayOutcome = (err: unknown) =>
        !(err instanceof VocdoniApiError) || err.status === 502 || err.status === 504

      let jobId: string | null = null
      let unknown: { error: unknown } | null = null
      try {
        ;({ jobId } = await client.elections.voteBatch({ votes: items.map(({ txPayload }) => ({ txPayload })) }))
      } catch (err) {
        if (!isUnknownRelayOutcome(err)) {
          setStatus(allIds, 'failed')
          keepPending()
          throw err
        }
        unknown = { error: err }
      }
      setStatus(allIds, 'confirming')

      // The job completes only when EVERY envelope landed and fails otherwise;
      // a failed job still carries the per-vote outcomes. A wait that gives up
      // (timeout, poll failure) is an unknown outcome, not a failure.
      let outcomes: VoteJobResult[] = []
      if (!unknown) {
        try {
          const job = await client.jobs.waitFor(jobId!, {
            expectType: 'relay_votes',
            timeoutMs: voteOptions?.jobTimeoutMs,
            onPoll: (j) => applyOutcomes(j.result?.votes),
          })
          outcomes = job.result?.votes ?? []
        } catch (err) {
          if (err instanceof JobFailedError) outcomes = err.job.result?.votes ?? []
          else unknown = { error: err }
        }
        applyOutcomes(outcomes)
      }

      const succeeded: Array<{ questionId: string; voteId: string }> = []
      const failed: Array<{ questionId: string; error: unknown }> = []
      const confirm = (it: RelayItem, voteId: string) => {
        succeeded.push({ questionId: it.question.id, voteId })
        if (owner) settleEntry(it.question, { owner, nullifier: it.nullifier }, anonymous)
      }
      const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))

      if (unknown) {
        const { landed, verifyFailed } = await reconcile()
        if (landed.size === 0) {
          setStatus(allIds, 'failed')
          keepPending()
          throw verifyFailed ? new Error(COULD_NOT_CONFIRM) : unknown.error
        }
        for (const it of items) {
          if (landed.has(it.question.id)) confirm(it, strip0x(it.nullifier))
          else
            failed.push({
              questionId: it.question.id,
              error: new Error(verifyFailed ? COULD_NOT_CONFIRM : messageOf(unknown.error)),
            })
        }
      } else {
        // A job-reported failure is not the last word either way: the envelope
        // may be on chain ("nullifier already exists" after a duplicate relay),
        // and the dev incident shows a "signed" check must never stand in for
        // it. Verify on chain; a verification error is unknown, not rejected.
        const notDone: Array<{ it: RelayItem; error?: string }> = []
        items.forEach((it, idx) => {
          const outcome = outcomes[idx]
          if (outcome?.status === 'completed') confirm(it, outcome.voteID ?? outcome.nullifier)
          else notDone.push({ it, error: outcome?.error })
        })
        if (notDone.length > 0) {
          let landed = new Set<string>()
          let verifyFailed = false
          try {
            landed = await onChain(notDone.map(({ it }) => it))
          } catch {
            verifyFailed = true
          }
          for (const { it, error } of notDone) {
            if (landed.has(it.question.id)) confirm(it, strip0x(it.nullifier))
            else
              failed.push({
                questionId: it.question.id,
                error: new Error(
                  verifyFailed ? COULD_NOT_CONFIRM : (error ?? `Vote for question ${it.question.id} did not complete`),
                ),
              })
          }
        }
      }

      setStatus(
        succeeded.map((s) => s.questionId),
        'confirmed',
      )
      setStatus(
        failed.map((f) => f.questionId),
        'failed',
      )
      // A failed question keeps its stored tx (when there is an owner to store it under).
      if (!isStale()) {
        setPendingVotes((prev) => {
          const next = { ...prev }
          for (const s of succeeded) delete next[s.questionId]
          if (owner) for (const f of failed) next[f.questionId] = true
          return next
        })
      }
      return { succeeded, failed }
    },
    [election, session, client, voteOptions],
  )

  /**
   * Publishes what a relay confirmed. `hasVoted` turns true only when every
   * question is on chain or ineligible, and one is on chain. Returns whether it did.
   */
  const applyRelayResult = useCallback(
    (vs: VoterState, succeeded: Array<{ questionId: string; voteId: string }>): boolean => {
      const landed = new Set(succeeded.map((s) => s.questionId))
      for (const id of landed) relayConfirmedRef.current.ids.add(id)
      if (succeeded.length > 0) setVoteIds((prev) => ({ ...prev, ...byQuestion(succeeded) }))
      setVoterQuestions((qs) => qs.map((q) => (landed.has(q.questionId) ? { ...q, hasVoted: true } : q)))
      // Judged on the check this cast took before the relay, the one it signed against.
      const done = isVoterDone(
        vs.checked.questions.map((q) =>
          landed.has(q.questionId)
            ? 'confirmed'
            : doneState(vs.states[q.questionId], q.canVote, shownIneligibleRef.current.has(q.questionId)),
        ),
      )
      if (done) setHasVoted(true)
      return done
    },
    [],
  )

  /** The stored txs of the open pending questions, in question order. One the check reads as over is left out. */
  const pendingItems = (vs: VoterState, processOpen = status === 'ONGOING'): RelayItem[] =>
    (election?.questions ?? []).flatMap((question, i) =>
      vs.states[question.id] === 'pending' && processOpen && question.status === 'ONGOING' && !earlyEndOf(vs, question.id)
        ? [{ question, i, txPayload: vs.own[question.id].txPayload!, nullifier: vs.own[question.id].nullifier }]
        : [],
    )

  // A process that is over can never take its stored txs: drop them, whoever owns them.
  // Reads the wire status: a server end is only a latch, and must not delete a tx.
  useEffect(() => {
    if (!election || !(wireStatus === 'ENDED' || wireStatus === 'RESULTS' || wireStatus === 'CANCELED')) return
    for (const question of election.questions) {
      if (question.upstreamId) clearPendingVotes(question.upstreamId)
    }
  }, [election, wireStatus])

  // Resolve the voter's state once the session is connected: membership,
  // per-question state, the vote ids of what is on chain. Then re-send the
  // pending questions once, through the same relay as vote(), with no
  // signing. The disconnect branch also resets the vote state, so clearing the
  // session from useElectionAuth() propagates here.
  useEffect(() => {
    // Keyed on the wire status: a server end alone must not cancel a relay in flight.
    const key = `${session.connected}|${session.authToken}|${session.owner}|${election?.id}|${wireStatus}`
    connectKeyRef.current = key
    connectRunRef.current++
    const scope = `${session.connected}|${session.authToken}|${session.owner}|${election?.id}`
    if (relayConfirmedRef.current.scope !== scope) relayConfirmedRef.current = { scope, ids: new Set() }
    // An auth-only census changes the token without a disconnect: a new session starts unloaded.
    if (voterScopeRef.current !== scope) {
      voterScopeRef.current = scope
      setZeroWeight(false)
      setVoterLoaded(false)
      setVoterError(null)
    }
    if (!session.connected || !election) {
      setIsInCensus(false)
      setVoterQuestions([])
      setHasVoted(false)
      setVoteId(null)
      setVoteIds({})
      setVoteStatus({})
      setPendingVotes({})
      setDroppedQuestions([])
      setZeroWeight(false)
      setVoterLoaded(false)
      setVoterError(null)
      shownIneligibleRef.current.clear()
      stateScopeRef.current = ''
      return
    }

    let cancelled = false
    const stale = () => cancelled && connectKeyRef.current !== key
    session
      .check()
      .then(async (checked) => {
        if (cancelled) return
        const vs = await resolveVoterState(client, election, checked, session.owner, session.authToken!)
        if (cancelled) return
        const failure = applyCheck(vs, scope)
        if (failure) failedVoterCheck(failure)

        // The gate reads this check's own evidence: the render's status may still hold a latch it has released.
        const latched = !!endedKeyRef.current && endedKeyRef.current === serverEndKey(election)
        const items = pendingItems(vs, withServerEnd(wireStatus, latched) === 'ONGOING')
        // A server end means the process is over: the render's status does not know yet.
        if (vs.serverEnd === 'ended' || items.length === 0) return
        // Skipped when a vote() (or the other StrictMode run) already relays.
        if (castInFlightRef.current) {
          resyncRef.current = true
          return
        }
        castSeqRef.current++
        castInFlightRef.current = true
        setVoting(true)
        setVoteStatus((prev) => ({ ...prev, ...Object.fromEntries(items.map((it) => [it.question.id, 'submitting'])) }))
        try {
          const { succeeded } = await relay(items, stale)
          if (!stale()) applyRelayResult(vs, succeeded)
        } catch {
          // statuses are already `failed`; the entries stay for the next try
        } finally {
          castInFlightRef.current = false
          if (resyncRef.current) {
            resyncRef.current = false
            setResync((n) => n + 1)
          }
          setVoting(false)
        }
      })
      .catch((err) => {
        // Keeps the last applied state; voterError carries the reason.
        if (!cancelled) {
          setVoterError(err instanceof Error ? err : new Error(String(err)))
          failedVoterCheck(err)
        }
      })
    return () => {
      cancelled = true
      connectRunRef.current++
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.authToken, session.owner, election?.id, election?.endDate, wireStatus, questionStatuses, resync])

  const castVotes = useCallback(
    async (encodedBallots: number[][], memos?: (string | undefined)[], options?: VoteCallOptions): Promise<string> => {
      castSeqRef.current++
      if (!election) throw new Error('Election not loaded')
      if (!session.connected) throw new Error('Voter is not authenticated for this election')
      // The session this cast belongs to: once it changes, the result is not written.
      const scope = `${session.connected}|${session.authToken}|${session.owner}|${election.id}`
      const staleCast = () => relayConfirmedRef.current.scope !== scope
      if (!staleCast()) setDroppedQuestions([])
      if (!chainId) {
        throw new Error('Missing chainId — the process read did not provide one; cannot cast a vote')
      }
      // Fail before consuming any one-shot CSP signature: a missing ballot at
      // question k would otherwise cast questions 0..k-1 and leave the voter
      // half-voted (and `?? []` would silently cast an empty ballot).
      if (election.questions.length === 0) {
        throw new Error('Process has no questions to vote on')
      }
      if (encodedBallots.length !== election.questions.length) {
        throw new Error(
          `Expected one encoded ballot per question (${election.questions.length}), got ${encodedBallots.length}`,
        )
      }
      if (options?.only !== undefined) {
        const ids = new Set(election.questions.map((q) => q.id))
        if (!Array.isArray(options.only) || options.only.length === 0 || ![...options.only].every((id) => ids.has(id))) {
          throw new Error("`only` must be a non-empty array of this process's question ids")
        }
      }
      // A copy: the caller's array must not change the signed set while the cast awaits.
      const only = options?.only && new Set(options.only)
      const inSet = (question: Question) => !only || only.has(question.id)
      if (memos) {
        if (memos.length > election.questions.length) {
          throw new Error(`Got ${memos.length} memos for ${election.questions.length} questions`)
        }
        for (const [i, memo] of memos.entries()) {
          // Only a fresh tx carries a memo, and a question outside `only` gets none.
          if (memo !== undefined && inSet(election.questions[i]) && new TextEncoder().encode(memo).length > MAX_MEMO_BYTES) {
            throw new Error(`Memo for question ${i} exceeds the chain's ${MAX_MEMO_BYTES} UTF-8-byte cap`)
          }
        }
      }

      // Pre-flight EVERY question before anything is consumed or relayed, so a
      // problem at question k can never leave questions 0..k-1 cast on chain.
      for (const [i, question] of election.questions.entries()) {
        if (!question.upstreamId) {
          throw new Error(`Question ${i} has no upstreamId; process may not be published yet`)
        }
      }

      // A fresh voter state decides every question. Never sign or relay on a
      // guess: if the check (or the verification it needs) fails, stop here.
      let vs: VoterState
      try {
        vs = await resolveVoterState(client, election, await session.check(), session.owner, session.authToken!)
      } catch (err) {
        throw new Error(COULD_NOT_VERIFY, { cause: err })
      }
      if (vs.unverified) throw new Error(COULD_NOT_VERIFY)
      // What the form was shown before this call applies the fresh state.
      const shownBefore = new Set(shownIneligibleRef.current)
      const seenBefore = stateScopeRef.current === scope
      if (!staleCast()) {
        applyVoterState(vs)
        stateScopeRef.current = scope
      }

      // The render's latch does not know what this call's own check read: an end
      // it reads counts, and a check that reads neither end nor open falls back to the latch.
      const endedIn = (state: VoterState) => state.serverEnd === 'ended' || (state.serverEnd === null && endedByServer)
      // Open, not reported not votable now, and named by `only`: what this call signs.
      const signableIn = (state: VoterState, question: Question) =>
        state.states[question.id] === 'open' &&
        isOpen(question) &&
        !state.notVotable[question.id] &&
        inSet(question) &&
        !endedIn(state)
      // A process the server ended takes no stored tx either.
      const reusable = (state: VoterState) => (endedIn(state) ? [] : pendingItems(state))
      // The stored txs a re-check no longer re-sends: their 'submitting' status is reset.
      const unsentOf = (before: RelayItem[], after: RelayItem[]) =>
        before.filter((r) => !after.some((a) => a.question.id === r.question.id))
      // Reads `vs` when called: a re-check after a refused batch replaces it.
      const signable = (question: Question) => signableIn(vs, question)
      const droppedOf = (state: VoterState): DroppedQuestion[] =>
        election.questions.flatMap((question, i) => {
          // A stored vote left out counts whatever ballot or `only` the call got: it would have gone out with it.
          const early = state.states[question.id] === 'pending' && isOpen(question) && earlyEndOf(state, question.id)
          if (early) return [{ questionId: question.id, reason: early }]
          const entry = state.notVotable[question.id]
          if (!entry || state.states[question.id] !== 'open' || !isOpen(question) || !inSet(question) || !encodedBallots[i]?.length) {
            return []
          }
          return [{ questionId: question.id, ...(entry.reason !== undefined && { reason: entry.reason }) }]
        })

      // Secret questions must never go out in cleartext, and only the ones this
      // call signs need their keys. Keys may legitimately be absent for a while
      // (the keykeepers publish them asynchronously): refuse, never cast unencrypted.
      for (const [i, question] of election.questions.entries()) {
        if (
          signable(question) &&
          question.secretUntilTheEnd &&
          !question.encryptionKeys?.length
        ) {
          throw new Error(
            `Question ${i} ("${question.id}") is secret but its encryption keys are not published yet; retry once the keykeepers publish them`,
          )
        }
      }

      const stateOf = (question: Question) => vs.states[question.id]
      // Why nothing is left to sign or re-send among the questions this call handles.
      const noWorkError = (state: VoterState): Error => {
        const named = election.questions.filter(inSet)
        if (only && named.every((q) => state.states[q.id] === 'confirmed')) {
          return new QuestionsAlreadyVotedError(named.map((q) => ({ questionId: q.id })))
        }
        const waiting = election.questions.filter(
          (q) => inSet(q) && (state.states[q.id] === 'open' || state.states[q.id] === 'pending'),
        )
        if (waiting.length > 0) {
          // `notVotable` has no entry for a stored question, so its closed status is set here.
          const ended = endedIn(state)
          const settled = waiting.map((q) => {
            const early = earlyEndOf(state, q.id)
            return { ...q, status: (early && NOT_VOTABLE_STATUS.get(early)) || (withServerEnd(q.status, ended) ?? q.status) }
          })
          return noOpenQuestionError(settled, state, isBeforeStart(election.startDate))
        }
        const unconfirmed = election.questions.flatMap((q) => {
          const st = state.states[q.id]
          return inSet(q) && (st === 'unconfirmed' || st === 'signed') ? [{ questionId: q.id, status: st }] : []
        })
        const ineligible = election.questions.filter((q) => inSet(q) && state.states[q.id] === 'ineligible')
        if (unconfirmed.length === 0 && ineligible.length > 0) {
          return new NoEligibleQuestionError(ineligible.map((q) => ({ questionId: q.id })))
        }
        return new UnconfirmedVoteError(unconfirmed)
      }
      const doneStates = election.questions.map((q) =>
        doneState(
          stateOf(q),
          vs.checked.questions.find((c) => c.questionId === q.id)?.canVote,
          shownIneligibleRef.current.has(q.id),
        ),
      )
      if (isVoterDone(doneStates)) {
        if (!staleCast()) setHasVoted(true)
        if (only) throw noWorkError(vs)
        throw new Error('Every question of this process has already been voted')
      }
      let reused = reusable(vs)
      let open = election.questions.map((question, i) => ({ question, i })).filter(({ question }) => signable(question))
      if (!staleCast()) setDroppedQuestions(droppedOf(vs))
      // With `only`, a pending question outside it is re-sent only along with a named one: a call
      // that sends nothing named must throw before it re-sends anything.
      const reusedCount = () => (only ? reused.filter(({ question }) => inSet(question)).length : reused.length)
      if (reusedCount() + open.length === 0) throw noWorkError(vs)
      // Fail before consuming any CSP signature: the batch endpoint hard-caps
      // at 100 envelopes and would reject the whole relay.
      if (reused.length + open.length > MAX_VOTE_BATCH) {
        throw new Error(
          `Cannot cast ${reused.length + open.length} votes in one call — the batch relay caps at ${MAX_VOTE_BATCH}`,
        )
      }

      // The form locks an ineligible question and sends it an empty ballot. If the
      // fresh check now says the voter can vote it, signing that ballot would spend
      // the CSP signature on a non-answer: refuse before anything is signed.
      const turned = open.filter(
        ({ question, i }) =>
          shownIneligibleRef.current.has(question.id) &&
          encodedBallots[i]?.length === 0 &&
          vs.checked.questions.some((q) => q.questionId === question.id && q.canVote === true),
      )
      // The reverse: shown eligible, now ineligible, and answered. Its answer
      // would be dropped after the form listed it, so refuse it too. Not before
      // a state was applied: a placeholder for a question not yet checked is fine.
      const lost = election.questions.filter(
        (question, i) =>
          seenBefore &&
          inSet(question) &&
          stateOf(question) === 'ineligible' &&
          !shownBefore.has(question.id) &&
          !!encodedBallots[i]?.length,
      )
      if (turned.length + lost.length > 0) {
        for (const { question } of turned) shownIneligibleRef.current.delete(question.id)
        const changed = [...turned.map(({ question }) => question), ...lost]
        throw new EligibilityChangedError(changed.map((question) => ({ questionId: question.id })))
      }

      // Only the questions this call handles: a skipped one (not open) would
      // otherwise sit at 'signing'/'submitting' with nothing to settle it.
      if (!staleCast()) {
        const handled = election.questions.filter((q) =>
          stateOf(q) === 'open' ? signable(q) : stateOf(q) !== 'pending' || reused.some((r) => r.question.id === q.id),
        )
        // A pending question outside `only` keeps its status until it goes out with a named one.
        const kept = handled.filter((q) => stateOf(q) === 'pending' && !inSet(q)).map((q) => q.id)
        const initial = handled
          .filter((q) => !kept.includes(q.id))
          .map((q): [string, QuestionVoteStatus] => [q.id, initialStatus[stateOf(q)]])
        setVoteStatus((prev) =>
          Object.fromEntries([
            ...initial,
            ...kept.flatMap((id): Array<[string, QuestionVoteStatus]> => (id in prev ? [[id, prev[id]]] : [])),
          ]),
        )
      }

      // Consume the open questions' one-shot CSP signatures — all in ONE
      // sign-batch call — and build and store every transaction BEFORE
      // relaying anything. Pending questions reuse their stored tx.
      const fresh: RelayItem[] = []
      const signFailures: Array<{ questionId: string; error: unknown }> = []
      const signSet = async (set: typeof open) => {
        const signers = set.map(() => new EphemeralSigner())
        const signatures = await session.signBatch(
          set.map(({ question }, k) => ({
            electionId: question.upstreamId!,
            address: signers[k].address,
          })),
        )
        return { set, signers, signatures }
      }
      let signed: Awaited<ReturnType<typeof signSet>> | null = null
      if (open.length > 0) {
        try {
          signed = await signSet(open)
        } catch (err) {
          // A refused batch spent no signature: drop what is not votable and sign the rest once.
          if (!(err instanceof VocdoniApiError && err.status === 401)) throw err
          const refusal = signRefusal(err)
          if (refusal) {
            // The backend names every refused ballot: drop exactly those and sign the rest once. A
            // whole-request reason (even sent with ballots), or a ballot outside this batch, stays an error.
            const refused = refusedIn(
              open,
              refusal.reason === undefined ? refusal.ballots : undefined,
              !election.census?.anonymous,
            )
            if (!refused || staleCast()) throw err
            let rest = open.filter(({ question }) => !refused.has(question.id))
            const refusedNotVotable = Object.fromEntries([...refused].map(([id, reason]) => [id, { reason }]))
            let unsent: RelayItem[] = []
            // The end refused here may be a stored question's: the refusal names only the ballots signed, so
            // one fresh check says whether a stored tx still goes out. Its failure keeps the 401.
            if (reused.length > 0 && [...refused.values()].some(isOverReason)) {
              let next: VoterState
              try {
                next = await resolveVoterState(client, election, await session.check(), session.owner, session.authToken!)
              } catch {
                throw err
              }
              if (next.unverified || staleCast() || rest.some(({ question }) => next.states[question.id] !== 'open')) {
                throw err
              }
              vs = { ...next, notVotable: { ...next.notVotable, ...refusedNotVotable } }
              const resent = reusable(vs)
              unsent = unsentOf(reused, resent)
              reused = resent
              rest = rest.filter(({ question }) => signable(question))
              if (!staleCast()) applyVoterState(vs)
            }
            // Nothing left to sign or re-send: a NoOpenQuestionError, as when the check reads every
            // open question not votable now, only if each reason says why the question is not open.
            if (rest.length + reusedCount() === 0 && ![...refused.values()].every((r) => NOT_VOTABLE_STATUS.has(r))) {
              throw err
            }
            vs = { ...vs, notVotable: { ...vs.notVotable, ...refusedNotVotable } }
            const removed = open.filter((o) => !rest.includes(o))
            open = rest
            setDroppedQuestions(droppedOf(vs))
            setVoteStatus((prev) => {
              const st = { ...prev }
              for (const { question } of [...removed, ...unsent]) delete st[question.id]
              return st
            })
            if (open.length > 0) {
              signed = await signSet(open)
            } else if (reusedCount() === 0) {
              throw noWorkError(vs)
            }
          } else {
            // A backend that does not say why: re-check once and sign what is still votable.
            let next: VoterState
            try {
              next = await resolveVoterState(client, election, await session.check(), session.owner, session.authToken!)
            } catch {
              throw err
            }
            const nextOpen = election.questions
              .map((question, i) => ({ question, i }))
              .filter(({ question }) => signableIn(next, question))
            const removed = open.filter(({ question }) => !nextOpen.some((n) => n.question.id === question.id))
            // Only a re-check that leaves every question's state as it was is this retry's:
            // any state change keeps the 401.
            const statesUnchanged = election.questions.every((question) => next.states[question.id] === vs.states[question.id])
            // Only a strict subset, each question dropped still not votable: a question that became
            // votable is not this retry's to sign.
            const narrowed =
              nextOpen.length < open.length &&
              nextOpen.every((n) => open.some((o) => o.question.id === n.question.id)) &&
              removed.every(({ question }) => !!next.notVotable[question.id])
            if (next.unverified || staleCast() || !statesUnchanged || !narrowed) throw err

            vs = next
            open = nextOpen
            // Same states as before, yet a re-check that reads the end re-sends none of the stored txs.
            const resent = reusable(next)
            const unsent = unsentOf(reused, resent)
            reused = resent
            if (!staleCast()) {
              applyVoterState(next)
              setDroppedQuestions(droppedOf(next))
              setVoteStatus((prev) => {
                const st = { ...prev }
                for (const { question } of [...removed, ...unsent]) delete st[question.id]
                return st
              })
            }
            if (open.length > 0) {
              signed = await signSet(open)
            } else if (reusedCount() === 0) {
              throw noWorkError(next)
            }
          }
        }
      }
      if (signed) {
        const { set, signers, signatures } = signed
        // An anonymous census gets a blind CSP signature, which the chain
        // verifies against the blind-salted census key rather than as a plain
        // ECDSA signature over the bundle.
        const proofType = election.census?.anonymous ? ProofCA_Type.ECDSA_BLIND_PIDSALTED : undefined

        // A CSP signature is one-shot: signBatch() has already consumed every
        // authorization it granted. Throwing here would discard the successful
        // ones unrelayed, so relay what did sign and report the rest as a
        // partial failure.
        set.forEach(({ question, i }, k) => {
          const result = signatures[k]
          if (!result?.signature) {
            signFailures.push({
              questionId: question.id,
              error: new Error(
                `The CSP did not sign question ${i} ("${question.id}"): ${result?.error ?? result?.code ?? 'no result'}`,
              ),
            })
            if (!staleCast()) setVoteStatus((st) => ({ ...st, [question.id]: 'failed' }))
            return
          }
          const txPayload = buildVoteTransaction({
            processId: question.upstreamId!,
            choices: encodedBallots[i],
            chainId,
            signer: signers[k],
            cspSignature: result.signature,
            cspWeight: result.weight,
            proofType,
            encryptionKeys: question.secretUntilTheEnd ? question.encryptionKeys : undefined,
            memo: memos?.[i],
          })
          const nullifier = voteNullifier(signers[k].address, question.upstreamId!)
          // Stored BEFORE the relay: a relay whose answer never comes back can
          // then be re-sent as the same bytes, with no new signature.
          if (session.owner) {
            savePendingVote(question.upstreamId!, { owner: session.owner, nullifier, txPayload, savedAt: Date.now() })
          }
          fresh.push({ question, i, txPayload, nullifier })
          if (!staleCast()) setVoteStatus((st) => ({ ...st, [question.id]: 'submitting' }))
        })
      }

      // Nothing to relay at all: nothing was consumed that a retry could not
      // consume again, so this is a plain, fully-retryable error. With `only`, a
      // pending question outside it does not count: it goes out only with a named one.
      const items = [...reused, ...fresh].sort((a, b) => a.i - b.i)
      if (!items.some(({ question }) => inSet(question))) throw signFailures[0].error
      if (only && !staleCast()) {
        const outside = items.filter(({ question }) => !inSet(question))
        setVoteStatus((st) => ({ ...st, ...Object.fromEntries(outside.map(({ question }) => [question.id, 'submitting'])) }))
      }

      const { succeeded, failed: relayFailed } = await relay(items, staleCast)
      // Questions the CSP refused start out failed: they were never relayed.
      const failed = [...signFailures, ...relayFailed]
      if (!staleCast()) applyRelayResult(vs, succeeded)
      // With `only`, the result is a named question's id, in question order; `voteIds` keeps them all.
      const indexOf = (s: { questionId: string }) => election.questions.findIndex((q) => q.id === s.questionId)
      const ours = only
        ? succeeded.filter((s) => only.has(s.questionId)).sort((a, b) => indexOf(a) - indexOf(b))
        : succeeded

      if (failed.length > 0) {
        // `voteId` is null-or-a-real-nullifier; '' would break that for every
        // consumer that treats it as "the vote id we have".
        const firstVoteId = ours.find((s) => !!s.voteId)?.voteId
        if (firstVoteId && !staleCast()) setVoteId((prev) => prev ?? firstVoteId)
        throw new PartialVoteError(succeeded, failed)
      }

      // The first cast question's vote id (on a resumed call, the first of the
      // questions cast by THIS call).
      const resultVoteId = ours[0]?.voteId ?? ''
      if (resultVoteId && !staleCast()) setVoteId(resultVoteId)
      return resultVoteId
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [election, session, chainId, client, status, endedByServer, relay, applyVoterState, applyRelayResult],
  )

  // Public vote(): the cast wrapped in the in-flight flag, so UIs can show a
  // "processing your vote" state and guard against double submits. The flag
  // clears on settle either way — including a PartialVoteError, where the UI
  // is expected to offer a retry, not stay stuck "processing".
  const vote = useCallback(
    async (encodedBallots: number[][], memos?: (string | undefined)[], options?: VoteCallOptions): Promise<string> => {
      if (castInFlightRef.current) {
        throw new Error(
          'A vote for this process is still being relayed — wait for it to settle before voting again',
        )
      }
      castInFlightRef.current = true
      setVoting(true)
      try {
        return await castVotes(encodedBallots, memos, options)
      } finally {
        castInFlightRef.current = false
        if (resyncRef.current) {
          resyncRef.current = false
          setResync((n) => n + 1)
        }
        setVoting(false)
      }
    },
    [castVotes],
  )

  // The tab's stored txs are NOT dropped: clearing the session must never lose
  // a vote that is signed but not on chain yet.
  const clearVoter = useCallback(() => {
    setVoteId(null)
    setVoteIds({})
    setVoteStatus({})
    setHasVoted(false)
    setIsInCensus(false)
    setVoterQuestions([])
    setPendingVotes({})
    setDroppedQuestions([])
    setZeroWeight(false)
    setVoterLoaded(false)
    setVoterError(null)
    shownIneligibleRef.current.clear()
    stateScopeRef.current = ''
    session.clear()
  }, [session])

  const isAbleToVote =
    session.connected &&
    isInCensus &&
    !hasVoted &&
    voterQuestions.some((q) => {
      const question = election?.questions.find((eq) => eq.id === q.questionId)
      return (
        !!question &&
        isOpen(question) &&
        q.canVote &&
        !q.hasVoted &&
        (!q.hasSigned || !!pendingVotes[q.questionId])
      )
    })

  const value = useMemo<ElectionContextValue>(
    () => ({
      election,
      status,
      chainId,
      explorerUrl: explorer,
      results,
      loading,
      error: error ?? null,
      authToken: session.authToken,
      connected: session.connected,
      challengePending: session.challengePending,
      weight: session.weight,
      auth0: session.auth0,
      auth1: session.auth1,
      resend: session.resend,
      check: session.check,
      sign: session.sign,
      signBatch: session.signBatch,
      isInCensus,
      voterQuestions,
      hasVoted,
      endedByServer,
      zeroWeight,
      voterLoaded,
      voterError,
      refreshVoter,
      pendingVotes,
      droppedQuestions,
      vote,
      voting,
      voteStatus,
      voteIds,
      voteId,
      isAbleToVote,
      clearVoter,
    }),
    [election, status, chainId, explorer, results, loading, error, session, isInCensus, voterQuestions, hasVoted, endedByServer, zeroWeight, voterLoaded, voterError, refreshVoter, pendingVotes, droppedQuestions, vote, voting, voteStatus, voteIds, voteId, isAbleToVote, clearVoter],
  )

  return (
    <ElectionAuthContext.Provider value={session}>
      <ElectionContext.Provider value={value}>{children}</ElectionContext.Provider>
    </ElectionAuthContext.Provider>
  )
}

export function useElection(): ElectionContextValue {
  const ctx = useContext(ElectionContext)
  if (!ctx) {
    throw new Error(
      'useElection() must be used inside <ElectionProvider>. ' +
        'Make sure the component is wrapped in <ElectionProvider>.',
    )
  }
  return ctx
}
