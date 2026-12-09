import type { BallotProtocol, Choice } from '@vocdoni/api-types'
import { BallotType } from './types'
import { isPickSlotLayout, tryInferQuestionBallotType } from './infer'

/** The question's explicit blank-vote choice, or undefined when it has none. */
export function blankChoice(question: { choices: Choice[] }): Choice | undefined {
  return question.choices.find((choice) => choice.blank === true)
}

/**
 * True when `selections` is exactly the blank choice and nothing else. A blank vote is a
 * real vote, so callers skip the minChoices check for it.
 */
export function isBlankSelection(question: { choices: Choice[] }, selections: number[]): boolean {
  const blank = blankChoice(question)
  return blank !== undefined && selections.length === 1 && selections[0] === blank.value
}

/**
 * Why a question's blank choice cannot be encoded, or undefined when it can (or there is
 * none). Only single-choice and dense multichoice give the blank field a plain 0/1 or
 * one-of-N meaning; every other layout would count it as something else.
 */
export function blankChoiceReason(question: {
  ballotProtocol?: BallotProtocol
  type?: string
  metadata?: Record<string, unknown>
  choices: Choice[]
}): string | undefined {
  const blanks = question.choices.filter((choice) => choice.blank === true)
  if (blanks.length === 0) return undefined
  if (blanks.length > 1) return 'a question may have at most one blank choice'
  if (blanks[0].openValue) return 'a blank choice cannot also be the openValue choice'

  const ballotType = tryInferQuestionBallotType(question)
  if (ballotType === undefined) return 'the question type is unknown, so its blank choice cannot be encoded'
  if (ballotType === BallotType.SingleChoice) return undefined
  if (ballotType === BallotType.MultiChoice && !isPickSlotLayout(question)) return undefined

  const layout = ballotType === BallotType.MultiChoice ? 'pick-slot multichoice' : ballotType
  return `a blank choice needs a single-choice or dense multichoice question, not ${layout}`
}

/**
 * Why `selections` cannot be a blank vote because they mix the blank choice with another
 * pick, or undefined. The chain records what a ballot holds, so a blank plus any other
 * pick would count as a vote for that pick too.
 */
export function blankSelectionReason(question: { choices: Choice[] }, selections: number[]): string | undefined {
  const blank = blankChoice(question)
  if (blank !== undefined && selections.length > 1 && selections.includes(blank.value)) {
    return 'a blank vote cannot be combined with other selections'
  }
  return undefined
}
