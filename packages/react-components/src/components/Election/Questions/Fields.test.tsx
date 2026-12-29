import { act, fireEvent, waitFor } from '@testing-library/react'
import { BallotType, isQuestionAnswered, questionSelectionRange, tryInferQuestionBallotType } from '@vocdoni/ballot'
import type { ReactNode } from 'react'
import { FormProvider, useForm } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'
import { makeProcess, renderWithComponents } from '../../../test-utils'

const state = vi.hoisted(() => ({
  election: null as ReturnType<typeof makeProcess> | null,
  status: 'ONGOING' as string,
  isAbleToVote: true,
  vote: vi.fn(),
}))
vi.mock('@vocdoni/react-providers', () => ({
  useElection: () => ({
    election: state.election,
    status: state.status,
    isAbleToVote: state.isAbleToVote,
    vote: state.vote,
  }),
}))
vi.mock('../../../confirm/useConfirm', () => ({
  useConfirm: () => ({ confirm: () => Promise.resolve(true) }),
}))

import { ElectionQuestion } from './Fields'
import { QuestionsFormProvider, useQuestionsForm } from './Form'
import { ElectionQuestions } from './Questions'

const FormHost = ({ children }: { children: ReactNode }) => {
  const methods = useForm()
  return <FormProvider {...methods}>{children}</FormProvider>
}

const threeChoices = {
  title: 'Q1',
  choices: [
    { title: 'A', value: 0 },
    { title: 'B', value: 1 },
    { title: 'C', value: 2 },
  ],
}

function renderQuestion(election: ReturnType<typeof makeProcess>) {
  state.election = election
  const captured: { selectionMode?: string; controls: string[] } = { controls: [] }
  renderWithComponents(
    <FormHost>
      <ElectionQuestion question={election.questions[0]} index='0' />
    </FormHost>,
    {
      components: {
        ElectionQuestion: (props: any) => {
          captured.selectionMode = props.selectionMode
          return <>{props.fields}</>
        },
        QuestionChoice: (props: any) => {
          captured.controls.push(props.controlType)
          return null
        },
      },
    },
  )
  return captured
}

// The choice list may render more than once (StrictMode double-invoke), so assert
// on the distinct control type rather than the exact array length.
const onlyControl = (controls: string[]) => [...new Set(controls)]

describe('ElectionQuestion field switching (via inferQuestionBallotType)', () => {
  it('single-choice: radios, single selection mode', () => {
    const captured = renderQuestion(makeProcess({ questions: [threeChoices] }))
    expect(captured.selectionMode).toBe('single')
    expect(onlyControl(captured.controls)).toEqual(['radio'])
  })

  it('approval (maxValue 1, repeatable): checkboxes, multiple selection mode', () => {
    const captured = renderQuestion(
      makeProcess({ questions: [threeChoices], voteType: { maxCount: 3, maxValue: 1 } }),
    )
    expect(captured.selectionMode).toBe('multiple')
    expect(onlyControl(captured.controls)).toEqual(['checkbox'])
  })

  it('multichoice (maxValue > 1, unique): checkboxes, multiple selection mode', () => {
    const captured = renderQuestion(
      makeProcess({ questions: [threeChoices], voteType: { maxCount: 3, maxValue: 2, uniqueChoices: true } }),
    )
    expect(captured.selectionMode).toBe('multiple')
    expect(onlyControl(captured.controls)).toEqual(['checkbox'])
  })

  it('budget/quadratic: selectionMode matches the rendered radios (no dedicated widget yet)', () => {
    // maxValue 0 → budget/quadratic; they fall through to the SingleChoice widget
    // (radios), so selectionMode must stay 'single' to match what is rendered.
    const captured = renderQuestion(
      makeProcess({ questions: [threeChoices], voteType: { maxCount: 3, maxValue: 0, costExponent: 1 } }),
    )
    expect(captured.selectionMode).toBe('single')
    expect(onlyControl(captured.controls)).toEqual(['radio'])
  })
})

