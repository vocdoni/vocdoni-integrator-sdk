import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { VocdoniApiError } from '@vocdoni/api-client'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeProcess, renderWithComponents } from '../../../test-utils'

const state = vi.hoisted(() => ({
  election: null as ReturnType<typeof makeProcess> | null,
  vote: vi.fn(),
  confirmResult: true,
  confirmed: null as ReactElement | null,
  pendingVotes: {} as Record<string, true>,
  voteStatus: {} as Record<string, string>,
  voterQuestions: [] as Array<{ questionId: string; hasVoted: boolean }>,
  droppedQuestions: [] as Array<{ questionId: string; reason?: string }>,
  status: 'ONGOING',
}))
vi.mock('@vocdoni/react-providers', () => ({
  useElection: () => ({
    election: state.election,
    vote: state.vote,
    status: state.status,
    hasVoted: false,
    isAbleToVote: true,
    voteIds: {},
    pendingVotes: state.pendingVotes,
    voteStatus: state.voteStatus,
    voterQuestions: state.voterQuestions,
    droppedQuestions: state.droppedQuestions,
  }),
}))
vi.mock('../../../confirm/useConfirm', () => ({
  useConfirm: () => ({
    confirm: (node: ReactElement) => {
      state.confirmed = node
      return Promise.resolve(state.confirmResult)
    },
  }),
}))

import { ElectionQuestions } from './Questions'
import { useQuestionsForm, type QuestionsFormContextState } from './Form'
import { voteFormError } from './vote-error'

const oneQuestion = [{ title: 'Q1', choices: [{ title: 'A', value: 0 }, { title: 'B', value: 1 }] }]
const twoQuestions = [
  { title: 'Q1', choices: [{ title: 'A', value: 0 }, { title: 'B', value: 1 }] },
  { title: 'Q2', choices: [{ title: 'C', value: 0 }, { title: 'D', value: 1 }] },
]

/** A PartialVoteError as `useElection().vote()` throws it, matched by name. */
const partialVoteError = (
  succeeded: Array<{ questionId: string }>,
  failed: Array<{ questionId: string; error: unknown }>,
) => {
  const error = new Error('Vote partially failed') as Error & Record<string, unknown>
  error.name = 'PartialVoteError'
  error.succeeded = succeeded
  error.failed = failed
  return error
}

// A failing test must not leak its process or voter state into the next one.
beforeEach(() => {
  state.election = null
  state.vote = vi.fn()
  state.confirmResult = true
  state.confirmed = null
  state.pendingVotes = {}
  state.voteStatus = {}
  state.voterQuestions = []
  state.droppedQuestions = []
  state.status = 'ONGOING'
})

function render(questions = oneQuestion) {
  state.election = makeProcess({ questions })
  state.confirmResult = true
  state.pendingVotes = {}
  state.voteStatus = {}
  state.voterQuestions = []
  return renderWithComponents(<ElectionQuestions />)
}

/** Answers every question, then submits. */
function submit(container: HTMLElement, answers = ['A']) {
  for (const answer of answers) fireEvent.click(screen.getByLabelText(answer))
  fireEvent.submit(container.querySelector('form')!)
}

// The chain's own words for a vote cast before the process opens — the failure
// behind integrator-sdk#53. The backend relays each envelope's error verbatim,
// so this is the string that reaches the SDK.
const NOT_STARTED =
  'process 0abc starts at time 2026-09-29 09:00:00 +0000 UTC, current time is 2026-09-15 12:00:00 +0000 UTC'

