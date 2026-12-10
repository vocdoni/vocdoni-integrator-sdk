import { describe, it, expect } from 'vitest'
import type { Choice } from '@vocdoni/api-types'
import { blankChoice, blankChoiceReason, blankChoices, blankSelectionReason, isBlankSelection } from './blank'

const choice = (value: number, extra: Partial<Choice> = {}): Choice => ({
  title: { default: `C${value}` },
  value,
  ...extra,
})

// A dense multichoice with a blank group of two, as the backend expands K = max(minChoices, 1).
const dense = {
  type: 'multichoice',
  choices: [choice(0), choice(1), choice(2), choice(3, { blank: true }), choice(4, { blank: true })],
}

const single = {
  type: 'singlechoice',
  choices: [choice(0), choice(2), choice(1, { blank: true })],
}

describe('blankChoices and blankChoice', () => {
  it('returns every blank choice in order', () => {
    expect(blankChoices(dense).map((c) => c.value)).toEqual([3, 4])
  })

  it('returns the first blank choice as the visible one', () => {
    expect(blankChoice(dense)?.value).toBe(3)
  })

  it('returns no blank choices, and no visible one, when none is blank', () => {
    expect(blankChoices({ choices: [choice(0), choice(1)] })).toEqual([])
    expect(blankChoice({ choices: [choice(0), choice(1)] })).toBeUndefined()
  })
})

describe('isBlankSelection', () => {
  it('is true for the visible blank alone', () => {
    expect(isBlankSelection(dense, [3])).toBe(true)
  })

  it('is true for any or all of the blank group', () => {
    expect(isBlankSelection(dense, [4])).toBe(true)
    expect(isBlankSelection(dense, [3, 4])).toBe(true)
  })

  it('is false for a blank value combined with another pick', () => {
    expect(isBlankSelection(dense, [0, 3])).toBe(false)
  })

  it('is false for a non-blank pick, an empty selection, or a question without a blank', () => {
    expect(isBlankSelection(dense, [1])).toBe(false)
    expect(isBlankSelection(dense, [])).toBe(false)
    expect(isBlankSelection({ choices: [choice(0)] }, [0])).toBe(false)
  })
})

describe('blankSelectionReason', () => {
  it('refuses a blank value mixed with another pick', () => {
    expect(blankSelectionReason(dense, [0, 3])).toMatch(/a blank vote must be the blank choice alone/)
  })

  it('accepts any selection of the blank group alone', () => {
    expect(blankSelectionReason(dense, [3, 4])).toBeUndefined()
    expect(blankSelectionReason(dense, [1, 2])).toBeUndefined()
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

  it('accepts a dense multichoice with a blank group of any size', () => {
    const question = { type: 'multichoice', choices: [choice(0), choice(1), choice(2, { blank: true }), choice(3, { blank: true }), choice(4, { blank: true })] }
    expect(blankChoiceReason(question)).toBeUndefined()
  })

  it('refuses a blank choice that is not in a trailing contiguous group', () => {
    const middle = { type: 'multichoice', choices: [choice(0), choice(1, { blank: true }), choice(2)] }
    expect(blankChoiceReason(middle)).toMatch(/trailing contiguous group/)
    const gapped = { type: 'multichoice', choices: [choice(0, { blank: true }), choice(1), choice(2, { blank: true })] }
    expect(blankChoiceReason(gapped)).toMatch(/trailing contiguous group/)
  })

  it('refuses two blank choices on single-choice', () => {
    const question = { type: 'singlechoice', choices: [choice(0), choice(1, { blank: true }), choice(2, { blank: true })] }
    expect(blankChoiceReason(question)).toMatch(/single-choice question has exactly one blank choice/)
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
