import { ApiErrorCode, signRefusal } from '@vocdoni/api-client'
import type { FieldErrors } from 'react-hook-form'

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

/** By name and code, like signRefusal: a second copy of api-client throws its own VocdoniApiError class. */
const isInvalidBallot = (error: unknown): boolean =>
  error instanceof Error &&
  error.name === 'VocdoniApiError' &&
  (error as { code?: unknown }).code === ApiErrorCode.InvalidBallot

const messageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : ''
}

export type VoteErrorTranslate = (key: string, substitutions?: Record<string, unknown>) => string

/**
 * Why a `vote()` failed, as a stable code for apps to branch on. Retrying can
 * help for `outcome_unknown`, never for `unconfirmed`.
 */
export type VoteErrorCode =
  | 'partial'
  | 'no_open_question'
  | 'closed'
  | 'not_votable'
  | 'ineligible'
  | 'already_voted'
  | 'eligibility_changed'
  | 'invalid_ballot'
  | 'not_in_census'
  | 'zero_weight'
  | 'unavailable'
  | 'unknown_election'
  | 'outcome_unknown'
  | 'unconfirmed'
  | 'ballot_changed'
  | 'unknown'

/** The code of a question that failed inside a `PartialVoteError`. */
export type VoteQuestionFailure = { questionId: string; code: VoteErrorCode; error: unknown }

/** The `root.vote` error of the questions form: the message as shown, and what it was made of. */
export type VoteFormError = {
  type: 'vote'
  message: string
  code: VoteErrorCode
  error: unknown
  failed: VoteQuestionFailure[]
}

/**
 * The provider's message for a vote whose outcome is unknown: the check that
 * would confirm it on chain failed. It is not a rejection.
 */
const COULD_NOT_CONFIRM = 'could not confirm the vote on chain yet'

/** Statuses a question never leaves for an open one again. */
export const CLOSED_STATUSES: string[] = ['ENDED', 'RESULTS', 'CANCELED']

/** Check reasons for a question that will not open again, or one that is not open yet. */
export const CLOSED_REASONS: string[] = ['closed', 'canceled']
const NOT_OPEN_REASONS: string[] = ['paused', 'not_started', 'not_published']

/** Sign refusal reasons with no check-reason sentence; whole-request ones reuse the auth and form texts. */
const REFUSAL_CODES = new Map<string, VoteErrorCode>([
  ['not_in_census', 'not_in_census'],
  ['zero_weight', 'zero_weight'],
  ['unavailable', 'unavailable'],
  ['unknown_election', 'unknown_election'],
])

/**
 * The code of a `NoOpenQuestionError`. Closed questions read as closed; a
 * question that may be running, or is not votable for a reason other than its
 * timing, reads as not votable; the rest read as not open yet.
 */
const noOpenQuestionCode = (questions: Array<{ status: string; reason?: string }>): VoteErrorCode => {
  const closed = questions.length > 0 && questions.every((q) => CLOSED_STATUSES.includes(q.status))
  if (closed) return 'closed'
  const notOpenYet = (q: { status: string; reason?: string }) =>
    q.status !== 'ONGOING' &&
    (q.reason === undefined || CLOSED_REASONS.includes(q.reason) || NOT_OPEN_REASONS.includes(q.reason))
  return questions.every(notOpenYet) ? 'no_open_question' : 'not_votable'
}

/**
 * The code of a refused sign request; `undefined` when it says nothing usable.
 * Whole-request reasons with no code (e.g. `closed`) are not guessed at.
 */
const signRefusalCode = (error: unknown): { code: VoteErrorCode; plural: boolean } | undefined => {
  const refusal = signRefusal(error)
  if (refusal?.reason !== undefined) {
    const code = REFUSAL_CODES.get(refusal.reason)
    return code ? { code, plural: false } : undefined
  }
  const ballots = refusal?.ballots ?? []
  if (ballots.length === 0) return undefined
  const plural = ballots.length > 1
  const reasons = [...new Set(ballots.map((b) => b.reason))]
  const all = (list: string[]) => reasons.every((r) => list.includes(r))
  if (all(CLOSED_REASONS)) return { code: 'closed', plural }
  if (all(NOT_OPEN_REASONS)) return { code: 'no_open_question', plural }
  if (all(['not_eligible'])) return { code: 'ineligible', plural }
  const code = reasons.length === 1 ? REFUSAL_CODES.get(reasons[0]) : undefined
  return code ? { code, plural: false } : { code: 'not_votable', plural }
}

/**
 * Classifies a thrown `vote()` failure. Errors are matched by `name`, not
 * `instanceof`; `cause` is not followed, so the outer error decides its code.
 */
