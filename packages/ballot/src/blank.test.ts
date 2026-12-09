import { describe, it, expect } from 'vitest'
import type { Choice } from '@vocdoni/api-types'
import { blankChoice, blankChoiceReason, isBlankSelection } from './blank'

const choice = (value: number, extra: Partial<Choice> = {}): Choice => ({
  title: { default: `C${value}` },
  value,
  ...extra,
})

const dense = {
  type: 'multichoice',
  typeSetup: { maxChoices: 3, minChoices: 2, uniqueChoices: false },
  choices: [choice(0), choice(1), choice(2), choice(3, { blank: true })],
}

const single = {
  type: 'singlechoice',
  choices: [choice(0), choice(1, { blank: true }), choice(2)],
}

describe('blankChoice', () => {
  it('returns the explicit blank choice', () => {
    expect(blankChoice(dense)?.value).toBe(3)
  })

  it('returns undefined when no choice is blank', () => {
    expect(blankChoice({ choices: [choice(0), choice(1)] })).toBeUndefined()
  })
})

describe('isBlankSelection', () => {
  it('is true only for exactly the blank value', () => {
    expect(isBlankSelection(dense, [3])).toBe(true)
  })

  it('is false for the blank value combined with another pick', () => {
    expect(isBlankSelection(dense, [0, 3])).toBe(false)
  })

  it('is false for a non-blank pick, an empty selection, or a question without a blank', () => {
    expect(isBlankSelection(dense, [1])).toBe(false)
    expect(isBlankSelection(dense, [])).toBe(false)
    expect(isBlankSelection({ choices: [choice(0)] }, [0])).toBe(false)
  })
})

describe('blankChoiceReason', () => {
  it('is undefined for a question without a blank choice', () => {
    expect(blankChoiceReason({ type: 'multichoice', choices: [choice(0), choice(1)] })).toBeUndefined()
  })

  it('is undefined for single-choice and dense multichoice', () => {
    expect(blankChoiceReason(single)).toBeUndefined()
    expect(blankChoiceReason(dense)).toBeUndefined()
  })

  it('refuses more than one blank choice', () => {
    const question = { type: 'singlechoice', choices: [choice(0, { blank: true }), choice(1, { blank: true })] }
    expect(blankChoiceReason(question)).toMatch(/at most one blank choice/)
  })

  it('refuses a blank choice that is also the openValue choice', () => {
    const question = { type: 'singlechoice', choices: [choice(0), choice(1, { blank: true, openValue: true })] }
    expect(blankChoiceReason(question)).toMatch(/openValue/)
  })

  it('refuses pick-slot multichoice', () => {
    const question = {
      type: 'multichoice',
      ballotProtocol: { maxCount: 2, maxValue: 4, uniqueValues: true, costExponent: 0, costFromWeight: false, maxTotalCost: 0, maxVoteOverwrites: 0 },
      choices: [choice(0), choice(1), choice(2), choice(3, { blank: true })],
    }
    expect(blankChoiceReason(question)).toMatch(/pick-slot multichoice/)
  })

  it('is undefined for approval, which encodes as the same dense 0/1 vector', () => {
    expect(blankChoiceReason({ metadata: { type: { name: 'approval' } }, choices: [choice(0), choice(1, { blank: true })] })).toBeUndefined()
  })

  it('refuses ranked', () => {
    const question = { metadata: { type: { name: 'ranked' } }, choices: [choice(0), choice(1, { blank: true })] }
    expect(blankChoiceReason(question)).toMatch(/not ranked/)
  })

  it('refuses budget and quadratic', () => {
    const budget = {
      ballotProtocol: { maxCount: 2, maxValue: 0, uniqueValues: false, costExponent: 1, costFromWeight: false, maxTotalCost: 10, maxVoteOverwrites: 0 },
      choices: [choice(0), choice(1, { blank: true })],
    }
    expect(blankChoiceReason({ ...budget, type: 'budget-based' })).toMatch(/not budget/)
    const quadratic = { ...budget, ballotProtocol: { ...budget.ballotProtocol, costExponent: 2 } }
    expect(blankChoiceReason(quadratic)).toMatch(/not quadratic/)
  })

  it('refuses a blank choice on a question whose type cannot be inferred', () => {
    expect(blankChoiceReason({ choices: [choice(0), choice(1, { blank: true })] })).toMatch(/type is unknown/)
  })
})