describe('a failed vote is reported to the voter', () => {
  it('renders the reason the chain refused the vote', async () => {
    // Before the fix this rejection escaped handleSubmit with nobody awaiting
    // it: the page stayed on the form, showed nothing, and the voter believed
    // the vote was cast.
    state.vote = vi.fn().mockRejectedValue(new Error(NOT_STARTED))
    const { container } = render()
    submit(container)

    await waitFor(() => expect(state.vote).toHaveBeenCalled())
    const message = await screen.findByText(/could not be cast/)
    expect(message).toHaveTextContent('Your vote could not be cast')
    // The chain's reason survives: it is the only account of why it failed.
    expect(message).toHaveTextContent(NOT_STARTED)
  })

  it("says the ballot broke its question's rules instead of showing the relay detail", async () => {
    // The relay's 40187 names the rule in its detail; the voter gets the fix to make, not the detail.
    state.vote = vi
      .fn()
      .mockRejectedValue(new VocdoniApiError(400, null, 'ballot does not follow the question\'s rules', 40187))
    const { container } = render()
    submit(container)

    expect(await screen.findByText(/doesn't follow the question's rules/)).toBeInTheDocument()
    expect(screen.queryByText(/could not be cast/)).toBeNull()
  })

  it('marks the message as a form-level error, not a field one', async () => {
    state.vote = vi.fn().mockRejectedValue(new Error(NOT_STARTED))
    const { container } = render()
    submit(container)

    const message = await screen.findByText(/could not be cast/)
    expect(message).toHaveAttribute('data-variant', 'form')
  })

  it('falls back to a plain message when the failure carries no reason', async () => {
    state.vote = vi.fn().mockRejectedValue(new Error('   '))
    const { container } = render()
    submit(container)

    expect(await screen.findByText('Your vote could not be cast. Please try again.')).toBeInTheDocument()
  })

  it('reports a non-Error rejection rather than swallowing it', async () => {
    state.vote = vi.fn().mockRejectedValue('relay unreachable')
    const { container } = render()
    submit(container)

    expect(await screen.findByText(/relay unreachable/)).toBeInTheDocument()
  })

  it('says how much of a partial vote was recorded, and why the rest was not', async () => {
    state.vote = vi.fn().mockRejectedValue(
      partialVoteError([{ questionId: 'q-0' }], [{ questionId: 'q-1', error: new Error(NOT_STARTED) }]),
    )
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])

    const message = await screen.findByText(/Only part of your vote was cast/)
    expect(message).toHaveTextContent('1 of 2 questions were recorded')
    expect(message).toHaveTextContent(NOT_STARTED)
    // A partial cast is resumable — the voter must know to submit again.
    expect(message).toHaveTextContent('Submit again')
  })

  it('states a shared reason once instead of repeating it per question', async () => {
    state.vote = vi.fn().mockRejectedValue(
      partialVoteError(
        [],
        [
          { questionId: 'q-0', error: new Error(NOT_STARTED) },
          { questionId: 'q-1', error: new Error(NOT_STARTED) },
        ],
      ),
    )
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])

    const message = await screen.findByText(/Only part of your vote was cast/)
    expect(message).toHaveTextContent('0 of 2 questions were recorded')
    expect(message.textContent?.match(/starts at time/g)).toHaveLength(1)
  })

  it('keeps distinct per-question reasons', async () => {
    state.vote = vi.fn().mockRejectedValue(
      partialVoteError(
        [],
        [
          { questionId: 'q-0', error: new Error('the census proof is no longer valid') },
          { questionId: 'q-1', error: new Error(NOT_STARTED) },
        ],
      ),
    )
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])

    const message = await screen.findByText(/Only part of your vote was cast/)
    expect(message).toHaveTextContent('the census proof is no longer valid')
    expect(message).toHaveTextContent(NOT_STARTED)
  })

  it('clears the message when a retry succeeds', async () => {
    state.vote = vi.fn().mockRejectedValueOnce(new Error(NOT_STARTED)).mockResolvedValueOnce('vote-id')
    const { container } = render()
    submit(container)
    await screen.findByText(/could not be cast/)

    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(state.vote).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText(/could not be cast/)).toBeNull())
  })

  it('shows nothing when the voter cancels the confirmation', async () => {
    state.vote = vi.fn()
    const { container } = render()
    state.confirmResult = false
    submit(container)

    await waitFor(() => expect(screen.queryByText(/could not be cast/)).toBeNull())
    expect(state.vote).not.toHaveBeenCalled()
  })
})