describe('extended choice presentation (driven by choice.meta)', () => {
  /** Renders one question of `election` and captures the layout/presentation it picks. */
  function renderQuestionAt(election: ReturnType<typeof makeProcess>, index: number) {
    state.election = election
    const captured: { layout?: string; hasExtendedChoices?: boolean; presentations: string[]; compacts: boolean[] } = {
      presentations: [],
      compacts: [],
    }
    renderWithComponents(
      <FormHost>
        <ElectionQuestion question={election.questions[index]} index={String(index)} />
      </FormHost>,
      {
        components: {
          ElectionQuestion: (props: any) => {
            captured.layout = props.layout
            captured.hasExtendedChoices = props.hasExtendedChoices
            return <>{props.fields}</>
          },
          QuestionChoice: (props: any) => {
            captured.presentations.push(props.presentation)
            captured.compacts.push(props.compact)
            return null
          },
        },
      },
    )
    return captured
  }

  const withImage = {
    title: 'Q1',
    choices: [
      { title: 'A', value: 0, meta: { image: { default: 'https://cdn.example/a.jpeg' } } },
      { title: 'B', value: 1 },
    ],
  }

  const withDescriptionOnly = {
    title: 'Q1',
    choices: [
      { title: 'A', value: 0, meta: { description: 'Peeled beforehand' } },
      { title: 'B', value: 1 },
    ],
  }

  const withEmptyDescription = {
    title: 'Q1',
    choices: [{ title: 'A', value: 0, meta: { description: '' } }, { title: 'B', value: 1 }],
  }

  it('renders basic/list when no choice carries extended info', () => {
    const captured = renderQuestionAt(makeProcess({ questions: [threeChoices] }), 0)
    expect(captured.layout).toBe('list')
    expect(captured.hasExtendedChoices).toBe(false)
    expect([...new Set(captured.presentations)]).toEqual(['basic'])
  })

  it('renders extended/grid when a choice carries an image', () => {
    const captured = renderQuestionAt(makeProcess({ questions: [withImage] }), 0)
    expect(captured.layout).toBe('grid')
    expect(captured.hasExtendedChoices).toBe(true)
    expect([...new Set(captured.presentations)]).toEqual(['extended'])
  })

  it('renders extended but stays on the list layout for a description-only question', () => {
    const captured = renderQuestionAt(makeProcess({ questions: [withDescriptionOnly] }), 0)
    expect(captured.layout).toBe('list')
    expect(captured.hasExtendedChoices).toBe(true)
    expect([...new Set(captured.presentations)]).toEqual(['extended'])
  })

  it('stays basic/list when the only stored info is an empty description', () => {
    const captured = renderQuestionAt(makeProcess({ questions: [withEmptyDescription] }), 0)
    expect(captured.layout).toBe('list')
    expect(captured.hasExtendedChoices).toBe(false)
    expect([...new Set(captured.presentations)]).toEqual(['basic'])
  })

  const withWhitespaceImage = {
    title: 'Q1',
    choices: [{ title: 'A', value: 0, meta: { image: { default: '   ' } } }, { title: 'B', value: 1 }],
  }

  const withThumbnailOnly = {
    title: 'Q1',
    choices: [
      { title: 'A', value: 0, meta: { image: { thumbnail: 'https://cdn.example/t.jpeg' } } },
      { title: 'B', value: 1 },
    ],
  }

  it('stays basic/list and compact when an image URL is whitespace-only', () => {
    const captured = renderQuestionAt(makeProcess({ questions: [withWhitespaceImage] }), 0)
    expect(captured.layout).toBe('list')
    expect(captured.hasExtendedChoices).toBe(false)
    expect([...new Set(captured.presentations)]).toEqual(['basic'])
    expect([...new Set(captured.compacts)]).toEqual([true])
  })

  it('treats a thumbnail-only image as an image, for the layout as well as the presentation', () => {
    const captured = renderQuestionAt(makeProcess({ questions: [withThumbnailOnly] }), 0)
    expect(captured.layout).toBe('grid')
    expect(captured.hasExtendedChoices).toBe(true)
    expect([...new Set(captured.presentations)]).toEqual(['extended'])
  })

  it('keeps each question of a mixed process on its own presentation', () => {
    const mixed = makeProcess({ questions: [withImage, threeChoices] })

    const first = renderQuestionAt(mixed, 0)
    expect(first.layout).toBe('grid')
    expect([...new Set(first.presentations)]).toEqual(['extended'])

    const second = renderQuestionAt(mixed, 1)
    expect(second.layout).toBe('list')
    expect([...new Set(second.presentations)]).toEqual(['basic'])
  })
})

