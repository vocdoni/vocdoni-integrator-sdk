import { renderHook, waitFor } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { makeProcess } from '../../../test-utils'
import type { QuestionsConfirmationProps } from './Confirmation'

// Election + a spy vote() come from the (mocked) providers; confirm() is forced true.
const state = vi.hoisted(() => ({
  election: null as ReturnType<typeof makeProcess> | null,
  vote: vi.fn(),
  confirmResult: true,
  confirmed: null as ReactElement<QuestionsConfirmationProps> | null,
}))
vi.mock('@vocdoni/react-providers', () => ({
  useElection: () => ({ election: state.election, vote: state.vote }),
}))
vi.mock('../../../confirm/useConfirm', () => ({
  useConfirm: () => ({
    confirm: (node: ReactElement<QuestionsConfirmationProps>) => {
      state.confirmed = node
      return Promise.resolve(state.confirmResult)
    },
  }),
}))

import { I18nextProvider } from 'react-i18next'
import { lockedQuestionNotice, QuestionsFormProvider, useQuestionsForm } from './Form'
import { ComponentsProvider } from '../../context/ComponentsProvider'
import { createTestI18n } from '../../../i18n/test-i18n'

// ComponentsProvider is needed because QuestionsFormProvider auto-mounts a
// ConfirmProvider, whose modal renders through the ConfirmShell slot.
// Real i18n resources, so an assertion on a rendered message reads the English string
// a voter would actually see rather than the bare key.
const testI18n = createTestI18n()

const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nextProvider i18n={testI18n}>
    <ComponentsProvider>
      <QuestionsFormProvider>{children}</QuestionsFormProvider>
    </ComponentsProvider>
  </I18nextProvider>
)

function setup(election: ReturnType<typeof makeProcess> | null, confirmResult = true) {
  state.election = election
  state.vote = vi.fn().mockResolvedValue('vote-id')
  state.confirmResult = confirmResult
  state.confirmed = null
  return renderHook(useQuestionsForm, { wrapper })
}

const twoQuestions = [
  { title: 'Q1', choices: [{ title: 'A', value: 0 }, { title: 'B', value: 1 }] },
  { title: 'Q2', choices: [{ title: 'A', value: 0 }, { title: 'B', value: 1 }] },
]

const threeChoices = [
  { title: 'Q1', choices: [{ title: 'A', value: 0 }, { title: 'B', value: 1 }, { title: 'C', value: 2 }] },
]

const fourChoices = [
  {
    title: 'Q1',
    choices: [
      { title: 'A', value: 0 },
      { title: 'B', value: 1 },
      { title: 'C', value: 2 },
      { title: 'D', value: 3 },
    ],
  },
]

