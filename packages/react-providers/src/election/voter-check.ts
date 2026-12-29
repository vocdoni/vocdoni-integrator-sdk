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

/** The check reports the voter's census weight as zero, so there is nothing to vote. */
export const isZeroWeight = (checked: Pick<ProcessCheckResponse, 'questions'>) =>
  checked.questions.some((q) => q.reason === 'zero_weight')

const SETTLED = new Set<QuestionStatus>(['ENDED', 'RESULTS', 'CANCELED'])

/** A process the server ended reads `ENDED`, unless the wire status already says it is settled. */
export function withServerEnd(status: QuestionStatus | null, ended: boolean): QuestionStatus | null {
  return ended && status !== null && !SETTLED.has(status) ? 'ENDED' : status
}