describe('questionSelectionRange', () => {
  it('allows 1..maxCount even when abstain is not reserved (short ballots encodable)', () => {
    // uniqueChoices needs maxValue >= (numChoices); maxValue 2 does not reserve for 3 choices,
    // but a partial selection is still encodable (returned short), so min follows minChoices —
    // headroom now only governs encode padding, not the selection range.
    const question = makeProcess({
      questions: [threeChoices],
      voteType: { maxCount: 3, maxValue: 2, uniqueChoices: true },
    }).questions[0]
    expect(questionSelectionRange(question)).toEqual({ min: 1, max: 3 })
  })

  it('allows 1..maxCount when abstain is reserved (partial selection castable)', () => {
    // repeatable multichoice, numChoices 3 → needed maxValue 3; maxValue 3 reserves.
    const question = makeProcess({
      questions: [threeChoices],
      voteType: { maxCount: 3, maxValue: 3, uniqueChoices: false },
    }).questions[0]
    expect(questionSelectionRange(question)).toEqual({ min: 1, max: 3 })
  })
})

describe('the default choice slots keep component props off the DOM', () => {
  // `hasImage` is a slot prop, not an HTML attribute. A default slot that forgets to
  // destructure it spreads it onto the <label>, which React renders as a stray
  // `hasimage="true"` and warns about once per option per render.
  const imaged = (metadata?: Record<string, unknown>) => ({
    title: 'Q',
    choices: [0, 1, 2].map((v) => ({
      title: `C${v}`,
      value: v,
      meta: { image: { default: 'https://cdn.example/a.jpeg' } },
    })),
    ballotProtocol: { maxCount: 3, maxValue: 2, uniqueValues: true },
    ...(metadata ? { metadata } : {}),
  })

  // The real form provider, not the bare FormHost above: nothing is overridden here, so
  // the default `ElectionQuestion` slot renders its tip, which reads the questions form.
  const renderDefault = (question: ReturnType<typeof imaged>) => {
    state.election = makeProcess({ questions: [question] })
    return renderWithComponents(
      <QuestionsFormProvider>
        <ElectionQuestion question={state.election.questions[0]} index='0' />
      </QuestionsFormProvider>,
    )
  }

  /**
   * React 19 does not render an unknown `true`-valued prop as an attribute — it drops
   * it and logs instead, so the DOM looks clean and only the console says otherwise.
   * The global setup silences console.error with a spy, which is what makes the noise
   * invisible in the first place; read that spy back rather than trusting the markup.
   */
  const reactComplaintsAbout = (prop: string) =>
    vi
      .mocked(console.error)
      .mock.calls.map((args) => args.join(' '))
      .filter((message) => message.toLowerCase().includes(prop.toLowerCase()))

  // Both slots in one test, on purpose: React remembers which attribute names it has
  // already objected to, so whichever renders first is the only one that can warn.
  // Split in two, the second test would pass vacuously on the back of the first.
  it('does not forward hasImage to the DOM, from either choice slot', () => {
    const checkboxes = renderDefault(imaged())
    expect(checkboxes.container.querySelectorAll('input[type="checkbox"]')).not.toHaveLength(0)
    expect(reactComplaintsAbout('hasimage')).toEqual([])

    const ranked = renderDefault(imaged({ type: { name: 'ranked' } }))
    expect(ranked.container.querySelectorAll('select')).not.toHaveLength(0)
    expect(reactComplaintsAbout('hasimage')).toEqual([])
  })
})

type SourceQuestion = NonNullable<NonNullable<Parameters<typeof makeProcess>[0]>['questions']>[number]
type TypeSetup = Parameters<typeof questionSelectionRange>[0]['typeSetup']

// Dense multichoice: min is 2, but a blank vote is the lone pick of the blank value.
const blankQuestion = {
  title: 'Q1',
  type: 'multichoice',
  choices: [
    { title: 'A', value: 0 },
    { title: 'B', value: 1 },
    { title: 'C', value: 2 },
    { title: 'Blank', value: 3, blank: true },
  ],
  ballotProtocol: { maxCount: 4, maxValue: 1, costExponent: 1, maxTotalCost: 3 },
}

