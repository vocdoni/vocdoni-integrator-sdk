import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { makeProcess } from '../../../test-utils'
import type { QuestionsConfirmationProps } from './Confirmation'
import { Controller, type UseFormReturn } from 'react-hook-form'

// Election + a spy vote() come from the (mocked) providers; confirm() is forced true,
// or held open until `gate` resolves.
const state = vi.hoisted(() => ({
  election: null as ReturnType<typeof makeProcess> | null,
  vote: vi.fn(),
  confirmResult: true,
  confirmed: null as ReactElement<QuestionsConfirmationProps> | null,
  gate: null as Promise<void> | null,
  voteStatus: undefined as Record<string, string> | undefined,
  status: 'ONGOING' as string,
  voterQuestions: undefined as Array<{ questionId: string; hasVoted: boolean }> | undefined,
  pendingVotes: undefined as Record<string, true> | undefined,
  authToken: undefined as string | null | undefined,
}))
vi.mock('@vocdoni/react-providers', () => ({
  useElection: () => ({
    election: state.election,
    status: state.status,
    vote: state.vote,
    voteStatus: state.voteStatus,
    voterQuestions: state.voterQuestions,
    pendingVotes: state.pendingVotes,
    authToken: state.authToken,
  }),
}))
vi.mock('../../../confirm/useConfirm', () => ({
  useConfirm: () => ({
    confirm: async (node: ReactElement<QuestionsConfirmationProps>) => {
      state.confirmed = node
      if (state.gate) await state.gate
      return state.confirmResult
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
  state.gate = null
  state.voteStatus = undefined
  state.voterQuestions = undefined
  state.pendingVotes = undefined
  state.authToken = undefined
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

describe('a background read while the voter answers', () => {
  type Election = ReturnType<typeof makeProcess>

  type Question = Election['questions'][number]

  // Every variant is a fresh object: the previous election is never mutated.
  const mapQuestion = (election: Election, index: number, edit: (q: Question) => Question): Election => ({
    ...election,
    questions: election.questions.map((q, i) => (i === index ? edit(q) : q)),
  })

  // The voter's answers, a memo and a vote error, as they stand before a read lands.
  const answered = () => {
    const hook = setup(makeProcess({ questions: twoQuestions }))
    act(() => {
      hook.result.current.fmethods.setValue('0', '1')
      hook.result.current.fmethods.setValue('1', '0')
      hook.result.current.fmethods.setValue('memo.0', 'Other: neither')
      hook.result.current.fmethods.setError('root.vote', { type: 'vote', message: 'Could not cast the vote' })
    })
    return hook
  }

  const expectAnswersKept = (result: { current: ReturnType<typeof useQuestionsForm> }) => {
    const { fmethods } = result.current
    expect(fmethods.getValues('0')).toBe('1')
    expect(fmethods.getValues('1')).toBe('0')
    expect(fmethods.getValues('memo.0')).toBe('Other: neither')
    expect(fmethods.getFieldState('root.vote').error?.message).toBe('Could not cast the vote')
  }

  it('keeps answers, memos and the vote error when a question status changes', () => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = answered()
    state.election = mapQuestion(election, 0, (q) => ({ ...q, status: 'PAUSED' }))
    hook.rerender()
    expectAnswersKept(hook.result)
  })

  it('keeps them when the vote count changes on a question or on the results', () => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = answered()
    state.election = mapQuestion(election, 0, (q) => ({ ...q, results: { voteCount: 4 } }))
    hook.rerender()
    expectAnswersKept(hook.result)

    state.election = {
      ...election,
      questions: election.questions.map((q) => ({ ...q, results: { voteCount: 5, results: [['1', '0']] } })),
    }
    hook.rerender()
    expectAnswersKept(hook.result)
  })

  it('keeps them when encryption keys or the end date appear, and when the same content comes with other key order', () => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = answered()
    state.election = {
      ...election,
      endedAt: '2024-06-01T00:00:00Z',
      questions: election.questions.map((q) => ({ ...q, encryptionKeys: [{ index: 0, key: 'ab' }] })),
    }
    hook.rerender()
    expectAnswersKept(hook.result)

    state.election = {
      ...election,
      questions: election.questions.map((q) => ({
        ...q,
        choices: q.choices.map((c) => Object.fromEntries(Object.entries(c).reverse()) as typeof c),
      })),
    }
    hook.rerender()
    expectAnswersKept(hook.result)
  })

  it('keeps them when the election goes null and the same process comes back', () => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = answered()
    state.election = null
    hook.rerender()
    state.election = election
    hook.rerender()
    expectAnswersKept(hook.result)
  })

  it('resets when the process changes and the questions stay the same', () => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = answered()
    state.election = { ...election, id: 'proc-2' }
    hook.rerender()
    const { fmethods } = hook.result.current
    expect(fmethods.getValues('0')).toBe('')
    expect(fmethods.getValues('1')).toBe('')
    expect(fmethods.getValues('memo.0')).toBe('')
    expect(fmethods.getFieldState('root.vote').error).toBeUndefined()
  })

  // The first choice of a question, retitled; the rest of the list is kept.
  const editedTitle = (q: Question) => [{ ...q.choices[0], title: { default: 'A edited' } }, ...q.choices.slice(1)]

  const ballotEdits: Array<[string, (election: Election) => Election]> = [
    ['a choice title is edited', (e) => mapQuestion(e, 0, (q) => ({ ...q, choices: editedTitle(q) }))],
    [
      'a choice is added',
      (e) => mapQuestion(e, 0, (q) => ({ ...q, choices: [...q.choices, { title: { default: 'C' }, value: 2 }] })),
    ],
    ['a choice is removed', (e) => mapQuestion(e, 0, (q) => ({ ...q, choices: q.choices.slice(0, 1) }))],
    ['the choices are reordered', (e) => mapQuestion(e, 0, (q) => ({ ...q, choices: [...q.choices].reverse() }))],
    [
      'a question is added',
      (e) => ({ ...e, questions: [...e.questions, { ...e.questions[0], id: 'q-2', title: { default: 'Q3' } }] }),
    ],
    ['a question is removed', (e) => ({ ...e, questions: e.questions.slice(1) })],
    ['the questions are reordered', (e) => ({ ...e, questions: [...e.questions].reverse() })],
    ['a question title is edited', (e) => mapQuestion(e, 0, (q) => ({ ...q, title: { default: 'Q1 edited' } }))],
    [
      'the ballot protocol changes',
      (e) => mapQuestion(e, 0, (q) => ({ ...q, ballotProtocol: { ...q.ballotProtocol, maxCount: 2 } })),
    ],
  ]

  it.each(ballotEdits)('resets when %s', (_label, edit) => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = answered()
    state.election = edit(election)
    hook.rerender()
    const { fmethods } = hook.result.current
    expect(fmethods.getValues('0') ?? '').toBe('')
    expect(fmethods.getValues('1') ?? '').toBe('')
    expect(fmethods.getValues('memo.0') ?? '').toBe('')
  })

  it('a mounted memo input keeps its text on a status change and is emptied on a process change', () => {
    const election = makeProcess({ questions: twoQuestions })
    state.election = election
    let form: ReturnType<typeof useQuestionsForm> | undefined
    const Harness = () => {
      form = useQuestionsForm()
      return <input aria-label='memo' {...form.fmethods.register('memo.0')} />
    }
    const { getByLabelText, rerender } = render(<Harness />, { wrapper })
    const input = getByLabelText('memo') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Other: neither' } })

    state.election = mapQuestion(election, 0, (q) => ({ ...q, status: 'PAUSED' }))
    rerender(<Harness />)
    expect(input.value).toBe('Other: neither')
    expect(form!.fmethods.getValues('memo.0')).toBe('Other: neither')

    state.election = { ...election, id: 'proc-2' }
    rerender(<Harness />)
    expect(input.value).toBe('')
    expect(form!.fmethods.getValues('memo.0')).toBe('')
  })

  it('does not cast when the ballot changes while the confirmation is open', async () => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = setup(election)
    let release = () => {}
    state.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const cast = hook.result.current.vote({ '0': '1', '1': '0' })
    state.election = mapQuestion(election, 0, (q) => ({ ...q, choices: editedTitle(q) }))
    hook.rerender()
    release()

    await expect(cast).resolves.toBe(false)
    expect(state.vote).not.toHaveBeenCalled()
    expect(hook.result.current.fmethods.getFieldState('root.vote').error).toMatchObject({
      code: 'ballot_changed',
      message: 'The ballot changed while you were confirming. Your vote was not cast: answer again and submit.',
    })
  })

  it('does not show the ballot change when the process changed while confirming', async () => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = setup(election)
    let release = () => {}
    state.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const cast = hook.result.current.vote({ '0': '1', '1': '0' })
    state.election = { ...election, id: 'proc-2' }
    hook.rerender()
    release()

    await expect(cast).resolves.toBe(false)
    expect(state.vote).not.toHaveBeenCalled()
    expect(hook.result.current.fmethods.getFieldState('root.vote').error).toBeUndefined()
  })

  it('still casts when only the status changes while the confirmation is open', async () => {
    const election = makeProcess({ questions: twoQuestions })
    const hook = setup(election)
    let release = () => {}
    state.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const cast = hook.result.current.vote({ '0': '1', '1': '0' })
    state.election = mapQuestion(election, 0, (q) => ({ ...q, status: 'PAUSED' }))
    hook.rerender()
    release()

    await expect(cast).resolves.toBe('vote-id')
    expect(state.vote).toHaveBeenCalledWith([[1], [0]])
  })

  // A cast still pending when the form moves on: its rejection must not write into the form that replaced it.
  describe('a cast that rejects after the form has moved on', () => {
    const pendingCast = (hook: ReturnType<typeof setup>) => {
      // Set when baseVote runs, which is after the confirmation, so read it later.
      const pending: { reject?: (error: Error) => void } = {}
      state.vote.mockImplementation(() => new Promise((_resolve, rej) => (pending.reject = rej)))
      const cast = hook.result.current.vote({ '0': '1', '1': '0' })
      return { cast, reject: (error: Error) => pending.reject?.(error) }
    }

    it('does not show the error when the process changed meanwhile', async () => {
      const election = makeProcess({ questions: twoQuestions })
      const hook = setup(election)
      const { cast, reject } = pendingCast(hook)
      await waitFor(() => expect(state.vote).toHaveBeenCalled())

      state.election = { ...election, id: 'proc-2' }
      hook.rerender()
      reject(new Error('relay refused'))

      await expect(cast).resolves.toBe(false)
      expect(hook.result.current.fmethods.getFieldState('root.vote').error).toBeUndefined()
    })

    it('shows the error when only the ballot was edited meanwhile', async () => {
      const election = makeProcess({ questions: twoQuestions })
      const hook = setup(election)
      const { cast, reject } = pendingCast(hook)
      await waitFor(() => expect(state.vote).toHaveBeenCalled())

      state.election = mapQuestion(election, 0, (q) => ({
        ...q,
        choices: [{ ...q.choices[0], title: { default: 'A edited' } }, ...q.choices.slice(1)],
      }))
      hook.rerender()
      reject(new Error('relay refused'))

      await expect(cast).resolves.toBe(false)
      expect(hook.result.current.fmethods.getFieldState('root.vote').error).toBeDefined()
    })
  })

  // Submits through handleSubmit, the way the form does.
  const submitAll = (result: { current: ReturnType<typeof useQuestionsForm> }) =>
    act(async () => {
      await result.current.fmethods.handleSubmit((values) => result.current.vote(values))()
    })

  // A form mounted with the given fields, read through the provider like a page reads it.
  let form!: ReturnType<typeof useQuestionsForm>
  const Mounted = ({ fields }: { fields: (fmethods: UseFormReturn<any>) => ReactNode }) => {
    form = useQuestionsForm()
    return <>{fields(form.fmethods)}</>
  }

  describe('memo defaults on the first ballot', () => {
    const mounts = {
      controllerDefault: (fmethods: UseFormReturn<any>) => (
        <Controller
          control={fmethods.control}
          name='memo.0'
          defaultValue='DEF'
          render={({ field }) => <input aria-label='memo' {...field} />}
        />
      ),
      registerDomDefault: (fmethods: UseFormReturn<any>) => (
        <input aria-label='memo' defaultValue='DEF' {...fmethods.register('memo.0')} />
      ),
      registerValueOption: (fmethods: UseFormReturn<any>) => (
        <input aria-label='memo' {...fmethods.register('memo.0', { value: 'DEF' })} />
      ),
    }

    it.each([
      ['a Controller defaultValue, election loaded at mount', 'controllerDefault', 'loaded'],
      ['a Controller defaultValue, mounted before the election loads', 'controllerDefault', 'before'],
      ['a register with a DOM defaultValue, mounted before the election loads', 'registerDomDefault', 'before'],
      ['a register with a value option, mounted before the election loads', 'registerValueOption', 'before'],
      ['a register with a DOM defaultValue, election loaded at mount', 'registerDomDefault', 'loaded'],
    ] as const)('casts the memo default of %s', async (_label, mount, when) => {
      state.vote = vi.fn().mockResolvedValue('vote-id')
      state.confirmResult = true
      const election = makeProcess({ questions: twoQuestions })
      state.election = when === 'loaded' ? election : null
      const { rerender } = render(<Mounted fields={mounts[mount]} />, { wrapper })
      if (when === 'before') {
        state.election = election
        rerender(<Mounted fields={mounts[mount]} />)
      }
      act(() => {
        form.fmethods.setValue('0', '1')
        form.fmethods.setValue('1', '0')
      })
      await submitAll({ current: form })
      expect(state.vote).toHaveBeenCalledWith([[1], [0]], ['DEF', undefined])
    })
  })

  describe('an error set by hand does not lock the form', () => {
    it.each([
      [
        'unsupported',
        (e: Election) =>
          mapQuestion(e, 0, (q) => ({ ...q, type: 'custom', ballotProtocol: undefined as unknown as Question['ballotProtocol'] })),
      ],
      ['encode', (e: Election) => e],
    ] as const)('casts the other question once a read locks the one with an unmounted %s error', async (type, ballot) => {
      const election = makeProcess({ questions: twoQuestions })
      const current = ballot(election)
      const hook = setup(current)
      act(() => hook.result.current.fmethods.setValue('1', '1'))
      await submitAll(hook.result)
      expect(state.vote).not.toHaveBeenCalled()
      expect(hook.result.current.fmethods.getFieldState('0').error?.type).toBe(type)

      state.election = mapQuestion(current, 0, (q) => ({ ...q, status: 'ENDED' }))
      hook.rerender()
      await submitAll(hook.result)
      expect(state.vote).toHaveBeenCalledWith([[], [1]])
    })

    it('keeps an encode error on a registered field through a status read', async () => {
      const election = makeProcess({ questions: twoQuestions })
      state.vote = vi.fn().mockResolvedValue('vote-id')
      state.election = election
      const fields = (fmethods: UseFormReturn<any>) => <input aria-label='q0' {...fmethods.register('0')} />
      const { rerender } = render(<Mounted fields={fields} />, { wrapper })
      act(() => form.fmethods.setValue('1', '1'))
      await submitAll({ current: form })
      expect(form.fmethods.getFieldState('0').error?.type).toBe('encode')

      state.election = mapQuestion(election, 1, (q) => ({ ...q, status: 'PAUSED' }))
      rerender(<Mounted fields={fields} />)
      expect(form.fmethods.getFieldState('0').error?.type).toBe('encode')
    })
  })

  describe('a failed cast the provider completes on its own', () => {
    const partial = (failed: string[], succeeded: string[] = []) => {
      const error = new Error('Only part of the vote was cast')
      Object.assign(error, {
        name: 'PartialVoteError',
        succeeded: succeeded.map((questionId) => ({ questionId })),
        failed: failed.map((questionId) => ({ questionId, error: new Error('relay refused') })),
      })
      return error
    }

    const alreadyVoted = () => {
      const error = new Error('Every question named in `only` has already been voted')
      Object.assign(error, { name: 'QuestionsAlreadyVotedError', questions: [{ questionId: 'q-0' }, { questionId: 'q-1' }] })
      return error
    }

    const castAnswers = (hook: ReturnType<typeof setup>) => {
      act(() => {
        hook.result.current.fmethods.setValue('0', '1')
        hook.result.current.fmethods.setValue('1', '0')
      })
      return submitAll(hook.result)
    }

    it('clears the error once the question it failed on is confirmed', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      state.vote.mockRejectedValue(partial(['q-1'], ['q-0']))
      await castAnswers(hook)
      expect(hook.result.current.fmethods.getFieldState('root.vote').error).toBeDefined()

      state.voteStatus = { 'q-1': 'confirmed' }
      hook.rerender()
      expect(hook.result.current.fmethods.getFieldState('root.vote').error).toBeUndefined()
    })

    it('keeps the error while one of the two questions it failed on is still unconfirmed', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      state.vote.mockRejectedValue(partial(['q-0', 'q-1']))
      await castAnswers(hook)

      state.voteStatus = { 'q-0': 'confirmed' }
      hook.rerender()
      expect(hook.result.current.fmethods.getFieldState('root.vote').error).toBeDefined()
    })

    it('keeps an already-voted error even when the provider confirmed every question', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      state.vote.mockRejectedValue(alreadyVoted())
      await castAnswers(hook)

      state.voteStatus = { 'q-0': 'confirmed', 'q-1': 'confirmed' }
      hook.rerender()
      expect(hook.result.current.fmethods.getFieldState('root.vote').error).toMatchObject({ code: 'already_voted' })
    })

    // Sets the provider's state, then rerenders so the next vote() sees it.
    const withState = (hook: ReturnType<typeof setup>, next: Partial<Pick<typeof state, 'status' | 'voteStatus' | 'voterQuestions' | 'pendingVotes'>>) => {
      Object.assign(state, next)
      hook.rerender()
    }
    const castVote = (hook: ReturnType<typeof setup>, values: Record<string, string>, options?: { only: string[] }) =>
      act(() => hook.result.current.vote(values, options))
    const errorOf = (hook: ReturnType<typeof setup>) => hook.result.current.fmethods.getFieldState('root.vote').error

    it('clears the error once a later read records the question the outcome was unknown for', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      state.vote.mockRejectedValue(new Error('could not confirm the vote on chain yet'))
      await castVote(hook, { '0': '1' }, { only: ['q-0'] })
      expect(errorOf(hook)).toMatchObject({ code: 'outcome_unknown' })

      withState(hook, { voteStatus: { 'q-0': 'failed' }, voterQuestions: [{ questionId: 'q-0', hasVoted: true }] })
      expect(errorOf(hook)).toBeUndefined()
    })

    it('clears the error once the open question is confirmed, when the other one is ENDED', async () => {
      const election = mapQuestion(makeProcess({ questions: twoQuestions }), 1, (q) => ({ ...q, status: 'ENDED' }))
      const hook = setup(election)
      state.vote.mockRejectedValue(new Error('relay refused'))
      await castVote(hook, { '0': '1', '1': '0' })
      expect(errorOf(hook)).toBeDefined()

      withState(hook, { voteStatus: { 'q-0': 'confirmed' } })
      expect(errorOf(hook)).toBeUndefined()
    })

    it('clears the error once the open question is confirmed, when the other one is ineligible', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      withState(hook, { voteStatus: { 'q-1': 'ineligible' } })
      state.vote.mockRejectedValue(new Error('relay refused'))
      await castVote(hook, { '0': '1', '1': '0' })
      expect(errorOf(hook)).toBeDefined()

      withState(hook, { voteStatus: { 'q-0': 'confirmed', 'q-1': 'ineligible' } })
      expect(errorOf(hook)).toBeUndefined()
    })

    it('clears the error once the provider confirms the pending re-sends it failed on', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      withState(hook, { pendingVotes: { 'q-0': true, 'q-1': true } })
      state.vote.mockRejectedValue(new Error('relay refused'))
      await castVote(hook, { '0': '1', '1': '0' })
      expect(errorOf(hook)).toBeDefined()

      withState(hook, { voteStatus: { 'q-0': 'confirmed', 'q-1': 'confirmed' } })
      expect(errorOf(hook)).toBeUndefined()
    })

    it('keeps the error while one of the two open questions it sent is not recorded', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      state.vote.mockRejectedValue(new Error('relay refused'))
      await castVote(hook, { '0': '1', '1': '0' })

      withState(hook, { voteStatus: { 'q-0': 'confirmed' } })
      expect(errorOf(hook)).toBeDefined()
    })

    it('keeps an already-voted error even when every question is recorded', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      state.vote.mockRejectedValue(alreadyVoted())
      await castVote(hook, { '0': '1', '1': '0' })

      withState(hook, { voterQuestions: [{ questionId: 'q-0', hasVoted: true }, { questionId: 'q-1', hasVoted: true }] })
      expect(errorOf(hook)).toMatchObject({ code: 'already_voted' })
    })

    const noOpenQuestion = (questions: Array<{ questionId: string; status: string; reason?: string }>) => {
      const error = new Error('No question is open')
      Object.assign(error, { name: 'NoOpenQuestionError', questions })
      return error
    }

    it('clears no_open_question once a question seen not open is open again', async () => {
      const election = makeProcess({ questions: twoQuestions })
      const hook = setup(election)
      state.vote.mockRejectedValue(noOpenQuestion([{ questionId: 'q-0', status: 'PAUSED', reason: 'paused' }]))
      await castVote(hook, { '0': '1', '1': '0' })
      expect(errorOf(hook)).toMatchObject({ code: 'no_open_question' })

      state.election = mapQuestion(election, 0, (q) => ({ ...q, status: 'PAUSED' }))
      hook.rerender()
      expect(errorOf(hook)).toBeDefined()

      state.election = election
      hook.rerender()
      expect(errorOf(hook)).toBeUndefined()
    })

    it('keeps not_votable while the question it failed on stays ONGOING, which the backend may still refuse', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      state.vote.mockRejectedValue(noOpenQuestion([{ questionId: 'q-0', status: 'ONGOING' }]))
      await castVote(hook, { '0': '1', '1': '0' })
      expect(errorOf(hook)).toMatchObject({ code: 'not_votable' })

      hook.rerender()
      expect(errorOf(hook)).toBeDefined()
    })

    it('clears an unconfirmed error of a vote with `only` once the voter’s question reports hasVoted', async () => {
      const hook = setup(makeProcess({ questions: twoQuestions }))
      const unconfirmed = new Error('the vote is not confirmed yet')
      Object.assign(unconfirmed, { name: 'UnconfirmedVoteError' })
      state.vote.mockRejectedValue(unconfirmed)
      await castVote(hook, { '0': '1' }, { only: ['q-0'] })
      expect(errorOf(hook)).toMatchObject({ code: 'unconfirmed' })

      withState(hook, { voterQuestions: [{ questionId: 'q-0', hasVoted: true }] })
      expect(errorOf(hook)).toBeUndefined()
    })

    describe('a plain rejection of both questions, then a read that closes the other one', () => {
      const rejectedBoth = async () => {
        const election = makeProcess({ questions: twoQuestions })
        const hook = setup(election)
        state.vote.mockRejectedValue(new Error('relay refused'))
        await castVote(hook, { '0': '1', '1': '0' })
        expect(errorOf(hook)).toBeDefined()
        return { hook, election }
      }

      it('clears the error when q-1 is ENDED and q-0 is recorded', async () => {
        const { hook, election } = await rejectedBoth()
        state.election = mapQuestion(election, 1, (q) => ({ ...q, status: 'ENDED' }))
        withState(hook, { voteStatus: { 'q-0': 'confirmed' } })
        expect(errorOf(hook)).toBeUndefined()
      })

      it('clears it too when the whole process ended with q-1', async () => {
        const { hook, election } = await rejectedBoth()
        state.election = mapQuestion(election, 1, (q) => ({ ...q, status: 'ENDED' }))
        withState(hook, { status: 'ENDED', voteStatus: { 'q-0': 'confirmed' } })
        expect(errorOf(hook)).toBeUndefined()
      })

      it('keeps the error when q-1 is PAUSED and q-0 is recorded, since a pause is not final', async () => {
        const { hook, election } = await rejectedBoth()
        state.election = mapQuestion(election, 1, (q) => ({ ...q, status: 'PAUSED' }))
        withState(hook, { voteStatus: { 'q-0': 'confirmed' } })
        expect(errorOf(hook)).toBeDefined()
      })

      it('keeps the error when q-1 is ENDED and q-0 is not recorded', async () => {
        const { hook, election } = await rejectedBoth()
        state.election = mapQuestion(election, 1, (q) => ({ ...q, status: 'ENDED' }))
        hook.rerender()
        expect(errorOf(hook)).toBeDefined()
      })
    })

    it('keeps a partial error whose only failed question is ENDED, even once the other one is recorded', async () => {
      const election = mapQuestion(makeProcess({ questions: twoQuestions }), 1, (q) => ({ ...q, status: 'ENDED' }))
      const hook = setup(election)
      state.vote.mockRejectedValue(partial(['q-1'], ['q-0']))
      await castVote(hook, { '0': '1', '1': '0' })
      expect(errorOf(hook)).toMatchObject({ code: 'partial' })

      withState(hook, { voteStatus: { 'q-0': 'confirmed' } })
      expect(errorOf(hook)).toBeDefined()
    })
  })
})

