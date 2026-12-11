import type { BallotProtocol, Choice } from '@vocdoni/api-types'
import { BallotType } from './types'
import { isPickSlotLayout, tryInferQuestionBallotType } from './infer'

/** The question fields blank checks read: the layout ones are optional, as on an election question. */
type BlankQuestion = {
  ballotProtocol?: BallotProtocol
  type?: string
  metadata?: Record<string, unknown>
  typeSetup?: { maxChoices?: number }
  choices: Choice[]
}

/** The question's explicit blank-vote choice, or undefined when it has none. */
export function blankChoice(question: { choices: Choice[] }): Choice | undefined {
  return question.choices.find((choice) => choice.blank === true)
}

/**
 * The trailing run of blank choices, which is one group when the question has several
 * blanks. `ok` is false when a blank sits before a non-blank choice, and then `start` and
 * `size` still describe the trailing run (size 0 when there is none).
 */
export function blankChoiceGroup(choices: Choice[]): { start: number; size: number; ok: boolean } {
  if (!choices.some((choice) => choice.blank === true)) return { start: -1, size: 0, ok: true }
  let start = choices.length
  while (start > 0 && choices[start - 1].blank === true) start--
  const ok = choices.slice(0, start).every((choice) => choice.blank !== true)
  return { start, size: choices.length - start, ok }
}

/**
 * Lay a blank group out for `size` fields: the first blank stays and `size - 1` copies follow
 * with the next values. Decoded results hide the copies; hiding them from voters is up to the UI.
 */
export function withBlankGroup(choices: Choice[], size: number): Choice[] {
  const { start, ok } = blankChoiceGroup(choices)
  if (!ok) throw new Error('blank choices must be one group at the end of the list')
  if (start === -1) return [...choices]

  const first = choices[start]
  const top = Math.max(first.value ?? 0, ...choices.slice(0, start).map((choice) => choice.value ?? 0))
  const { openValue: _openValue, meta: _meta, ...template } = first
  const copies: Choice[] = []
  for (let i = 1; i < size; i++) {
    copies.push({ ...template, value: top + i, blank: true })
  }
  return [...choices.slice(0, start + 1), ...copies]
}

/**
 * True when `selections` is only blank choices' values, each once. A blank vote is a real vote, so
 * callers skip the minChoices check for it.
 */
export function isBlankSelection(question: { choices: Choice[] }, selections: number[]): boolean {
  const blanks = blankValues(question)
  const distinct = new Set(selections).size === selections.length
  return selections.length > 0 && distinct && selections.every((value) => blanks.includes(value))
}

/**
 * The selections with a blank vote expanded to every blank choice's value, so a group sets all
 * its fields. Other selections pass through unchanged.
 */
export function expandBlankSelection(question: { choices: Choice[] }, selections: number[]): number[] {
  return isBlankSelection(question, selections) ? blankValues(question) : selections
}

function blankValues(question: { choices: Choice[] }): number[] {
  return question.choices.filter((choice) => choice.blank === true).map((choice) => choice.value)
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
  const blanks = blankValues(question)
  const hasBlank = selections.some((value) => blanks.includes(value))
  const hasOther = selections.some((value) => !blanks.includes(value))
  return hasBlank && hasOther ? 'a blank vote must be the blank choice alone' : undefined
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

function blankQuestionReason(question: BlankQuestion, layout: BallotType | undefined): string | undefined {
  const blanks = question.choices.filter((choice) => choice.blank === true)
  if (blanks.length === 0) return undefined
  if (blanks.some((choice) => choice.openValue)) return 'a blank choice cannot also be the openValue choice'
  // A blank group is only a dense 0/1 field per copy, so it needs the approval layout and a trailing run.
  if (blanks.length > 1) {
    if (layout !== BallotType.Approval) return 'a question may have at most one blank choice'
    const group = blankChoiceGroup(question.choices)
    if (!group.ok) return 'blank choices must be one group at the end of the list'
    // A blank vote sets every field of the group, so the group must fit the cap a ballot is held to.
    const cap = question.ballotProtocol?.maxTotalCost || question.typeSetup?.maxChoices
    if (cap && group.size > cap) return `the blank group of ${group.size} exceeds the question's maxChoices (${cap})`
    return undefined
  }

  // Only single-choice and dense (approval) layouts give the blank field a plain 0/1 or
  // one-of-N meaning. Election-level MultiChoice is always pick-slot, as dense resolves to Approval.
  if (layout === BallotType.SingleChoice || layout === BallotType.Approval) return undefined
  if (layout === undefined) return 'the question type is unknown, so its blank choice cannot be encoded'
  const name = layout === BallotType.MultiChoice ? 'pick-slot multichoice' : layout
  return `a blank choice needs a single-choice or dense (approval/multichoice) question, not ${name}`
}