const blankTypeSetup: TypeSetup = { minChoices: 2, maxChoices: 3, uniqueChoices: false }

/**
 * Renders one question through the real default slots and the questions form, so the clicks
 * are the voter's. `typeSetup` is carried here because makeProcess does not, and the dense
 * fields read their minimum from it.
 */
function renderFormQuestion(source: SourceQuestion = blankQuestion, typeSetup: TypeSetup = blankTypeSetup) {
  const election = makeProcess({ questions: [source] })
  state.election = election
  const question = { ...election.questions[0], typeSetup }
  const probe: { form?: ReturnType<typeof useQuestionsForm> } = {}
  const Probe = () => {
    probe.form = useQuestionsForm()
    return null
  }
  const { container } = renderWithComponents(
    <QuestionsFormProvider>
      <Probe />
      <ElectionQuestion question={question} index='0' />
    </QuestionsFormProvider>,
  )
  const boxes = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"], input[type="radio"]')]
  const picked = () => boxes().filter((box) => box.checked).map((box) => box.value)
  const answer = () => probe.form!.fmethods.getValues('0')
  const setAnswer = (value: unknown) => act(() => probe.form!.fmethods.setValue('0', value))
  const errorMessage = () => probe.form!.fmethods.getFieldState('0').error?.message
  const isValid = async () => {
    let valid = false
    await act(async () => {
      valid = await probe.form!.fmethods.trigger('0')
    })
    return valid
  }
  return { container, boxes, picked, answer, setAnswer, errorMessage, isValid, question }
}

describe('multichoice with a blank choice', () => {
  it('marks only the blank choice with data-choice-blank', () => {
    const { container } = renderFormQuestion()
    const marked = container.querySelectorAll('[data-choice-blank]')
    expect(marked).toHaveLength(1)
    // The hidden description sits inside the card, so the card's text is the label plus it.
    expect(marked[0].textContent).toContain('Blank')
  })

  it('describes the blank choice as clearing the other picks, and the other choices with none', () => {
    const { boxes } = renderFormQuestion()
    const describedBy = boxes()[3].getAttribute('aria-describedby')
    expect(describedBy).not.toBeNull()
    expect(document.getElementById(describedBy!)?.textContent).toBe('Selecting this clears the other choices.')
    expect(boxes()[0].hasAttribute('aria-describedby')).toBe(false)
  })

  it('sends the blank vote alone when it is ticked after another pick', async () => {
    const election = makeProcess({ questions: [blankQuestion] })
    // The dense layout reads its minimum from typeSetup, which makeProcess does not carry.
    state.election = {
      ...election,
      questions: [{ ...election.questions[0], typeSetup: { minChoices: 2, maxChoices: 3, uniqueChoices: false } }],
    }
    state.vote = vi.fn().mockResolvedValue('vote-id')
    const { container } = renderWithComponents(<ElectionQuestions />)
    const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]

    fireEvent.click(boxes[0])
    fireEvent.click(boxes[3])
    fireEvent.submit(container.querySelector('form')!)

    await waitFor(() => expect(state.vote).toHaveBeenCalledWith([[0, 0, 0, 1]]))
  })

  it('lets blank stand alone below the min of 2', async () => {
    const { boxes, picked, isValid } = renderFormQuestion()
    fireEvent.click(boxes()[3])
    expect(picked()).toEqual(['3'])
    expect(await isValid()).toBe(true)
  })

  it('replaces a pick with blank when blank is ticked after it', async () => {
    const { boxes, picked, isValid } = renderFormQuestion()
    fireEvent.click(boxes()[0])
    fireEvent.click(boxes()[3])
    expect(picked()).toEqual(['3'])
    expect(await isValid()).toBe(true)
  })

  it('drops blank when another choice is ticked after it, leaving min to apply again', async () => {
    const { boxes, picked, isValid } = renderFormQuestion()
    fireEvent.click(boxes()[3])
    fireEvent.click(boxes()[0])
    expect(picked()).toEqual(['0'])
    expect(await isValid()).toBe(false)
  })

  describe('with a blank group of two', () => {
    // The trailing copy is what the ballot package adds for a minChoices of 2.
    const groupQuestion = {
      ...blankQuestion,
      choices: [...blankQuestion.choices, { title: 'Blank', value: 4, blank: true }],
      ballotProtocol: { maxCount: 5, maxValue: 1, costExponent: 1, maxTotalCost: 3 },
    }

    it('shows the group as one blank option', () => {
      const { container, boxes } = renderFormQuestion(groupQuestion)
      expect(container.querySelectorAll('[data-choice-blank]')).toHaveLength(1)
      expect(boxes()).toHaveLength(4)
    })

    it('lets the blank group stand alone below the min of 2', async () => {
      const { boxes, picked, isValid } = renderFormQuestion(groupQuestion)
      fireEvent.click(boxes()[3])
      expect(picked()).toEqual(['3'])
      expect(await isValid()).toBe(true)
    })

    it('sends both blank fields when the one blank option is ticked', async () => {
      const election = makeProcess({ questions: [groupQuestion] })
      state.election = {
        ...election,
        questions: [{ ...election.questions[0], typeSetup: { minChoices: 2, maxChoices: 3, uniqueChoices: false } }],
      }
      state.vote = vi.fn().mockResolvedValue('vote-id')
      const { container } = renderWithComponents(<ElectionQuestions />)
      const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]

      fireEvent.click(boxes[3])
      fireEvent.submit(container.querySelector('form')!)

      await waitFor(() => expect(state.vote).toHaveBeenCalledWith([[0, 0, 0, 1, 1]]))
    })
  })

  it('keeps blank enabled once every other choice is picked', () => {
    const { boxes, picked } = renderFormQuestion()
    fireEvent.click(boxes()[0])
    fireEvent.click(boxes()[1])
    fireEvent.click(boxes()[2])
    expect(picked()).toEqual(['0', '1', '2'])
    expect(boxes()[3].disabled).toBe(false)

    fireEvent.click(boxes()[3])
    expect(picked()).toEqual(['3'])
  })
})

