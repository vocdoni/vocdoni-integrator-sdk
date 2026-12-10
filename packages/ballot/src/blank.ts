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

/**
 * The question's blank-vote choices, in order. A dense multichoice carries a group of them:
 * the first is the visible one, the rest are hidden copies the backend adds so a blank vote
 * marks every field it costs (see {@link blankChoice}).
 */
export function blankChoices(question: { choices: Choice[] }): Choice[] {
  return question.choices.filter((choice) => choice.blank === true)
}

/** The question's visible blank-vote choice (the first of its group), or undefined when it has none. */
export function blankChoice(question: { choices: Choice[] }): Choice | undefined {
  return blankChoices(question)[0]
}

/**
 * True when `selections` are only blank values: the visible blank alone, or any of the group,
 * and nothing else. A blank vote is a real vote, so callers skip the minChoices check for it.
 */
export function isBlankSelection(question: { choices: Choice[] }, selections: number[]): boolean {
  const values = blankChoices(question).map((choice) => choice.value)
  return selections.length > 0 && selections.every((value) => values.includes(value))
}

/**
 * Why a question's blank choices cannot be encoded, or undefined when they can (or there are
 * none). The layout is the question's own, so a dense multichoice reads as approval.
 */
export function blankChoiceReason(question: BlankQuestion): string | undefined {
  return blankQuestionReason(question, questionLayout(question))
}

/**
 * Why `selections` cannot be a blank vote because they mix a blank value with another pick,
 * or undefined. The chain records what a ballot holds, so a blank plus any other pick would
 * count as a vote for that pick too.
 */
export function blankSelectionReason(question: { choices: Choice[] }, selections: number[]): string | undefined {
  const values = blankChoices(question).map((choice) => choice.value)
  const hasBlank = selections.some((value) => values.includes(value))
  const hasOther = selections.some((value) => !values.includes(value))
  if (hasBlank && hasOther) {
    return 'a blank vote must be the blank choice alone'
  }
  return undefined
}

/**
 * The first blank-vote refusal across `questions`, or undefined. Shared by the election-level
 * encoder and validator so they judge alike; `layout` is the election's inferred ballot type.
 */
export function blankVoteRefusal(
  questions: BlankQuestion[],
  selections: number[][],
  layout: BallotType
): { question: number; reason: string } | undefined {
  for (const [q, question] of questions.entries()) {
    const reason = blankQuestionReason(question, layout) ?? blankSelectionReason(question, selections[q] ?? [])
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
  const blanks = blankChoices(question)
  if (blanks.length === 0) return undefined
  if (blanks.some((choice) => choice.openValue)) return 'a blank choice cannot also be the openValue choice'
  // The group sits at the end, so the backend's expansion and a read's echo of it line up.
  const tail = question.choices.slice(question.choices.length - blanks.length)
  if (!tail.every((choice) => choice.blank === true)) {
    return 'blank choices must be a trailing contiguous group, at the end of the choices'
  }
  if (layout === BallotType.SingleChoice && blanks.length > 1) {
    return 'a single-choice question has exactly one blank choice'
  }

  // Only single-choice and dense (approval) layouts give the blank field a plain 0/1 or
  // one-of-N meaning. Election-level MultiChoice is always pick-slot, as dense resolves to Approval.
  if (layout === BallotType.SingleChoice || layout === BallotType.Approval) return undefined
  if (layout === undefined) return 'the question type is unknown, so its blank choice cannot be encoded'
  const name = layout === BallotType.MultiChoice ? 'pick-slot multichoice' : layout
  return `a blank choice needs a single-choice or dense (approval/multichoice) question, not ${name}`
}
