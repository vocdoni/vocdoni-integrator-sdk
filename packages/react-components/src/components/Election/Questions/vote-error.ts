import { ApiErrorCode, isApiError, signRefusal } from '@vocdoni/api-client'

/** One question's failure, as carried by `PartialVoteError.failed`. */
type FailedQuestion = { questionId: string; error: unknown }

/**
 * A `PartialVoteError` from `useElection().vote()`, matched by `name` rather
 * than `instanceof`: two resolved copies of the providers package give two
 * distinct classes, and a mocked module leaves the export undefined.
 */
type PartialVoteErrorLike = Error & {
  succeeded?: Array<{ questionId: string }>
  failed?: FailedQuestion[]
}

const isPartialVoteError = (error: unknown): error is PartialVoteErrorLike =>
  error instanceof Error && error.name === 'PartialVoteError' && Array.isArray((error as PartialVoteErrorLike).failed)

const messageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : ''
}

export type VoteErrorTranslate = (key: string, substitutions?: Record<string, unknown>) => string

/**
 * The provider's message for a vote whose outcome is unknown: the check that
 * would confirm it on chain failed. It is not a rejection.
 */
const COULD_NOT_CONFIRM = 'could not confirm the vote on chain yet'

/** A reason as the voter reads it: the unknown outcome is localized, the chain's words are kept. */
const reasonOf = (message: string, t: VoteErrorTranslate) =>
  message === COULD_NOT_CONFIRM ? t('errors.vote_unconfirmed') : message

/**
 * Distinct per-question reasons, in order. A batch usually fails for one
 * reason, and repeating it once per question would bury it.
 */
const distinctReasons = (failed: FailedQuestion[], t: VoteErrorTranslate): string[] => {
  const seen = new Set<string>()
  for (const f of failed) {
    const message = messageOf(f.error).trim()
    if (message) seen.add(reasonOf(message, t))
  }
  return [...seen]
}

/** Statuses a question never leaves for an open one again. */
const CLOSED_STATUSES: string[] = ['ENDED', 'RESULTS', 'CANCELED']

/** Check reasons for a question that will not open again, or one that is not open yet. */
export const CLOSED_REASONS: string[] = ['closed', 'canceled']
const NOT_OPEN_REASONS: string[] = ['paused', 'not_started', 'not_published']

/**
 * The sentence for a `NoOpenQuestionError`. Closed questions read as closed; a
 * question that may be running, or is not votable for a reason other than its
 * timing, reads as not votable; the rest read as not open yet.
 */
const noOpenQuestionMessage = (
  questions: Array<{ status: string; reason?: string }>,
  t: VoteErrorTranslate,
): string => {
  const plural = questions.length > 1
  const closed = questions.length > 0 && questions.every((q) => CLOSED_STATUSES.includes(q.status))
  if (closed) return t(plural ? 'errors.vote_closed_questions' : 'errors.vote_closed_question')
  const notOpenYet = (q: { status: string; reason?: string }) =>
    q.status !== 'ONGOING' &&
    (q.reason === undefined || CLOSED_REASONS.includes(q.reason) || NOT_OPEN_REASONS.includes(q.reason))
  if (!questions.every(notOpenYet)) {
    return t(plural ? 'errors.vote_not_votable_questions' : 'errors.vote_not_votable_question')
  }
  return t(plural ? 'errors.vote_no_open_questions' : 'errors.vote_no_open_question')
}

/** Sign refusal reasons with no check-reason sentence; whole-request ones reuse the auth and form texts. */
const REFUSAL_KEYS = new Map<string, string>([
  ['not_in_census', 'vote.disabled.not_in_census'],
  ['zero_weight', 'csp.errors.zero_voting_weight'],
  ['unavailable', 'errors.vote_refused_unavailable'],
  ['unknown_election', 'errors.vote_refused_unknown_election'],
])

/** The sentence for a refused sign request, worded like the check's reasons; `undefined` when it says nothing usable. */
const signRefusalMessage = (error: unknown, t: VoteErrorTranslate): string | undefined => {
  const refusal = signRefusal(error)
  if (refusal?.reason !== undefined) {
    const key = REFUSAL_KEYS.get(refusal.reason)
    return key && t(key)
  }
  const ballots = refusal?.ballots ?? []
  if (ballots.length === 0) return undefined
  const plural = ballots.length > 1
  const reasons = [...new Set(ballots.map((b) => b.reason))]
  const all = (list: string[]) => reasons.every((r) => list.includes(r))
  if (all(CLOSED_REASONS)) return t(plural ? 'errors.vote_closed_questions' : 'errors.vote_closed_question')
  if (all(NOT_OPEN_REASONS)) return t(plural ? 'errors.vote_no_open_questions' : 'errors.vote_no_open_question')
  if (all(['not_eligible'])) return t(plural ? 'errors.vote_ineligible_questions' : 'errors.vote_ineligible_question')
  const key = reasons.length === 1 ? REFUSAL_KEYS.get(reasons[0]) : undefined
  return key ? t(key) : t(plural ? 'errors.vote_not_votable_questions' : 'errors.vote_not_votable_question')
}

/**
 * Turns a thrown `vote()` failure into the sentence the voter reads: a
 * localized lead plus the chain's own reason, relayed by the backend as each
 * envelope's `error` and the only account of why the vote did not count.
 */
export const describeVoteError = (error: unknown, t: VoteErrorTranslate): string => {
  // By name, like PartialVoteError: no question the voter has left is open.
  if (error instanceof Error && error.name === 'NoOpenQuestionError') {
    const { questions = [] } = error as Error & { questions?: Array<{ status: string; reason?: string }> }
    return noOpenQuestionMessage(questions, t)
  }
  // By name too: the voter has no question left that they can vote on.
  if (error instanceof Error && error.name === 'NoEligibleQuestionError') {
    const { questions = [] } = error as Error & { questions?: Array<{ questionId: string }> }
    return t(questions.length > 1 ? 'errors.vote_ineligible_questions' : 'errors.vote_ineligible_question')
  }
  // By name too: every question named in `only` is already on chain.
  if (error instanceof Error && error.name === 'QuestionsAlreadyVotedError') {
    const { questions = [] } = error as Error & { questions?: Array<{ questionId: string }> }
    return t(questions.length > 1 ? 'errors.vote_already_voted_questions' : 'errors.vote_already_voted_question')
  }
  // By name too: an ineligible question turned eligible since the ballot was shown.
  if (error instanceof Error && error.name === 'EligibilityChangedError') return t('errors.vote_eligibility_changed')
  // The relay refused the ballot itself: the backend's detail names the rule, which the voter cannot act on.
  if (isApiError(error, ApiErrorCode.InvalidBallot)) return t('errors.invalid_ballot')
  if (isPartialVoteError(error)) {
    const cast = error.succeeded?.length ?? 0
    const failed = error.failed ?? []
    const reasons = distinctReasons(failed, t)
    return t('errors.vote_partial', {
      cast,
      total: cast + failed.length,
      detail: reasons.join(' '),
    }).trim()
  }

  const refused = signRefusalMessage(error, t)
  if (refused) return refused

  const detail = messageOf(error).trim()
  if (detail === COULD_NOT_CONFIRM) return t('errors.vote_unconfirmed')
  return detail ? t('errors.vote_failed', { detail }) : t('errors.vote_failed_unknown')
}