describe('a question-by-question vote (#111)', () => {
  it('locks a paused question and votes only the open one', async () => {
    state.vote = vi.fn().mockResolvedValue('vote-id')
    state.election = makeProcess({ questions: [twoQuestions[0], { ...twoQuestions[1], status: 'PAUSED' }] })
    state.confirmResult = true
    state.pendingVotes = {}
    state.voteStatus = {}
    const { container } = renderWithComponents(<ElectionQuestions />)

    expect(screen.getByText('This question is not open for voting right now.')).toBeInTheDocument()
    expect(screen.queryByLabelText('C')).toBeNull()
    // Only the open question needs an answer: the paused one does not block the submit.
    submit(container, ['A'])
    await waitFor(() => expect(state.vote).toHaveBeenCalledWith([[0], []]))
  })

  it('says a pending question that is not open waits, not that it is being re-sent', () => {
    state.election = makeProcess({ questions: [twoQuestions[0], { ...twoQuestions[1], status: 'PAUSED' }] })
    state.pendingVotes = { 'q-1': true }
    state.voteStatus = {}
    state.voterQuestions = []
    renderWithComponents(<ElectionQuestions />)

    expect(screen.getByText('This question is not open for voting right now.')).toBeInTheDocument()
    expect(screen.queryByText('Your vote for this question is being sent again.')).toBeNull()
  })

  it('locks a question already voted once the next one opens', () => {
    state.election = makeProcess({ questions: twoQuestions })
    state.pendingVotes = {}
    state.voteStatus = { [state.election.questions[0].id]: 'confirmed' }
    renderWithComponents(<ElectionQuestions />)
    expect(screen.getByText('You have already voted this question.')).toBeInTheDocument()
    expect(screen.queryByLabelText('A')).toBeNull()
    expect(screen.getByLabelText('C')).toBeInTheDocument()
  })

  it('locks a question voted in an earlier session (voter state, not voteStatus)', async () => {
    state.vote = vi.fn().mockResolvedValue('vote-id')
    state.election = makeProcess({ questions: twoQuestions })
    state.confirmResult = true
    state.pendingVotes = {}
    state.voteStatus = {}
    state.voterQuestions = [{ questionId: state.election.questions[0].id, hasVoted: true }]
    const { container } = renderWithComponents(<ElectionQuestions />)
    expect(screen.getByText('You have already voted this question.')).toBeInTheDocument()
    expect(screen.queryByLabelText('A')).toBeNull()
    submit(container, ['C'])
    await waitFor(() => expect(state.vote).toHaveBeenCalledWith([[], [0]]))
  })

  it('locks the next question between two questions (q-0 closed, q-1 not open: PROCESS_UNKNOWN)', () => {
    state.election = makeProcess({
      questions: [
        { ...twoQuestions[0], status: 'ENDED' },
        { ...twoQuestions[1], status: 'PAUSED' },
      ],
    })
    state.status = 'PROCESS_UNKNOWN'
    state.pendingVotes = {}
    state.voteStatus = { [state.election.questions[0].id]: 'confirmed' }
    state.voterQuestions = []
    renderWithComponents(<ElectionQuestions />)
    expect(screen.getByText('You have already voted this question.')).toBeInTheDocument()
    expect(screen.getByText('This question is not open for voting right now.')).toBeInTheDocument()
    expect(screen.queryByLabelText('C')).toBeNull()
  })

  it('explains a NoOpenQuestionError without the provider wording', async () => {
    const error = new Error('No question open for voting: q-0 (PAUSED)')
    error.name = 'NoOpenQuestionError'
    state.vote = vi.fn().mockRejectedValue(error)
    const { container } = render()
    submit(container)
    expect(await screen.findByText(/not open for voting right now\. Try again/)).toBeInTheDocument()
    expect(screen.queryByText(/q-0 \(PAUSED\)/)).toBeNull()
  })

  it.each([
    [
      'one question that will not open',
      [{ questionId: 'q-0', status: 'PAUSED' }],
      'This question is not open for voting right now. Try again once it opens.',
    ],
    [
      'questions that will not open',
      [
        { questionId: 'q-0', status: 'PAUSED' },
        { questionId: 'q-1', status: 'UPCOMING' },
      ],
      'These questions are not open for voting right now. Try again once they open.',
    ],
    [
      'one ended question',
      [{ questionId: 'q-0', status: 'ENDED' }],
      'Voting is closed for this question.',
    ],
    [
      'ended questions',
      [
        { questionId: 'q-0', status: 'ENDED' },
        { questionId: 'q-1', status: 'RESULTS' },
      ],
      'Voting is closed for these questions.',
    ],
    [
      'one canceled question',
      [{ questionId: 'q-0', status: 'CANCELED' }],
      'Voting is closed for this question.',
    ],
    [
      'a closed and a paused question',
      [
        { questionId: 'q-0', status: 'ENDED' },
        { questionId: 'q-1', status: 'PAUSED' },
      ],
      'These questions are not open for voting right now. Try again once they open.',
    ],
    [
      'a paused question with its reason',
      [{ questionId: 'q-0', status: 'PAUSED', reason: 'paused' }],
      'This question is not open for voting right now. Try again once it opens.',
    ],
    [
      'one running question the check reads not votable (zero_weight)',
      [{ questionId: 'q-0', status: 'ONGOING', reason: 'zero_weight' }],
      'This question cannot be voted right now.',
    ],
    [
      'running questions with no reason',
      [
        { questionId: 'q-0', status: 'ONGOING' },
        { questionId: 'q-1', status: 'ONGOING' },
      ],
      'These questions cannot be voted right now.',
    ],
    [
      'a paused and a running question not votable (unavailable)',
      [
        { questionId: 'q-0', status: 'PAUSED', reason: 'paused' },
        { questionId: 'q-1', status: 'ONGOING', reason: 'unavailable' },
      ],
      'These questions cannot be voted right now.',
    ],
  ])('words a NoOpenQuestionError for %s', async (_case, questions, text) => {
    const error = new Error('No question open for voting') as Error & { questions: unknown }
    error.name = 'NoOpenQuestionError'
    error.questions = questions
    state.vote = vi.fn().mockRejectedValue(error)
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])
    expect(await screen.findByText(text)).toBeInTheDocument()
  })
})

