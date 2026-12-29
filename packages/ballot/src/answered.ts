import { questionSelectionRange } from './abstain'
import { blankSelectionReason, isBlankSelection } from './blank'
import { tryInferQuestionBallotType } from './infer'
import { BallotType } from './types'

/**
 * Whether `answer` is a complete answer to `question` under its ballot type. It judges
 * completeness only: `encodeQuestionSelections` still decides whether the answer can be cast.
 */
export function isQuestionAnswered(
  question: Parameters<typeof questionSelectionRange>[0],
  answer: string | string[] | undefined
): boolean {
  const ballotType = tryInferQuestionBallotType(question)
  if (ballotType === BallotType.SingleChoice) return typeof answer === 'string' && answer !== ''
  if (!Array.isArray(answer)) return false

  const picks = answer.filter((entry) => entry !== '' && entry != null)
  if (ballotType === BallotType.Ranked) return picks.length === question.choices.length
  if (ballotType !== BallotType.MultiChoice && ballotType !== BallotType.Approval) return false

  const values = picks.map((entry) => parseInt(entry, 10))
  // A blank vote is complete alone under any minimum, and mixed with other picks it is not.
  if (isBlankSelection(question, values)) return true
  if (blankSelectionReason(question, values)) return false

  const { min, max } = questionSelectionRange(question)
  return picks.length >= Math.max(min, 1) && picks.length <= max
}