const classify = (error: unknown): { code: VoteErrorCode; plural: boolean } => {
  // By name, like PartialVoteError: no question the voter has left is open.
  if (error instanceof Error && error.name === 'NoOpenQuestionError') {
    const { questions = [] } = error as Error & { questions?: Array<{ status: string; reason?: string }> }
    return { code: noOpenQuestionCode(questions), plural: questions.length > 1 }
  }
  // By name too: the voter has no question left that they can vote on.
  if (error instanceof Error && error.name === 'NoEligibleQuestionError') {
    const { questions = [] } = error as Error & { questions?: Array<{ questionId: string }> }
    return { code: 'ineligible', plural: questions.length > 1 }
  }
  // By name too: every question named in `only` is already on chain.
  if (error instanceof Error && error.name === 'QuestionsAlreadyVotedError') {
    const { questions = [] } = error as Error & { questions?: Array<{ questionId: string }> }
    return { code: 'already_voted', plural: questions.length > 1 }
  }
  // By name too: the whole process is already on chain, and nothing is left to cast.
  if (error instanceof Error && error.name === 'ProcessAlreadyVotedError') {
    return { code: 'already_voted', plural: false }
  }
  // By name too: an ineligible question turned eligible since the ballot was shown.
  if (error instanceof Error && error.name === 'EligibilityChangedError') {
    return { code: 'eligibility_changed', plural: false }
  }
  // The relay refused the ballot itself: the backend's detail names the rule, which the voter cannot act on.
  if (isInvalidBallot(error)) return { code: 'invalid_ballot', plural: false }
  // By name too: the outcome is unknown, and the form must not read it as a rejection.
  if (error instanceof Error && error.name === 'VoteOutcomeUnknownError') {
    return { code: 'outcome_unknown', plural: false }
  }
  if (isPartialVoteError(error)) return { code: 'partial', plural: false }

  const refused = signRefusalCode(error)
  if (refused) return refused

  const detail = messageOf(error).trim()
  if (detail === COULD_NOT_CONFIRM) return { code: 'outcome_unknown', plural: false }
  if (error instanceof Error && error.name === 'UnconfirmedVoteError') return { code: 'unconfirmed', plural: false }
  return { code: 'unknown', plural: false }
}

/** A reason as the voter reads it: the unknown outcome is localized, the chain's words are kept. */
const reasonOf = (message: string, code: VoteErrorCode, t: VoteErrorTranslate) =>
  code === 'outcome_unknown' ? t('errors.vote_unconfirmed') : message

/**
 * Distinct per-question reasons, in order. A batch usually fails for one
 * reason, and repeating it once per question would bury it.
 */
const distinctReasons = (failed: FailedQuestion[], t: VoteErrorTranslate): string[] => {
  const seen = new Set<string>()
  for (const f of failed) {
    const message = messageOf(f.error).trim()
    if (message) seen.add(reasonOf(message, classify(f.error).code, t))
  }
  return [...seen]
}

/** The code of a thrown `vote()` failure. */
export const voteErrorCode = (error: unknown): VoteErrorCode => classify(error).code

/** The failed questions of a `PartialVoteError`, each with its code; `[]` for any other error. */
export const voteErrorFailures = (error: unknown): VoteQuestionFailure[] =>
  isPartialVoteError(error)
    ? (error.failed ?? []).map((f) => ({ questionId: f.questionId, code: classify(f.error).code, error: f.error }))
    : []

/** The `root.vote` error of a questions form; `undefined` when there is none, or it was set without a code. */
export const voteFormError = (errors: FieldErrors): VoteFormError | undefined => {
  const vote = errors.root?.vote as Partial<VoteFormError> | undefined
  if (!vote || typeof vote.message !== 'string' || vote.code === undefined || !Array.isArray(vote.failed)) {
    return undefined
  }
  return { type: 'vote', message: vote.message, code: vote.code, error: vote.error, failed: vote.failed }
}

/** The sentence per code, with its plural when it names several questions. */
const SENTENCE_KEYS: Partial<Record<VoteErrorCode, { one: string; many?: string }>> = {
  no_open_question: { one: 'errors.vote_no_open_question', many: 'errors.vote_no_open_questions' },
  closed: { one: 'errors.vote_closed_question', many: 'errors.vote_closed_questions' },
  not_votable: { one: 'errors.vote_not_votable_question', many: 'errors.vote_not_votable_questions' },
  ineligible: { one: 'errors.vote_ineligible_question', many: 'errors.vote_ineligible_questions' },
  already_voted: { one: 'errors.vote_already_voted_question', many: 'errors.vote_already_voted_questions' },
  eligibility_changed: { one: 'errors.vote_eligibility_changed' },
  invalid_ballot: { one: 'errors.invalid_ballot' },
  not_in_census: { one: 'vote.disabled.not_in_census' },
  zero_weight: { one: 'csp.errors.zero_voting_weight' },
  unavailable: { one: 'errors.vote_refused_unavailable' },
  unknown_election: { one: 'errors.vote_refused_unknown_election' },
  outcome_unknown: { one: 'errors.vote_unconfirmed' },
}

/**
 * Turns a thrown `vote()` failure into the sentence the voter reads: a
 * localized lead plus the chain's own reason, relayed by the backend as each
 * envelope's `error` and the only account of why the vote did not count.
 */
export const describeVoteError = (error: unknown, t: VoteErrorTranslate): string => {
  const { code, plural } = classify(error)
  if (isPartialVoteError(error)) {
    const cast = error.succeeded?.length ?? 0
    const failed = error.failed ?? []
    return t('errors.vote_partial', {
      cast,
      total: cast + failed.length,
      detail: distinctReasons(failed, t).join(' '),
    }).trim()
  }

  // Kept as the detail sentence: the text shown for this error must not change with its code.
  const keys = SENTENCE_KEYS[code]
  if (keys && !(error instanceof Error && error.name === 'ProcessAlreadyVotedError')) {
    return t(plural && keys.many ? keys.many : keys.one)
  }

  const detail = messageOf(error).trim()
  return detail ? t('errors.vote_failed', { detail }) : t('errors.vote_failed_unknown')
}