describe('a question whose vote is already signed', () => {
  it('renders "being sent again" instead of the fields of a pending question, and votes the rest', async () => {
    state.vote = vi.fn().mockResolvedValue('vote-id')
    state.election = makeProcess({ questions: twoQuestions })
    state.confirmResult = true
    state.voteStatus = {}
    state.pendingVotes = { [state.election.questions[0].id]: true }
    const { container } = renderWithComponents(<ElectionQuestions />)

    expect(screen.getByText('Your vote for this question is being sent again.')).toBeInTheDocument()
    expect(screen.queryByLabelText('A')).toBeNull()
    submit(container, ['C'])
    // The pending question's ballot is a placeholder: the provider re-sends its stored tx.
    await waitFor(() => expect(state.vote).toHaveBeenCalledWith([[], [0]]))
  })

  it('re-sends straight away after a partial failure, with no confirmation to show', async () => {
    // q-0 confirmed, q-1 pending: every question is locked, so there is nothing to confirm.
    state.vote = vi.fn().mockResolvedValue('vote-id')
    state.election = makeProcess({ questions: twoQuestions })
    state.confirmResult = false // a confirmation would stop the submit
    state.voteStatus = { 'q-0': 'confirmed' }
    state.pendingVotes = { 'q-1': true }
    const { container } = renderWithComponents(<ElectionQuestions />)

    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(state.vote).toHaveBeenCalledWith([[], []]))
  })

  it.each([
    ['unconfirmed', 'Your vote was authorized but did not reach the ledger'],
    ['signed', 'Your vote was already authorized'],
  ])('renders the %s notice instead of the fields', (status, text) => {
    state.election = makeProcess({ questions: oneQuestion })
    state.pendingVotes = {}
    state.voteStatus = { [state.election.questions[0].id]: status }
    renderWithComponents(<ElectionQuestions />)
    expect(screen.getByText(new RegExp(text))).toBeInTheDocument()
    expect(screen.queryByLabelText('A')).toBeNull()
  })

  it('says an unknown outcome could not be confirmed yet, not that it failed', async () => {
    state.vote = vi.fn().mockRejectedValue(
      partialVoteError([], [{ questionId: 'q', error: new Error('could not confirm the vote on chain yet') }]),
    )
    const { container } = render()
    submit(container)
    expect(await screen.findByText(/could not be confirmed yet/)).toBeInTheDocument()
    expect(screen.queryByText(/could not confirm the vote on chain yet/)).toBeNull()
  })
})