describe('single-choice with a blank choice', () => {
  it('marks only the blank choice with data-choice-blank', () => {
    const election = makeProcess({
      questions: [
        {
          title: 'Q1',
          choices: [
            { title: 'A', value: 0 },
            { title: 'Blank', value: 1, blank: true },
          ],
        },
      ],
    })
    state.election = election
    const { container } = renderWithComponents(
      <QuestionsFormProvider>
        <ElectionQuestion question={election.questions[0]} index='0' />
      </QuestionsFormProvider>,
    )
    const marked = container.querySelectorAll('[data-choice-blank]')
    expect(marked).toHaveLength(1)
    expect(marked[0].textContent).toContain('Blank')
  })
})

describe('the fields against isQuestionAnswered', () => {
  const fourChoices = [
    { title: 'A', value: 0 },
    { title: 'B', value: 1 },
    { title: 'C', value: 2 },
    { title: 'D', value: 3 },
  ]

  it('a pick-slot question with a minimum of 0 is valid empty, which the rule does not call answered', async () => {
    const { isValid, answer, setAnswer, question } = renderFormQuestion(
      {
        title: 'Q1',
        type: 'multichoice',
        choices: threeChoices.choices,
        ballotProtocol: { maxCount: 3, maxValue: 5, uniqueValues: true },
      },
      { minChoices: 0, maxChoices: 3, uniqueChoices: true },
    )
    expect(tryInferQuestionBallotType(question)).toBe(BallotType.MultiChoice)
    expect(questionSelectionRange(question).min).toBe(0)
    expect(await isValid()).toBe(true)
    expect(isQuestionAnswered(question, answer())).toBe(false)
    setAnswer([''])
    expect(await isValid()).toBe(true)
    expect(isQuestionAnswered(question, answer())).toBe(false)
  })

  it('an approval question keeps accepting picks above its cap, which the rule refuses', async () => {
    const { boxes, isValid, answer, question } = renderFormQuestion(
      {
        title: 'Q1',
        metadata: { type: { name: 'approval' } },
        choices: fourChoices,
        ballotProtocol: { maxCount: 4, maxValue: 1, uniqueValues: false, maxTotalCost: 2 },
      },
      { minChoices: 1, maxChoices: 2, uniqueChoices: false },
    )
    expect(tryInferQuestionBallotType(question)).toBe(BallotType.Approval)
    expect(questionSelectionRange(question)).toEqual({ min: 1, max: 2 })
    fireEvent.click(boxes()[0])
    fireEvent.click(boxes()[1])
    fireEvent.click(boxes()[2])
    expect(await isValid()).toBe(true)
    expect(isQuestionAnswered(question, answer())).toBe(false)
  })

  it('an approval question keeps accepting the blank choice with another pick, which the rule refuses', async () => {
    const { boxes, picked, isValid, answer, question } = renderFormQuestion(
      {
        title: 'Q1',
        metadata: { type: { name: 'approval' } },
        choices: [...threeChoices.choices, { title: 'Blank', value: 3, blank: true }],
        ballotProtocol: { maxCount: 4, maxValue: 1, uniqueValues: false, maxTotalCost: 3 },
      },
      { minChoices: 1, maxChoices: 3, uniqueChoices: false },
    )
    expect(tryInferQuestionBallotType(question)).toBe(BallotType.Approval)
    fireEvent.click(boxes()[3])
    fireEvent.click(boxes()[0])
    expect(picked()).toEqual(['0', '3'])
    expect(await isValid()).toBe(true)
    expect(isQuestionAnswered(question, answer())).toBe(false)
  })

  it('a budget question accepts a radio pick, which the rule never answers', async () => {
    const { boxes, picked, isValid, answer, question } = renderFormQuestion({
      title: 'Q1',
      choices: threeChoices.choices,
      ballotProtocol: { maxCount: 3, maxValue: 0, costExponent: 1 },
    })
    expect(tryInferQuestionBallotType(question)).toBe(BallotType.Budget)
    fireEvent.click(boxes()[1])
    expect(picked()).toEqual(['1'])
    expect(await isValid()).toBe(true)
    expect(isQuestionAnswered(question, answer())).toBe(false)
  })

  it('a single-choice question left untouched is invalid, and so is the rule', async () => {
    const { isValid, answer, errorMessage, question } = renderFormQuestion({
      title: 'Q1',
      type: 'singlechoice',
      choices: threeChoices.choices,
    })
    expect(tryInferQuestionBallotType(question)).toBe(BallotType.SingleChoice)
    expect(await isValid()).toBe(false)
    expect(errorMessage()).toBe('This field is required')
    expect(isQuestionAnswered(question, answer())).toBe(false)
  })

  it('a single-choice question with a pick is valid, and so is the rule', async () => {
    const { boxes, isValid, answer, question } = renderFormQuestion({
      title: 'Q1',
      type: 'singlechoice',
      choices: threeChoices.choices,
    })
    fireEvent.click(boxes()[1])
    expect(await isValid()).toBe(true)
    expect(isQuestionAnswered(question, answer())).toBe(true)
  })

  it('agrees with the rule across a blank-question click sequence', async () => {
    const { boxes, isValid, answer, question } = renderFormQuestion(
      {
        title: 'Q1',
        type: 'multichoice',
        choices: [...fourChoices.slice(0, 3), { title: 'Blank', value: 3, blank: true }],
        ballotProtocol: { maxCount: 4, maxValue: 1, costExponent: 1, maxTotalCost: 3 },
      },
      { minChoices: 2, maxChoices: 3, uniqueChoices: false },
    )
    expect(tryInferQuestionBallotType(question)).toBe(BallotType.MultiChoice)
    expect(questionSelectionRange(question)).toEqual({ min: 2, max: 3 })
    // Ticks: the blank alone, a pick that drops it, then two more picks, then the blank again.
    const clicks = [3, 0, 1, 2, 3]
    const expected = [true, false, true, true, true]
    const verdicts: boolean[] = []
    for (const index of clicks) {
      fireEvent.click(boxes()[index])
      const valid = await isValid()
      expect(valid).toBe(isQuestionAnswered(question, answer()))
      verdicts.push(valid)
    }
    expect(verdicts).toEqual(expected)
  })
})
