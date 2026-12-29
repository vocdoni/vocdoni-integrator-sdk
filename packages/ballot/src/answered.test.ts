import { describe, it, expect } from 'vitest'
import type { BallotProtocol, Choice } from '@vocdoni/api-types'
import { isQuestionAnswered } from './answered'
import { questionSelectionRange } from './abstain'
import { tryInferQuestionBallotType } from './infer'
import { BallotType } from './types'

const choice = (value: number, extra: Partial<Choice> = {}): Choice => ({
  title: { default: `C${value}` },
  value,
  ...extra,
})

const bp = (overrides: Partial<BallotProtocol> = {}): BallotProtocol => ({
  maxCount: 1,
  maxValue: 1,
  maxVoteOverwrites: 0,
  maxTotalCost: 0,
  costExponent: 1,
  uniqueValues: false,
  costFromWeight: false,
  ...overrides,
})

type Question = Parameters<typeof isQuestionAnswered>[0]

/** Asserts the inferred type a fixture is meant to have, so a wrong fixture fails here, not below. */
const expectType = (question: Question, type: string | undefined) => {
  expect(tryInferQuestionBallotType(question)).toBe(type)
}

describe('isQuestionAnswered: single choice', () => {
  const single: Question = {
    type: 'singlechoice',
    choices: [choice(0), choice(1), choice(2)],
  }
  const withBlank: Question = {
    type: 'singlechoice',
    choices: [choice(0), choice(1), choice(2, { blank: true })],
  }

  it('is answered by a value picked', () => {
    expectType(single, BallotType.SingleChoice)
    expect(isQuestionAnswered(single, '1')).toBe(true)
    expect(isQuestionAnswered(single, '0')).toBe(true)
  })

  it('is not answered without a value', () => {
    expect(isQuestionAnswered(single, undefined)).toBe(false)
    expect(isQuestionAnswered(single, '')).toBe(false)
    expect(isQuestionAnswered(single, [])).toBe(false)
  })

  it('is not answered by an array, even a one-entry one', () => {
    expect(isQuestionAnswered(single, ['1'])).toBe(false)
  })

  it('is answered by the blank choice picked', () => {
    expectType(withBlank, BallotType.SingleChoice)
    expect(isQuestionAnswered(withBlank, '2')).toBe(true)
    expect(isQuestionAnswered(withBlank, '')).toBe(false)
  })
})

describe('isQuestionAnswered: dense multichoice (min 2, max 3)', () => {
  const dense = (choices: Choice[]): Question => ({
    type: 'multichoice',
    choices,
    ballotProtocol: bp({ maxCount: 4, maxValue: 1, maxTotalCost: 3 }),
    typeSetup: { minChoices: 2, maxChoices: 3, uniqueChoices: false },
  })
  const plain = dense([choice(0), choice(1), choice(2), choice(3)])
  const withBlank = dense([choice(0), choice(1), choice(2), choice(3, { blank: true })])

  it('is answered within the range', () => {
    expectType(plain, BallotType.MultiChoice)
    expect(questionSelectionRange(plain)).toEqual({ min: 2, max: 3 })
    expect(isQuestionAnswered(plain, ['0', '1'])).toBe(true)
    expect(isQuestionAnswered(plain, ['0', '1', '2'])).toBe(true)
  })

  it('is not answered below the minimum or above the maximum', () => {
    expect(isQuestionAnswered(plain, ['0'])).toBe(false)
    expect(isQuestionAnswered(plain, [])).toBe(false)
    expect(isQuestionAnswered(plain, ['0', '1', '2', '3'])).toBe(false)
  })

  it('ignores empty entries when counting picks', () => {
    expect(isQuestionAnswered(plain, ['', '0'])).toBe(false)
    expect(isQuestionAnswered(plain, ['', '0', '1'])).toBe(true)
  })

  it('is not answered by a string', () => {
    expect(isQuestionAnswered(plain, '0')).toBe(false)
    expect(isQuestionAnswered(plain, '')).toBe(false)
  })

  it('is answered by a blank choice alone, below the minimum', () => {
    expectType(withBlank, BallotType.MultiChoice)
    expect(isQuestionAnswered(withBlank, ['3'])).toBe(true)
  })

  it('is not answered by a blank choice mixed with another pick', () => {
    expect(isQuestionAnswered(withBlank, ['0', '3'])).toBe(false)
    expect(isQuestionAnswered(withBlank, ['0', '1', '3'])).toBe(false)
  })

  it('is answered by one value of a blank group of two', () => {
    const group = dense([choice(0), choice(1), choice(2), choice(3, { blank: true }), choice(4, { blank: true })])
    expectType(group, BallotType.MultiChoice)
    expect(isQuestionAnswered(group, ['3'])).toBe(true)
    expect(isQuestionAnswered(group, ['3', '4'])).toBe(true)
    expect(isQuestionAnswered(group, ['0', '4'])).toBe(false)
  })
})