describe('a question the voter is not eligible for (ineligible)', () => {
  it('renders the notice and no fields for it, and votes only the rest', async () => {
    state.vote = vi.fn().mockResolvedValue('vote-id')
    state.election = makeProcess({ questions: twoQuestions })
    state.confirmResult = true
    state.pendingVotes = {}
    state.voteStatus = { 'q-1': 'ineligible' }
    const { container } = renderWithComponents(<ElectionQuestions />)

    expect(screen.getByText('You are not eligible to vote on this question.')).toBeInTheDocument()
    expect(screen.queryByLabelText('C')).toBeNull()
    // Only the eligible question needs an answer: the ineligible one does not block the submit.
    submit(container, ['A'])
    await waitFor(() => expect(state.vote).toHaveBeenCalledWith([[0], []]))
  })

  it('leaves the ineligible question out of the confirmation', async () => {
    state.vote = vi.fn().mockResolvedValue('vote-id')
    state.election = makeProcess({ questions: twoQuestions })
    state.confirmResult = true
    state.pendingVotes = {}
    state.voteStatus = { 'q-1': 'ineligible' }
    const { container } = renderWithComponents(<ElectionQuestions />)

    submit(container, ['A'])
    await waitFor(() => expect(state.confirmed).not.toBeNull())
    const { container: dialog } = renderWithComponents(state.confirmed!)
    expect(dialog).toHaveTextContent('Q1')
    expect(dialog).not.toHaveTextContent('Q2')
  })

  it('submits straight away when the others are confirmed and the rest ineligible', async () => {
    // q-0 confirmed, q-1 ineligible: every question is locked, so there is nothing to confirm.
    state.vote = vi.fn().mockResolvedValue('vote-id')
    state.election = makeProcess({ questions: twoQuestions })
    state.confirmResult = false // a confirmation would stop the submit
    state.pendingVotes = {}
    state.voteStatus = { 'q-0': 'confirmed', 'q-1': 'ineligible' }
    const { container } = renderWithComponents(<ElectionQuestions />)

    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(state.vote).toHaveBeenCalledWith([[], []]))
  })

  it.each([
    ['one question', [{ questionId: 'q-1' }], 'You are not eligible to vote on this question.'],
    [
      'several questions',
      [{ questionId: 'q-0' }, { questionId: 'q-1' }],
      'You are not eligible to vote on the questions left.',
    ],
  ])('words a NoEligibleQuestionError for %s', async (_case, questions, text) => {
    const error = new Error('no question left to vote on') as Error & { questions: unknown }
    error.name = 'NoEligibleQuestionError'
    error.questions = questions
    state.vote = vi.fn().mockRejectedValue(error)
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])
    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it.each([
    ['one question', [{ questionId: 'q-1' }], 'You have already voted on this question.'],
    [
      'several questions',
      [{ questionId: 'q-0' }, { questionId: 'q-1' }],
      'You have already voted on these questions.',
    ],
  ])('words a QuestionsAlreadyVotedError for %s', async (_case, questions, text) => {
    // The message differs from the translation: the mapping must be by name.
    const error = new Error('Every question named in `only` has already been voted') as Error & { questions: unknown }
    error.name = 'QuestionsAlreadyVotedError'
    error.questions = questions
    state.vote = vi.fn().mockRejectedValue(error)
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])
    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it('words an EligibilityChangedError', async () => {
    // The message differs from the translation: the mapping must be by name.
    const error = new Error('boom')
    error.name = 'EligibilityChangedError'
    state.vote = vi.fn().mockRejectedValue(error)
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])
    expect(
      await screen.findByText('Your eligibility changed since the ballot was shown. Review your answers and vote again.'),
    ).toBeInTheDocument()
  })
})