// The payloads below go through @vocdoni/ballot's encodeQuestionBallot, so the expected
// vectors are the real on-chain encodings. vote() now receives number[][] — one encoded
// ballot array per question.
describe('QuestionsFormProvider vote payload', () => {
  it('single choice: one chosen value per question', async () => {
    const { result } = setup(makeProcess({ questions: twoQuestions }))
    await result.current.vote({ '0': '1', '1': '0' })
    expect(state.vote).toHaveBeenCalledWith([[1], [0]])
  })

  it('approval: dense 0/1 vector over all choices (not an index list)', async () => {
    const { result } = setup(
      makeProcess({ questions: threeChoices, voteType: { maxCount: 3, maxValue: 1 } }),
    )
    // Approve A and C → [1,0,1]. The old code wrongly emitted the index list [0,2].
    await result.current.vote({ '0': ['0', '2'] })
    expect(state.vote).toHaveBeenCalledWith([[1, 0, 1]])
  })

  it('multichoice (fully filled): the picked values, in pick order', async () => {
    const { result } = setup(
      makeProcess({ questions: threeChoices, voteType: { maxCount: 3, maxValue: 2, uniqueChoices: true } }),
    )
    await result.current.vote({ '0': ['2', '0', '1'] })
    expect(state.vote).toHaveBeenCalledWith([[2, 0, 1]])
  })

  it('multichoice with a blank choice: the blank value alone encodes as its own column', async () => {
    const { result } = setup(
      makeProcess({
        questions: [
          {
            title: 'Q1',
            type: 'multichoice',
            choices: [
              { title: 'A', value: 0 },
              { title: 'B', value: 1 },
              { title: 'C', value: 2 },
              { title: 'Blank', value: 3, blank: true },
            ],
            ballotProtocol: { maxCount: 4, maxValue: 1, costExponent: 1, maxTotalCost: 3 },
          },
        ],
      }),
    )
    await result.current.vote({ '0': ['3'] })
    expect(state.vote).toHaveBeenCalledWith([[0, 0, 0, 1]])
  })

  it('multichoice (abstain): unfilled slots padded with the abstain sentinel', async () => {
    const { result } = setup(
      makeProcess({ questions: fourChoices, voteType: { maxCount: 3, maxValue: 4 } }),
    )
    // One real pick for a 3-slot ballot → [1,4,4] (value 4 is the abstain sentinel).
    await result.current.vote({ '0': ['1'] })
    expect(state.vote).toHaveBeenCalledWith([[1, 4, 4]])
  })

  it('threads reserved memo.{index} fields through as per-question memos', async () => {
    const { result } = setup(makeProcess({ questions: twoQuestions }))
    // Only question 0 carries a memo; empty strings are dropped, not sent.
    await result.current.vote({ '0': '1', '1': '0', memo: { '0': 'Other: neither', '1': '' } })
    expect(state.vote).toHaveBeenCalledWith([[1], [0]], ['Other: neither', undefined])
  })

  it('AC4: with `only`, confirms and encodes just the named question and forwards `only`', async () => {
    const { result } = setup(makeProcess({ questions: twoQuestions }))
    // Q2 is a single choice left unanswered, which the encoder refuses; its memo is not sent.
    await result.current.vote({ '0': '1', '1': '', memo: { '1': 'Other: later' } }, { only: ['q-0'] })
    expect(state.confirmed?.props.skip).toEqual([1])
    expect(state.vote).toHaveBeenCalledWith([[1], []], undefined, { only: ['q-0'] })
    expect(result.current.fmethods.formState.errors['1']).toBeUndefined()
  })

  it('with `only`, sends the set that was confirmed even if the caller changes its array meanwhile', async () => {
    const { result } = setup(makeProcess({ questions: twoQuestions }))
    const only = ['q-0']
    const cast = result.current.vote({ '0': '1', '1': '' }, { only })
    only.push('q-1')
    await cast
    expect(state.vote).toHaveBeenCalledWith([[1], []], undefined, { only: ['q-0'] })
  })

  it('with `only`, shows the translated already-voted sentence when the provider throws it', async () => {
    const { result } = setup(makeProcess({ questions: twoQuestions }))
    const error = new Error('Every question named in `only` has already been voted') as Error & { questions: unknown }
    error.name = 'QuestionsAlreadyVotedError'
    error.questions = [{ questionId: 'q-0' }]
    state.vote.mockRejectedValue(error)
    await expect(result.current.vote({ '0': '1', '1': '' }, { only: ['q-0'] })).resolves.toBe(false)
    await waitFor(() =>
      expect(result.current.fmethods.formState.errors.root?.vote?.message).toBe(
        'You have already voted on this question.'
      )
    )
  })

  it('accepts a readonly `only`', async () => {
    const { result } = setup(makeProcess({ questions: twoQuestions }))
    // Hoisted: an inline `as const` also type-checks against `string[]`.
    const only = ['q-0'] as const
    await result.current.vote({ '0': '1', '1': '' }, { only })
    expect(state.vote).toHaveBeenCalledWith([[1], []], undefined, { only: ['q-0'] })
  })

  it.each([
    ['a non-array', null],
    ['an empty array', []],
    ['an unknown id', ['q-9']],
  ])('with %s `only`, throws before the confirmation and calls neither', async (_label, only) => {
    const { result } = setup(makeProcess({ questions: twoQuestions }))
    await expect(result.current.vote({ '0': '1', '1': '0' }, { only: only as unknown as string[] })).rejects.toThrow(
      "`only` must be a non-empty array of this process's question ids"
    )
    expect(state.confirmed).toBeNull()
    expect(state.vote).not.toHaveBeenCalled()
  })

  it('does not vote when the confirmation is declined', async () => {
    const { result } = setup(makeProcess({ questions: twoQuestions }), false)
    const out = await result.current.vote({ '0': '1', '1': '0' })
    expect(out).toBe(false)
    expect(state.vote).not.toHaveBeenCalled()
  })

  it('returns false when there is no election', async () => {
    const { result } = setup(null)
    await waitFor(() => expect(result.current).toBeDefined())
    expect(await result.current.vote({ '0': '0' })).toBe(false)
    expect(state.vote).not.toHaveBeenCalled()
  })

  describe('a question that publishes an option nobody can cast', () => {
    // integrator-sdk#28: values 1/2/3 under maxValue 2, so C3 addresses a column the
    // chain refuses. Confirmed live — the relay takes such a ballot, voteCount counts
    // it, and the tally drops it, so encode refuses rather than let it be cast.
    const oneIndexed = [
      {
        title: 'Q1',
        choices: [
          { title: 'C1', value: 1 },
          { title: 'C2', value: 2 },
          { title: 'C3', value: 3 },
        ],
        ballotProtocol: { maxCount: 1, maxValue: 2 },
      },
    ]

    it('shows the voter a message they can act on, not the encoder’s wire-level prose', async () => {
      const { result } = setup(makeProcess({ questions: oneIndexed }))
      expect(await result.current.vote({ '0': '3' })).toBe(false)
      expect(state.vote).not.toHaveBeenCalled()

      await waitFor(() => expect(result.current.fmethods.formState.errors['0']).toBeDefined())
      const message = result.current.fmethods.formState.errors['0']?.message
      // The defect belongs to whoever created the election and cannot be fixed after
      // publish, so the voter gets told what happened to their vote — not an
      // instruction to raise maxValue, which is not theirs to raise.
      expect(message).toBe(
        "This question can't accept votes: one of its options was set up in a way the ledger can't record. " +
          'Your vote has not been cast. Please contact the organizer.',
      )
      expect(message).not.toMatch(/maxValue|voteCount|scrutinizer/)
    })

    it('still lets the other voters cast, because their ballots are recorded correctly', async () => {
      const { result } = setup(makeProcess({ questions: oneIndexed }))
      await result.current.vote({ '0': '1' })
      expect(state.vote).toHaveBeenCalledWith([[1]])
    })
  })

  describe('a blank choice the encoder refuses', () => {
    // A pick-slot multichoice cannot hold a blank vote, but another client can still publish one.
    const pickSlotWithBlank = [
      {
        title: 'Q1',
        type: 'multichoice',
        choices: [
          { title: 'A', value: 0 },
          { title: 'B', value: 1 },
          { title: 'C', value: 2 },
          { title: 'Blank', value: 3, blank: true },
        ],
        ballotProtocol: { maxCount: 3, maxValue: 3, uniqueValues: true, costExponent: 1, maxTotalCost: 3 },
      },
    ]

    it('shows the voter the not-votable message and logs the encoder detail', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { result } = setup(makeProcess({ questions: pickSlotWithBlank }))
      expect(await result.current.vote({ '0': ['3'] })).toBe(false)
      expect(state.vote).not.toHaveBeenCalled()

      await waitFor(() => expect(result.current.fmethods.formState.errors['0']).toBeDefined())
      expect(result.current.fmethods.formState.errors['0']?.message).toBe(
        "This question can't accept votes: one of its options was set up in a way the ledger can't record. " +
          'Your vote has not been cast. Please contact the organizer.',
      )
      expect(error).toHaveBeenCalledWith(expect.stringContaining('blank choice'))
      error.mockRestore()
    })

    it('does not refuse a dense blank group as unvotable', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { result } = setup(
        makeProcess({
          questions: [
            {
              title: 'Q1',
              type: 'multichoice',
              choices: [
                { title: 'A', value: 0 },
                { title: 'B', value: 1 },
                { title: 'C', value: 2 },
                { title: 'Blank', value: 3, blank: true },
                { title: 'Blank', value: 4, blank: true },
              ],
              ballotProtocol: { maxCount: 5, maxValue: 1, costExponent: 1, maxTotalCost: 3 },
            },
          ],
        }),
      )
      await result.current.vote({ '0': ['3'] })
      expect(state.vote).toHaveBeenCalledWith([[0, 0, 0, 1, 1]])
      expect(error).not.toHaveBeenCalled()
      error.mockRestore()
    })

    it('shows the encoder detail, not the not-votable message, when a valid blank is ticked with another pick', async () => {
      // Dense layout: the blank choice is encodable, so the refusal is the voter's own pick mix.
      const dense = [
        {
          title: 'Q1',
          type: 'multichoice',
          choices: [
            { title: 'A', value: 0 },
            { title: 'B', value: 1 },
            { title: 'C', value: 2 },
            { title: 'Blank', value: 3, blank: true },
          ],
          ballotProtocol: { maxCount: 4, maxValue: 1, costExponent: 1, maxTotalCost: 3 },
        },
      ]
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { result } = setup(makeProcess({ questions: dense }))
      expect(await result.current.vote({ '0': ['0', '3'] })).toBe(false)
      expect(state.vote).not.toHaveBeenCalled()

      await waitFor(() => expect(result.current.fmethods.formState.errors['0']).toBeDefined())
      expect(result.current.fmethods.formState.errors['0']?.message).toMatch(/blank vote must be the blank choice alone/)
      expect(error).not.toHaveBeenCalled()
      error.mockRestore()
    })
  })
})