describe('isQuestionAnswered: approval (min 2, max 3)', () => {
  const approval = (choices: Choice[]): Question => ({
    metadata: { type: { name: 'approval' } },
    choices,
    ballotProtocol: bp({ maxCount: 4, maxValue: 1, maxTotalCost: 3 }),
    typeSetup: { minChoices: 2, maxChoices: 3, uniqueChoices: false },
  })
  const plain = approval([choice(0), choice(1), choice(2), choice(3)])
  const withBlank = approval([choice(0), choice(1), choice(2), choice(3, { blank: true })])

  it('is answered within the range', () => {
    expectType(plain, BallotType.Approval)
    expect(questionSelectionRange(plain)).toEqual({ min: 2, max: 3 })
    expect(isQuestionAnswered(plain, ['0', '1'])).toBe(true)
    expect(isQuestionAnswered(plain, ['0', '1', '2'])).toBe(true)
  })

  it('is not answered below the minimum or above the maximum', () => {
    expect(isQuestionAnswered(plain, ['0'])).toBe(false)
    expect(isQuestionAnswered(plain, [])).toBe(false)
    expect(isQuestionAnswered(plain, ['0', '1', '2', '3'])).toBe(false)
  })

  it('is answered by a blank choice alone, below the minimum', () => {
    expectType(withBlank, BallotType.Approval)
    expect(isQuestionAnswered(withBlank, ['3'])).toBe(true)
  })

  it('is not answered by a blank choice mixed with another pick', () => {
    expect(isQuestionAnswered(withBlank, ['0', '3'])).toBe(false)
  })
})

describe('isQuestionAnswered: pick-slot multichoice', () => {
  // Three slots over three choices, with maxValue 5: the abstain headroom is reserved.
  const pickSlot = (
    choices: Choice[],
    typeSetup: Question['typeSetup'] = { minChoices: 1, maxChoices: 3, uniqueChoices: true }
  ): Question => ({
    type: 'multichoice',
    choices,
    ballotProtocol: bp({ maxCount: 3, maxValue: 5, uniqueValues: true }),
    typeSetup,
  })
  const plain = pickSlot([choice(0), choice(1), choice(2)])
  const withBlank = pickSlot([choice(0), choice(1), choice(2), choice(3, { blank: true })])

  it('is answered within the range', () => {
    expectType(plain, BallotType.MultiChoice)
    expect(questionSelectionRange(plain)).toEqual({ min: 1, max: 3 })
    expect(isQuestionAnswered(plain, ['0'])).toBe(true)
    expect(isQuestionAnswered(plain, ['0', '2'])).toBe(true)
  })

  it('is not answered when empty, even with abstain headroom and a minimum of 0', () => {
    expect(isQuestionAnswered(plain, [])).toBe(false)
    const optional = pickSlot([choice(0), choice(1), choice(2)], { minChoices: 0, maxChoices: 3, uniqueChoices: true })
    expect(questionSelectionRange(optional).min).toBe(0)
    expect(isQuestionAnswered(optional, [])).toBe(false)
    expect(isQuestionAnswered(optional, ['0'])).toBe(true)
  })

  it('is not answered above the maximum', () => {
    expect(isQuestionAnswered(plain, ['0', '1', '2', '0'])).toBe(false)
  })

  it('is answered by a blank choice alone, which the layout refuses to encode', () => {
    expectType(withBlank, BallotType.MultiChoice)
    expect(isQuestionAnswered(withBlank, ['3'])).toBe(true)
    expect(isQuestionAnswered(withBlank, ['0', '3'])).toBe(false)
  })
})

