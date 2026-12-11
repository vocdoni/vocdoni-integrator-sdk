import { describe, it, expect } from 'vitest'
import type { Choice } from '@vocdoni/api-types'
import { blankChoice, blankChoiceGroup, blankChoiceReason, expandBlankSelection, isBlankSelection, withBlankGroup } from './blank'

const choice = (value: number, extra: Partial<Choice> = {}): Choice => ({
  title: { default: `C${value}` },
  value,
  ...extra,
})

const dense = {
  type: 'multichoice',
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

  it('is false for a repeated blank value, which is not the whole group once', () => {
    const group = { type: 'multichoice', choices: [choice(0), choice(1), choice(2, { blank: true }), choice(3, { blank: true })] }
    expect(isBlankSelection(group, [2, 2])).toBe(false)
    expect(isBlankSelection(group, [2, 3])).toBe(true)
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

  it('refuses a blank group larger than the question cap, named as a group', () => {
    const question = {
      type: 'multichoice',
      typeSetup: { maxChoices: 2, minChoices: 2, uniqueChoices: false },
      choices: [choice(0), choice(1), choice(2), choice(3, { blank: true }), choice(4, { blank: true }), choice(5, { blank: true })],
    }
    expect(blankChoiceReason(question)).toBe("the blank group of 3 exceeds the question's maxChoices (2)")
  })

  it('takes the cap from maxTotalCost when the ballot protocol sets it', () => {
    const question = {
      type: 'multichoice',
      ballotProtocol: { maxCount: 3, maxValue: 1, uniqueValues: false, costExponent: 1, costFromWeight: false, maxTotalCost: 1, maxVoteOverwrites: 0 },
      typeSetup: { maxChoices: 4, minChoices: 2, uniqueChoices: false },
      choices: [choice(0), choice(1), choice(2, { blank: true }), choice(3, { blank: true })],
    }
    expect(blankChoiceReason(question)).toBe("the blank group of 2 exceeds the question's maxChoices (1)")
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

describe('blankChoiceGroup', () => {
  it('is no group when no choice is blank', () => {
    expect(blankChoiceGroup([choice(0), choice(1)])).toEqual({ start: -1, size: 0, ok: true })
  })

  it('reads a trailing run of blanks as one group', () => {
    const choices = [choice(0), choice(1), choice(2, { blank: true }), choice(3, { blank: true })]
    expect(blankChoiceGroup(choices)).toEqual({ start: 2, size: 2, ok: true })
  })

  it('is not ok when a blank sits before a non-blank choice', () => {
    const choices = [choice(0), choice(1, { blank: true }), choice(2)]
    expect(blankChoiceGroup(choices)).toEqual({ start: 3, size: 0, ok: false })
  })
})

describe('withBlankGroup', () => {
  const real = [choice(0), choice(1), choice(2)]
  const blank = choice(3, { blank: true })

  it('keeps one blank for K = 1', () => {
    expect(withBlankGroup([...real, blank], 1)).toEqual([...real, blank])
  })

  it('appends K - 1 copies with the next values for K = 2 and 3', () => {
    expect(withBlankGroup([...real, blank], 2)).toEqual([...real, blank, { title: blank.title, value: 4, blank: true }])
    expect(withBlankGroup([...real, blank], 3).map((c) => c.value)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('takes the top value from the first blank when it is above the real choices', () => {
    const choices = [choice(0), choice(5, { blank: true })]
    expect(withBlankGroup(choices, 2).map((c) => c.value)).toEqual([0, 5, 6])
  })

  it('does not turn a copy into NaN when a choice has no value', () => {
    const valueless = { title: { default: 'Blank' }, blank: true } as unknown as Choice
    const copies = withBlankGroup([choice(0), choice(1), valueless], 2)
    expect(copies[3].value).toBe(2)
  })

  it('is idempotent on its own output', () => {
    const once = withBlankGroup([...real, blank], 3)
    expect(withBlankGroup(once, 3)).toEqual(once)
  })

  it('shrinks and grows the group to the new size', () => {
    const grown = withBlankGroup(withBlankGroup([...real, blank], 3), 2)
    expect(grown.map((c) => c.value)).toEqual([0, 1, 2, 3, 4])
    expect(withBlankGroup(grown, 3).map((c) => c.value)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('throws when the blanks are not one group at the end', () => {
    const choices = [choice(0), choice(1, { blank: true }), choice(2)]
    expect(() => withBlankGroup(choices, 2)).toThrow('blank choices must be one group at the end of the list')
  })

  it('returns a copy when there is no blank', () => {
    const copy = withBlankGroup(real, 2)
    expect(copy).toEqual(real)
    expect(copy).not.toBe(real)
  })
})

describe('blank group selections', () => {
  const group = {
    type: 'multichoice',
    choices: [choice(0), choice(1), choice(2), choice(3, { blank: true }), choice(4, { blank: true })],
  }

  it('treats any subset of the group blanks as a blank vote', () => {
    expect(isBlankSelection(group, [3])).toBe(true)
    expect(isBlankSelection(group, [3, 4])).toBe(true)
    expect(isBlankSelection(group, [0, 3])).toBe(false)
  })

  it('expands a blank vote to every blank value, and leaves other selections alone', () => {
    expect(expandBlankSelection(group, [4])).toEqual([3, 4])
    expect(expandBlankSelection(group, [0, 1])).toEqual([0, 1])
  })

  it('is a valid blank question', () => {
    expect(blankChoiceReason(group)).toBeUndefined()
  })

  it('refuses a blank in the group that is also openValue', () => {
    const question = {
      type: 'multichoice',
      choices: [choice(0), choice(1), choice(2, { blank: true }), choice(3, { blank: true, openValue: true })],
    }
    expect(blankChoiceReason(question)).toMatch(/openValue/)
  })
})

describe('blankChoiceReason with several blanks', () => {
  it('refuses blanks that are not one trailing run on a dense question', () => {
    const question = {
      type: 'multichoice',
      choices: [choice(0), choice(1, { blank: true }), choice(2), choice(3, { blank: true })],
    }
    expect(blankChoiceReason(question)).toBe('blank choices must be one group at the end of the list')
  })

  it('refuses a trailing run of blanks on a pick-slot multichoice question', () => {
    const question = {
      type: 'multichoice',
      ballotProtocol: { maxCount: 2, maxValue: 4, uniqueValues: true, costExponent: 0, costFromWeight: false, maxTotalCost: 0, maxVoteOverwrites: 0 },
      choices: [choice(0), choice(1), choice(2, { blank: true }), choice(3, { blank: true })],
    }
    expect(blankChoiceReason(question)).toMatch(/at most one blank choice/)
  })
})

describe('withBlankGroup copies', () => {
  it('carry the first blank fields but no openValue or meta', () => {
    const first = choice(2, { blank: true, openValue: false, meta: { description: 'Blank' } })
    const [, , copy] = withBlankGroup([choice(0), first], 2)
    expect(copy).toEqual({ title: first.title, value: 3, blank: true })
  })
})