describe('an answer the last vote did not count (not votable now)', () => {
  it('tells the voter which question was not counted, by its number', () => {
    state.election = makeProcess({ questions: twoQuestions })
    state.droppedQuestions = [{ questionId: state.election.questions[1].id, reason: 'closed' }]
    renderWithComponents(<ElectionQuestions />)

    const notice = screen.getByText('Your answer to question 2 was not counted: it can no longer be voted.')
    expect(notice).toHaveAttribute('data-variant', 'form')
    expect(notice).toHaveAttribute('data-question-id', state.election.questions[1].id)
    expect(screen.queryByText(/question 1 was not counted/)).toBeNull()
  })

  it('lists every dropped question in question order', () => {
    state.election = makeProcess({ questions: twoQuestions })
    state.droppedQuestions = [
      { questionId: state.election.questions[1].id, reason: 'paused' },
      { questionId: state.election.questions[0].id, reason: 'closed' },
    ]
    renderWithComponents(<ElectionQuestions />)

    const notices = screen.getAllByText(/was not counted/)
    expect(notices.map((n) => n.textContent)).toEqual([
      'Your answer to question 1 was not counted: it can no longer be voted.',
      'Your answer to question 2 was not counted: it cannot be voted right now.',
    ])
  })

  it.each([
    ['closed', 'Your answer to question 2 was not counted: it can no longer be voted.'],
    ['canceled', 'Your answer to question 2 was not counted: it can no longer be voted.'],
    ['paused', 'Your answer to question 2 was not counted: it cannot be voted right now.'],
    ['zero_weight', 'Your answer to question 2 was not counted: it cannot be voted right now.'],
    [undefined, 'Your answer to question 2 was not counted: it cannot be voted right now.'],
  ])('words a dropped question with reason %s', (reason, text) => {
    state.election = makeProcess({ questions: twoQuestions })
    state.droppedQuestions = [{ questionId: state.election.questions[1].id, reason }]
    renderWithComponents(<ElectionQuestions />)

    expect(screen.getByText(text)).toHaveAttribute('data-question-id', state.election.questions[1].id)
  })

  it('shows no dropped notice while the vote error is shown', async () => {
    state.election = makeProcess({ questions: twoQuestions })
    state.droppedQuestions = [{ questionId: state.election.questions[1].id, reason: 'closed' }]
    state.vote = vi.fn().mockRejectedValue(new Error(NOT_STARTED))
    const { container } = renderWithComponents(<ElectionQuestions />)
    expect(screen.getByText(/was not counted/)).toBeInTheDocument()

    submit(container, ['A', 'C'])

    expect(await screen.findByText(/could not be cast/)).toBeInTheDocument()
    expect(screen.queryByText(/was not counted/)).toBeNull()
  })

  it('renders no notice when nothing was dropped', () => {
    state.election = makeProcess({ questions: twoQuestions })
    renderWithComponents(<ElectionQuestions />)
    expect(screen.queryByText(/was not counted/)).toBeNull()
  })

  it('renders the fields when useElection omits droppedQuestions', () => {
    state.election = makeProcess({ questions: twoQuestions })
    state.droppedQuestions = undefined as unknown as []
    renderWithComponents(<ElectionQuestions />)
    expect(screen.getByLabelText('A')).toBeInTheDocument()
    expect(screen.queryByText(/was not counted/)).toBeNull()
  })
})

describe('a sign request the CSP refused with its reasons', () => {
  const refused = (data: unknown, status = 401, code = 40001) =>
    new VocdoniApiError(status, { error: 'refused', code, data }, 'member not eligible for this question', code, data)
  const ballot = (index: number, reason: string) => ({ index, upstreamId: 'aa'.repeat(32), reason })

  it.each([
    ['not_in_census', 'You are not eligible to vote in this process'],
    ['zero_weight', "You don't have enough voting power to access the election."],
    ['unavailable', 'Anonymous voting is temporarily unavailable. Try again later.'],
  ])('words a whole-request %s', async (reason, text) => {
    state.vote = vi.fn().mockRejectedValue(refused({ reason }))
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])
    expect(await screen.findByText(text)).toHaveAttribute('data-variant', 'form')
  })

  it.each([
    ['closed', [ballot(0, 'closed')], 'Voting is closed for this question.'],
    ['closed and canceled', [ballot(0, 'closed'), ballot(1, 'canceled')], 'Voting is closed for these questions.'],
    ['paused', [ballot(0, 'paused')], 'This question is not open for voting right now. Try again once it opens.'],
    ['not_started', [ballot(0, 'not_started'), ballot(1, 'not_published')], 'These questions are not open for voting right now. Try again once they open.'],
    ['not_eligible', [ballot(0, 'not_eligible')], 'You are not eligible to vote on this question.'],
    ['unknown_election', [ballot(0, 'unknown_election')], 'Your ballot names a question that is not part of this vote. Reload the page and try again.'],
    ['mixed reasons', [ballot(0, 'closed'), ballot(1, 'not_eligible')], 'These questions cannot be voted right now.'],
    ['an unknown reason', [ballot(0, 'some_new_reason')], 'This question cannot be voted right now.'],
  ])('words refused ballots: %s', async (_case, ballots, text) => {
    state.vote = vi.fn().mockRejectedValue(refused({ ballots }))
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])
    expect(await screen.findByText(text)).toHaveAttribute('data-variant', 'form')
  })

  it.each([
    ['no data', undefined],
    ['an unknown whole-request reason', { reason: 'some_new_reason' }],
    ['only malformed ballots', { ballots: [{ index: 'x' }] }],
  ])('keeps the generic message for a refusal with %s', async (_case, data) => {
    state.vote = vi.fn().mockRejectedValue(refused(data))
    const { container } = render(twoQuestions)
    submit(container, ['A', 'C'])
    expect(await screen.findByText('Your vote could not be cast: member not eligible for this question')).toBeInTheDocument()
  })
})