describe('isQuestionAnswered: ranked', () => {
  // One field per option, ranks 0..n-1, no repeats; declared by name, as the backend stores it.
  const ranked: Question = {
    type: '',
    metadata: { type: { name: 'ranked' } },
    choices: [choice(0), choice(1), choice(2)],
    ballotProtocol: bp({ maxCount: 3, maxValue: 2, uniqueValues: true, costExponent: 1 }),
  }

  it('is answered once every position is filled', () => {
    expectType(ranked, BallotType.Ranked)
    expect(isQuestionAnswered(ranked, ['2', '0', '1'])).toBe(true)
  })

  it('is not answered with an unfilled position', () => {
    expect(isQuestionAnswered(ranked, ['2', '', '1'])).toBe(false)
    expect(isQuestionAnswered(ranked, ['2', '0'])).toBe(false)
    expect(isQuestionAnswered(ranked, ['', '', ''])).toBe(false)
  })

  it('is answered with a repeated value, which the encoder refuses later', () => {
    expect(isQuestionAnswered(ranked, ['1', '1', '2'])).toBe(true)
  })

  it('is not answered by a string', () => {
    expect(isQuestionAnswered(ranked, '2')).toBe(false)
  })

  describe('with a blank choice', () => {
    // Four fields: the blank option takes a rank like any other, so the blank is not special here.
    const rankedBlank: Question = {
      type: '',
      metadata: { type: { name: 'ranked' } },
      choices: [choice(0), choice(1), choice(2), choice(3, { blank: true })],
      ballotProtocol: bp({ maxCount: 4, maxValue: 3, uniqueValues: true, costExponent: 1 }),
    }

    it('is not answered by the blank choice alone', () => {
      expectType(rankedBlank, BallotType.Ranked)
      expect(isQuestionAnswered(rankedBlank, ['', '', '3'])).toBe(false)
    })

    it('is answered once every position is filled, the blank one included', () => {
      expect(isQuestionAnswered(rankedBlank, ['3', '0', '1', '2'])).toBe(true)
      expect(isQuestionAnswered(rankedBlank, ['0', '1', '2', ''])).toBe(false)
    })
  })
})

describe('isQuestionAnswered: types with no answer rule', () => {
  const budget: Question = {
    type: '',
    choices: [choice(0), choice(1)],
    ballotProtocol: bp({ maxCount: 2, maxValue: 0, costExponent: 1 }),
  }
  const quadratic: Question = {
    type: '',
    choices: [choice(0), choice(1)],
    ballotProtocol: bp({ maxCount: 2, maxValue: 0, costExponent: 2 }),
  }
  const untyped: Question = { choices: [choice(0), choice(1)] }

  it('never answers a budget question, even with a value', () => {
    expectType(budget, BallotType.Budget)
    expect(isQuestionAnswered(budget, '1')).toBe(false)
    expect(isQuestionAnswered(budget, ['1'])).toBe(false)
  })

  it('never answers a quadratic question, even with a value', () => {
    expectType(quadratic, BallotType.Quadratic)
    expect(isQuestionAnswered(quadratic, '1')).toBe(false)
    expect(isQuestionAnswered(quadratic, ['1'])).toBe(false)
  })

  it('never answers a question whose type cannot be inferred', () => {
    expectType(untyped, undefined)
    expect(isQuestionAnswered(untyped, '0')).toBe(false)
    expect(isQuestionAnswered(untyped, ['0', '1'])).toBe(false)
  })

  describe('with a blank choice', () => {
    const blankChoices = [choice(0), choice(1), choice(2, { blank: true })]
    const budgetBlank: Question = { ...budget, choices: blankChoices }
    const quadraticBlank: Question = { ...quadratic, choices: blankChoices }
    const untypedBlank: Question = { choices: blankChoices }

    it('never answers a budget question with its blank value picked', () => {
      expectType(budgetBlank, BallotType.Budget)
      expect(isQuestionAnswered(budgetBlank, '2')).toBe(false)
      expect(isQuestionAnswered(budgetBlank, ['2'])).toBe(false)
    })

    it('never answers a quadratic question with its blank value picked', () => {
      expectType(quadraticBlank, BallotType.Quadratic)
      expect(isQuestionAnswered(quadraticBlank, '2')).toBe(false)
      expect(isQuestionAnswered(quadraticBlank, ['2'])).toBe(false)
    })

    it('never answers an untyped question with its blank value picked', () => {
      expectType(untypedBlank, undefined)
      expect(isQuestionAnswered(untypedBlank, '2')).toBe(false)
      expect(isQuestionAnswered(untypedBlank, ['2'])).toBe(false)
    })
  })
})

describe('isQuestionAnswered: empty answers', () => {
  const questions: Question[] = [
    { type: 'singlechoice', choices: [choice(0)] },
    { type: 'multichoice', choices: [choice(0), choice(1)], ballotProtocol: bp({ maxCount: 2, maxValue: 1 }) },
    {
      metadata: { type: { name: 'ranked' } },
      choices: [choice(0), choice(1)],
      ballotProtocol: bp({ maxCount: 2, maxValue: 1, uniqueValues: true }),
    },
  ]

  it('is false for undefined, an empty string and an empty array, for every type', () => {
    for (const question of questions) {
      expect(isQuestionAnswered(question, undefined)).toBe(false)
      expect(isQuestionAnswered(question, '')).toBe(false)
      expect(isQuestionAnswered(question, [])).toBe(false)
      expect(isQuestionAnswered(question, ['', ''])).toBe(false)
    }
  })
})
