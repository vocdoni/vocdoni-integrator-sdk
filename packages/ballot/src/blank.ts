import type { BallotProtocol, Choice } from '@vocdoni/api-types'
import { BallotType } from './types'
import { isPickSlotLayout, tryInferQuestionBallotType } from './infer'

/** The question fields blank checks read: the layout ones are optional, as on an election question. */
type BlankQuestion = {
  ballotProtocol?: BallotProtocol
  type?: string
  metadata?: Record<string, unknown>
  choices: Choice[]
}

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
 * none). The layout is the question's own, so a dense multichoice reads as approval.
 */
export function blankChoiceReason(question: BlankQuestion): string | undefined {
  return blankQuestionReason(question, questionLayout(question))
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

/**
 * The first blank-vote refusal across `questions`, or undefined. Shared by the election-level
 * encoder and validator so they judge alike. `layoutOf` gives the layout each question is
 * encoded under: the election's own for election-level callers.
 */
export function blankVoteRefusal(
  questions: BlankQuestion[],
  selections: number[][],
  layoutOf: (question: BlankQuestion) => BallotType | undefined
): { question: number; reason: string } | undefined {
  for (const [q, question] of questions.entries()) {
    const reason =
      blankQuestionReason(question, layoutOf(question)) ?? blankSelectionReason(question, selections[q] ?? [])
    if (reason) return { question: q, reason }
  }
  return undefined
}

/**
 * The layout a question's selections are encoded under. Dense multichoice encodes as
 * approval, so it reads as approval; pick-slot multichoice stays multichoice.
 */
function questionLayout(question: BlankQuestion): BallotType | undefined {
  const ballotType = tryInferQuestionBallotType(question)
  return ballotType === BallotType.MultiChoice && !isPickSlotLayout(question) ? BallotType.Approval : ballotType
}

function blankQuestionReason(question: { choices: Choice[] }, layout: BallotType | undefined): string | undefined {
  const blanks = question.choices.filter((choice) => choice.blank === true)
  if (blanks.length === 0) return undefined
  if (blanks.length > 1) return 'a question may have at most one blank choice'
  if (blanks[0].openValue) return 'a blank choice cannot also be the openValue choice'

  // Only single-choice and dense (approval) layouts give the blank field a plain 0/1 or
  // one-of-N meaning. Election-level MultiChoice is always pick-slot, as dense resolves to Approval.
  if (layout === BallotType.SingleChoice || layout === BallotType.Approval) return undefined
  if (layout === undefined) return 'the question type is unknown, so its blank choice cannot be encoded'
  const name = layout === BallotType.MultiChoice ? 'pick-slot multichoice' : layout
  return `a blank choice needs a single-choice or dense (approval/multichoice) question, not ${name}`
}