describe('lockedQuestionNotice', () => {
  it('announces a re-send of a stored vote unless the process has ended', () => {
    const pending = { 'q-0': true } as const
    const notice = (processStatus: string) =>
      lockedQuestionNotice('q-0', pending, undefined, { questionStatus: 'READY', processStatus })
    expect(notice('ONGOING')).toBe('vote.pending_resend')
    expect(notice('ENDED')).toBeUndefined()
  })

  it('does not announce a re-send of a stored vote whose question the check reads as over', () => {
    const notice = (check?: { votableNow?: boolean; reason?: string }) =>
      lockedQuestionNotice('q-0', { 'q-0': true }, undefined, { check })
    expect(notice({ votableNow: false, reason: 'closed' })).toBe('vote.disabled.question_not_open')
    expect(notice({ votableNow: false, reason: 'canceled' })).toBe('vote.disabled.question_not_open')
    // These are still re-sent, or say nothing about the question being over.
    expect(notice({ votableNow: false, reason: 'paused' })).toBe('vote.pending_resend')
    expect(notice({ votableNow: true })).toBe('vote.pending_resend')
    expect(notice()).toBe('vote.pending_resend')
    // Only a stored vote is announced by it.
    expect(lockedQuestionNotice('q-0', {}, undefined, { check: { votableNow: false, reason: 'closed' } })).toBeUndefined()
  })

  it('locks an open process question whose status is not open', () => {
    expect(lockedQuestionNotice('q-1', undefined, undefined, { questionStatus: 'PAUSED', processStatus: 'ONGOING' })).toBe(
      'vote.disabled.question_not_open',
    )
  })

  it('reads a raw wire READY as open', () => {
    const open = { questionStatus: 'READY', processStatus: 'ONGOING' }
    expect(lockedQuestionNotice('q-0', undefined, undefined, open)).toBeUndefined()
    expect(lockedQuestionNotice('q-0', undefined, undefined, { ...open, processStatus: 'PROCESS_UNKNOWN' })).toBeUndefined()
  })

  it('does not lock by status when the question carries no status', () => {
    expect(lockedQuestionNotice('q-0', undefined, undefined, { processStatus: 'ONGOING' })).toBeUndefined()
    expect(lockedQuestionNotice('q-0', undefined, undefined, { processStatus: 'PROCESS_UNKNOWN' })).toBeUndefined()
  })

  it('locks a question the voter is not eligible for', () => {
    expect(lockedQuestionNotice('q-1', undefined, { 'q-1': 'ineligible' })).toBe('vote.disabled.question_ineligible')
  })

  it('keeps a voted question voted over ineligible', () => {
    expect(lockedQuestionNotice('q-1', undefined, { 'q-1': 'confirmed' }, { voted: true })).toBe(
      'vote.disabled.question_voted',
    )
    expect(lockedQuestionNotice('q-1', undefined, { 'q-1': 'ineligible' }, { voted: true })).toBe(
      'vote.disabled.question_voted',
    )
  })

  it('keeps an ineligible question ineligible over not open', () => {
    const paused = { questionStatus: 'PAUSED', processStatus: 'ONGOING' }
    expect(lockedQuestionNotice('q-1', undefined, { 'q-1': 'ineligible' }, paused)).toBe('vote.disabled.question_ineligible')
  })
})