describe('casting from the form', () => {
  /** Renders the real form and exposes useQuestionsForm() through the ElectionQuestions slot. */
  function renderCaptured(questions = oneQuestion) {
    state.election = makeProcess({ questions })
    let api: QuestionsFormContextState | undefined
    const Capture = () => {
      api = useQuestionsForm()
      return null
    }
    const view = renderWithComponents(<ElectionQuestions />, {
      components: {
        ElectionQuestions: ({ form }) => (
          <div>
            <Capture />
            {form}
          </div>
        ),
      },
    })
    return { ...view, api: () => api! }
  }

  it('AC11: submitting the default form calls vote() with one argument when there is no memo', async () => {
    state.vote = vi.fn().mockResolvedValue('vote-id')
    const { container } = render()
    submit(container)

    await waitFor(() => expect(state.vote).toHaveBeenCalled())
    expect(state.vote.mock.calls[0]).toStrictEqual([[[0]]])
  })

  it('AC11: submitting the default form calls vote() with two arguments when there is a memo', async () => {
    state.vote = vi.fn().mockResolvedValue('vote-id')
    const { container, api } = renderCaptured()
    act(() => api().fmethods.setValue('memo.0', 'Other: neither'))
    submit(container)

    await waitFor(() => expect(state.vote).toHaveBeenCalled())
    expect(state.vote.mock.calls[0]).toStrictEqual([[[0]], ['Other: neither']])
  })

  it('AC12: trigger() then vote(getValues(), { only }) casts with a question left unanswered, and clears the last error', async () => {
    state.vote = vi.fn().mockRejectedValueOnce(new Error(NOT_STARTED)).mockResolvedValue('vote-id')
    const { api } = renderCaptured(twoQuestions)
    // Q1 answered; Q2 is a required single choice left unanswered.
    fireEvent.click(screen.getByLabelText('A'))
    const cast = () =>
      act(async () => {
        if (await api().fmethods.trigger(['0'])) await api().vote(api().fmethods.getValues(), { only: ['q-0'] })
      })

    await cast()
    expect(await screen.findByText(/could not be cast/)).toBeInTheDocument()
    await cast()
    expect(state.vote).toHaveBeenCalledTimes(2)
    expect(state.vote).toHaveBeenLastCalledWith([[0], []], undefined, { only: ['q-0'] })
    expect(screen.queryByText(/could not be cast/)).toBeNull()
  })

  it('exposes the code and the thrown error next to the message', async () => {
    const thrown = new Error(NOT_STARTED)
    state.vote = vi.fn().mockRejectedValue(thrown)
    const { container, api } = renderCaptured()
    submit(container)

    const message = await screen.findByText(/could not be cast/)
    const formError = voteFormError(api().fmethods.formState.errors)
    expect(formError?.code).toBe('unknown')
    expect(formError?.error).toBe(thrown)
    expect(message).toHaveTextContent(formError!.message)
  })

  it('exposes the code of each failed question of a partial vote, one of them outcome_unknown', async () => {
    const unconfirmed = new Error('could not confirm the vote on chain yet')
    const other = new Error(NOT_STARTED)
    state.vote = vi
      .fn()
      .mockRejectedValue(
        partialVoteError([{ questionId: 'q-0' }], [
          { questionId: 'q-1', error: unconfirmed },
          { questionId: 'q-2', error: other },
        ]),
      )
    const { container, api } = renderCaptured(twoQuestions)
    submit(container, ['A', 'C'])

    await screen.findByText(/Only part of your vote was cast/)
    const formError = voteFormError(api().fmethods.formState.errors)
    expect(formError?.code).toBe('partial')
    expect(formError?.failed.map((f) => [f.questionId, f.code])).toEqual([
      ['q-1', 'outcome_unknown'],
      ['q-2', 'unknown'],
    ])
    expect(formError?.failed[0].error).toBe(unconfirmed)
  })

  it('exposes the code through vote(values, { only }) too', async () => {
    const thrown = Object.assign(new Error('already voted'), {
      name: 'QuestionsAlreadyVotedError',
      questions: [{ questionId: 'q-0' }],
    })
    state.vote = vi.fn().mockRejectedValue(thrown)
    const { api } = renderCaptured(twoQuestions)
    fireEvent.click(screen.getByLabelText('A'))
    await act(async () => {
      await api().vote(api().fmethods.getValues(), { only: ['q-0'] })
    })

    const formError = voteFormError(api().fmethods.formState.errors)
    expect(formError?.code).toBe('already_voted')
    expect(formError?.error).toBe(thrown)
  })

  it('carries no failed questions from an earlier cast into a later error', async () => {
    state.vote = vi
      .fn()
      .mockRejectedValueOnce(partialVoteError([], [{ questionId: 'q-0', error: new Error('could not confirm the vote on chain yet') }]))
      .mockRejectedValueOnce(new Error(NOT_STARTED))
    const { container, api } = renderCaptured()
    submit(container)
    await screen.findByText(/could not be confirmed yet/)
    expect(voteFormError(api().fmethods.formState.errors)?.failed).toHaveLength(1)

    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(voteFormError(api().fmethods.formState.errors)?.code).toBe('unknown'))
    expect(voteFormError(api().fmethods.formState.errors)?.failed).toEqual([])
  })

  it('clears the form error when a retry succeeds', async () => {
    state.vote = vi.fn().mockRejectedValueOnce(new Error(NOT_STARTED)).mockResolvedValueOnce('vote-id')
    const { container, api } = renderCaptured()
    submit(container)
    await screen.findByText(/could not be cast/)

    fireEvent.submit(container.querySelector('form')!)
    // handleSubmit clears `root` before the cast settles, so wait for the whole submit.
    await waitFor(() => expect(api().fmethods.formState.submitCount).toBe(2))
    await waitFor(() => expect(api().fmethods.formState.isSubmitting).toBe(false))
    expect(state.vote).toHaveBeenCalledTimes(2)
    expect(voteFormError(api().fmethods.formState.errors)).toBeUndefined()
  })

  it('words the whole-process already-voted error as the detail sentence, with its own code', async () => {
    const thrown = Object.assign(new Error('Every question of this process has already been voted'), {
      name: 'ProcessAlreadyVotedError',
    })
    state.vote = vi.fn().mockRejectedValue(thrown)
    const { container, api } = renderCaptured()
    submit(container)

    expect(
      await screen.findByText('Your vote could not be cast: Every question of this process has already been voted'),
    ).toBeInTheDocument()
    expect(voteFormError(api().fmethods.formState.errors)?.code).toBe('already_voted')
  })

  it('words an invalid ballot from another copy of api-client, by name and code', async () => {
    const thrown = Object.assign(new Error("ballot does not follow the question's rules"), {
      name: 'VocdoniApiError',
      code: 40187,
    })
    state.vote = vi.fn().mockRejectedValue(thrown)
    const { container, api } = renderCaptured()
    submit(container)

    expect(await screen.findByText(/doesn't follow the question's rules/)).toBeInTheDocument()
    expect(voteFormError(api().fmethods.formState.errors)?.code).toBe('invalid_ballot')
  })
})
