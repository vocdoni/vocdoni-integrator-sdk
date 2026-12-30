import { VocdoniApiError } from '@vocdoni/api-client'
import type { FieldErrors } from 'react-hook-form'
import { describe, expect, it } from 'vitest'
import { voteErrorCode, voteErrorFailures, voteFormError } from './vote-error'

/** An error carrying a `name`, as the providers and the SDK throw them. */
const named = (name: string, message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { name }, extra)

const partial = (
  succeeded: Array<{ questionId: string }>,
  failed: Array<{ questionId: string; error: unknown }>,
) => named('PartialVoteError', 'Vote partially failed', { succeeded, failed })

/** A sign request the CSP refused, with the reasons it gave. */
const refused = (data: unknown) =>
  new VocdoniApiError(401, { error: 'refused', code: 40001, data }, 'member not eligible', 40001, data)

const ballot = (index: number, reason: string) => ({ index, upstreamId: 'aa'.repeat(32), reason })

const UNCONFIRMED = 'could not confirm the vote on chain yet'

describe('voteErrorCode', () => {
  it.each([
    ['partial', partial([], [{ questionId: 'q-0', error: new Error('x') }])],
    ['no_open_question', named('NoOpenQuestionError', 'none open', { questions: [] })],
    ['closed', named('NoOpenQuestionError', 'closed', { questions: [{ status: 'ENDED' }] })],
    ['not_votable', named('NoOpenQuestionError', 'not votable', { questions: [{ status: 'ONGOING' }] })],
    ['ineligible', named('NoEligibleQuestionError', 'ineligible', { questions: [{ questionId: 'q-0' }] })],
    ['already_voted', named('QuestionsAlreadyVotedError', 'voted', { questions: [{ questionId: 'q-0' }] })],
    ['eligibility_changed', named('EligibilityChangedError', 'changed')],
    ['invalid_ballot', new VocdoniApiError(400, null, 'rule broken', 40187)],
    ['not_in_census', refused({ reason: 'not_in_census' })],
    ['zero_weight', refused({ reason: 'zero_weight' })],
    ['unavailable', refused({ reason: 'unavailable' })],
    ['unknown_election', refused({ reason: 'unknown_election' })],
    ['outcome_unknown', named('VoteOutcomeUnknownError', 'any other text')],
    ['unconfirmed', named('UnconfirmedVoteError', 'No question left to vote')],
    ['unknown', new Error('something else')],
  ])('%s', (code, error) => {
    expect(voteErrorCode(error)).toBe(code)
  })

  it.each([
    ['closed', [ballot(0, 'closed')], 'closed'],
    ['closed and canceled', [ballot(0, 'closed'), ballot(1, 'canceled')], 'closed'],
    ['paused', [ballot(0, 'paused')], 'no_open_question'],
    ['not_started and not_published', [ballot(0, 'not_started'), ballot(1, 'not_published')], 'no_open_question'],
    ['not_eligible', [ballot(0, 'not_eligible')], 'ineligible'],
    ['a single unknown_election', [ballot(0, 'unknown_election')], 'unknown_election'],
    ['mixed reasons', [ballot(0, 'closed'), ballot(1, 'not_eligible')], 'not_votable'],
    ['an unknown reason', [ballot(0, 'some_new_reason')], 'not_votable'],
  ])('classifies refused ballots: %s', (_case, ballots, code) => {
    expect(voteErrorCode(refused({ ballots }))).toBe(code)
  })

  it('classifies the whole-process already-voted error as already_voted', () => {
    expect(voteErrorCode(named('ProcessAlreadyVotedError', 'Every question of this process has already been voted'))).toBe(
      'already_voted',
    )
  })

  it('classifies a 40187 from another copy of api-client by name and code, not instanceof', () => {
    expect(voteErrorCode(Object.assign(new Error('rule broken'), { name: 'VocdoniApiError', code: 40187 }))).toBe(
      'invalid_ballot',
    )
  })

  it('reads a whole-request refusal with no code as unknown', () => {
    expect(voteErrorCode(refused({ reason: 'closed' }))).toBe('unknown')
  })

  it('classifies NoOpenQuestionError by its questions', () => {
    expect(voteErrorCode(named('NoOpenQuestionError', 'x', { questions: [{ status: 'UPCOMING' }] }))).toBe(
      'no_open_question',
    )
    const ended = { questions: [{ status: 'ENDED' }, { status: 'RESULTS' }] }
    expect(voteErrorCode(named('NoOpenQuestionError', 'x', ended))).toBe('closed')
    expect(voteErrorCode(named('NoOpenQuestionError', 'x', { questions: [{ status: 'ONGOING' }] }))).toBe('not_votable')
  })

  it('reads the plain error of a providers package without the class as outcome_unknown', () => {
    expect(voteErrorCode(new Error(UNCONFIRMED))).toBe('outcome_unknown')
  })

  it('classifies a thrown string by its text', () => {
    expect(voteErrorCode(UNCONFIRMED)).toBe('outcome_unknown')
    expect(voteErrorCode('relay unreachable')).toBe('unknown')
  })

  it('keeps the outcome unknown apart from UnconfirmedVoteError, where a retry does not help', () => {
    expect(voteErrorCode(named('UnconfirmedVoteError', 'x'))).not.toBe(
      voteErrorCode(named('VoteOutcomeUnknownError', UNCONFIRMED)),
    )
  })

  it('classifies by the outer error, not by its cause', () => {
    const outer = named('VoteOutcomeUnknownError', UNCONFIRMED, {
      cause: new VocdoniApiError(400, null, 'rule broken', 40187),
    })
    expect(voteErrorCode(outer)).toBe('outcome_unknown')
  })
})

describe('voteErrorFailures', () => {
  it('gives each failed question of a partial error its code', () => {
    const unknownOutcome = named('VoteOutcomeUnknownError', UNCONFIRMED)
    const other = new Error('Vote for question q-2 did not complete')
    const error = partial([{ questionId: 'q-0' }], [
      { questionId: 'q-1', error: unknownOutcome },
      { questionId: 'q-2', error: other },
    ])

    expect(voteErrorFailures(error)).toEqual([
      { questionId: 'q-1', code: 'outcome_unknown', error: unknownOutcome },
      { questionId: 'q-2', code: 'unknown', error: other },
    ])
  })

  it('is empty for any other error', () => {
    expect(voteErrorFailures(new Error('x'))).toEqual([])
    expect(voteErrorFailures(named('UnconfirmedVoteError', 'x'))).toEqual([])
  })
})

describe('voteFormError', () => {
  it('is undefined when the form has no vote error', () => {
    expect(voteFormError({})).toBeUndefined()
  })

  it('is undefined when root.vote has no code', () => {
    const errors = { root: { vote: { type: 'vote', message: 'x' } } } as FieldErrors
    expect(voteFormError(errors)).toBeUndefined()
  })

  it('reads the code, the error and the failed questions back from root.vote', () => {
    const error = partial([], [{ questionId: 'q-0', error: new Error(UNCONFIRMED) }])
    const failed = voteErrorFailures(error)
    const errors = { root: { vote: { type: 'vote', message: 'shown', code: 'partial', error, failed } } } as FieldErrors

    expect(voteFormError(errors)).toEqual({ type: 'vote', message: 'shown', code: 'partial', error, failed })
  })
})
