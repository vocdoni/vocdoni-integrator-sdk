import type {
  ProcessCheckResponse,
  ProcessQuestionStatus,
  QuestionStatus,
  VotingProcessResponse,
} from '@vocdoni/api-types'

/**
 * Whether a `canVote: false` question is ineligible for the voter. `closed` is the
 * process's end, not the voter's eligibility; an absent or unknown reason (an older
 * backend) keeps the `legacy` rule.
 */
export function isIneligibleQuestion(q: Pick<ProcessQuestionStatus, 'canVote' | 'reason'>, legacy: boolean): boolean {
  if (q.canVote !== false) return false
  if (q.reason === 'not_in_census' || q.reason === 'not_eligible') return true
  if (q.reason === 'closed') return false
  return legacy
}

/** What a voter check says about the process's end, by the server's clock. */
export type ServerEnd = 'ended' | 'open' | null

/**
 * `ended` when a question is blocked as `closed`, `open` when one can be voted,
 * null when the check says neither (every question `not_eligible`, an older backend).
 */
export function serverEndOf(checked: Pick<ProcessCheckResponse, 'questions'>): ServerEnd {
  if (checked.questions.some((q) => q.canVote === false && q.reason === 'closed')) return 'ended'
  if (checked.questions.some((q) => q.canVote === true)) return 'open'
  return null
}

/** Identifies the process and end date a server end applies to: a new end date is a new key. */
export function serverEndKey(
  election: Pick<VotingProcessResponse, 'id' | 'endDate'> | null | undefined,
): string | null {
  return election ? `${election.id}:${Date.parse(election.endDate ?? '')}` : null
}

/** The check reports the voter's census weight as zero, so there is nothing to vote. A vote or signature proves weight. */
export const isZeroWeight = (checked: Pick<ProcessCheckResponse, 'questions'>) =>
  checked.questions.some((q) => q.reason === 'zero_weight') &&
  !checked.questions.some((q) => q.hasVoted || q.hasSigned)

/** A factor in [0.8, 1.2] that spreads retries across tabs, so they do not all hit the API at once. */
export const jitterFactor = (random: number): number => 1 + (random * 2 - 1) * 0.2

/** Backoff for a failed check: 5 s doubling to 60 s, scaled by the tab's jitter factor. */
export function checkRetryDelay(failures: number, factor = 1): number {
  const exponent = Math.min(Math.max(failures - 1, 0), 6)
  return Math.round(Math.min(60_000, 5_000 * 2 ** exponent) * factor)
}

/** A check that failed for a reason a retry may fix: not a 401 and not a final 4xx (408 and 429 retry). */
export function shouldRetryCheck(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  if (typeof status !== 'number') return true
  if (status === 401) return false
  return status < 400 || status >= 500 || status === 408 || status === 429
}

const SETTLED = new Set<QuestionStatus>(['ENDED', 'RESULTS', 'CANCELED'])

/** A process the server ended reads `ENDED`, unless the wire status already says it is settled. */
export function withServerEnd(status: QuestionStatus | null, ended: boolean): QuestionStatus | null {
  return ended && status !== null && !SETTLED.has(status) ? 'ENDED' : status
}