// The session is the provider's `authToken`: a token that goes away, or is replaced, is a voter who left.
describe('a voter session that ends while the form holds answers', () => {
  const election = () => makeProcess({ questions: twoQuestions })

  // A signed-in voter's answers, a memo and a vote error.
  const answeredAs = (token: string | null) => {
    const hook = setup(election())
    state.authToken = token
    hook.rerender()
    act(() => {
      hook.result.current.fmethods.setValue('0', '1')
      hook.result.current.fmethods.setValue('1', '0')
      hook.result.current.fmethods.setValue('memo.0', 'Other: neither')
      hook.result.current.fmethods.setError('root.vote', { type: 'vote', message: 'Could not cast the vote' })
    })
    return hook
  }

  const session = (hook: ReturnType<typeof setup>, token: string | null) => {
    state.authToken = token
    hook.rerender()
  }

  const expectEmpty = (hook: ReturnType<typeof setup>) => {
    const { fmethods } = hook.result.current
    expect(fmethods.getValues('0')).toBe('')
    expect(fmethods.getValues('1')).toBe('')
    expect(fmethods.getValues('memo.0')).toBe('')
    expect(fmethods.getFieldState('root.vote').error).toBeUndefined()
  }

  const expectKept = (hook: ReturnType<typeof setup>) => {
    const { fmethods } = hook.result.current
    expect(fmethods.getValues('0')).toBe('1')
    expect(fmethods.getValues('memo.0')).toBe('Other: neither')
    expect(fmethods.getFieldState('root.vote').error?.message).toBe('Could not cast the vote')
  }

  it('empties the form when the token goes away', () => {
    const hook = answeredAs('token-a')
    session(hook, null)
    expectEmpty(hook)
  })

  it('empties the form when another token replaces it in the same render', () => {
    const hook = answeredAs('token-a')
    session(hook, 'token-b')
    expectEmpty(hook)
  })

  it('keeps the answers of a visitor with no session when the first token arrives', () => {
    const hook = answeredAs(null)
    session(hook, 'token-a')
    expectKept(hook)
  })

  it('keeps the answers while the same token stays, through a status read and a recorded vote', () => {
    const hook = answeredAs('token-a')
    state.election = { ...state.election!, questions: state.election!.questions.map((q) => ({ ...q, status: 'PAUSED' })) }
    state.voteStatus = { 'q-1': 'confirmed' }
    state.voterQuestions = [{ questionId: 'q-1', hasVoted: true }]
    hook.rerender()
    expectKept(hook)
  })

  it('empties the form when the voter leaves while the election is null and the same process comes back', () => {
    const hook = answeredAs('token-a')
    const loaded = state.election
    state.election = null
    session(hook, null)
    state.election = loaded
    hook.rerender()
    expectEmpty(hook)
  })

  it('empties a mounted memo input', () => {
    state.election = election()
    state.authToken = 'token-a'
    let form: ReturnType<typeof useQuestionsForm> | undefined
    const Harness = () => {
      form = useQuestionsForm()
      return <input aria-label='memo' {...form.fmethods.register('memo.0')} />
    }
    const { getByLabelText, rerender } = render(<Harness />, { wrapper })
    const input = getByLabelText('memo') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Other: neither' } })

    state.authToken = null
    rerender(<Harness />)
    expect(input.value).toBe('')
    expect(form!.fmethods.getValues('memo.0')).toBe('')
    state.authToken = undefined
  })

  it('does not cast a confirmation accepted after the voter left, and shows no error', async () => {
    const hook = answeredAs('token-a')
    let release = () => {}
    state.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const cast = hook.result.current.vote({ '0': '1', '1': '0' })
    session(hook, 'token-b')
    release()

    await expect(cast).resolves.toBe(false)
    expect(state.vote).not.toHaveBeenCalled()
    expect(hook.result.current.fmethods.getFieldState('root.vote').error).toBeUndefined()
  })

  it('does not show the next voter the failure of a cast sent before the voter left', async () => {
    const hook = answeredAs('token-a')
    const pending: { reject?: (error: Error) => void } = {}
    state.vote.mockImplementation(() => new Promise((_resolve, rej) => (pending.reject = rej)))
    const cast = hook.result.current.vote({ '0': '1', '1': '0' })
    await waitFor(() => expect(state.vote).toHaveBeenCalled())

    session(hook, null)
    pending.reject?.(new Error('relay refused'))

    await expect(cast).resolves.toBe(false)
    expect(hook.result.current.fmethods.getFieldState('root.vote').error).toBeUndefined()
  })
})
