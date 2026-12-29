import { deriveQuestionState } from '@vocdoni/api-client'
import { useMemo } from 'react'
import { useElection, type ElectionContextValue, type QuestionVoteStatus } from './ElectionProvider'

export type VotableQuestionsInput = Pick<
  ElectionContextValue,
  'election' | 'status' | 'voterLoaded' | 'isInCensus' | 'zeroWeight' | 'voterQuestions' | 'voteStatus' | 'pendingVotes'
>

// A question in one of these states already has a vote of this voter, or one that is being sent.
const SETTLED: ReadonlySet<QuestionVoteStatus> = new Set<QuestionVoteStatus>([
  'submitting',
  'confirming',
  'confirmed',
  'unconfirmed',
  'signed',
  'ineligible',
])

/**
 * Ids, in process order, of the questions this voter can vote on right now. Empty until `voterLoaded`,
 * since the voter's answer is not known before. `vote()` rejects an empty `only`. `now` defaults to the
 * current time; pass server time when the clock may be off.
 */
export function votableQuestionIds(voter: VotableQuestionsInput, now: Date = new Date()): string[] {
  const { election, status, voterLoaded, isInCensus, zeroWeight, voterQuestions, voteStatus, pendingVotes } = voter
  // The start date and the server's end are not in deriveQuestionState, so the process status gates here, as in vote().
  if (!election || status !== 'ONGOING' || !voterLoaded || !isInCensus || zeroWeight) return []
  return election.questions
    .filter((question) => {
      if (deriveQuestionState(question, election, now) !== 'open') return false
      // A pending question is re-sent with its stored tx, never signed again.
      if (pendingVotes[question.id]) return false
      // voteStatus does not say `confirmed` for a vote recovered on connect; the check does.
      if (voterQuestions.some((v) => v.questionId === question.id && v.hasVoted)) return false
      const state = voteStatus[question.id]
      return !(state && SETTLED.has(state))
    })
    .map((question) => question.id)
}

/**
 * {@link votableQuestionIds} over the current election, for `vote(…, { only })`. Empty until `voterLoaded`.
 * The array keeps its identity while the ids do not change.
 */
export function useVotableQuestionIds(now?: Date): string[] {
  const ids = votableQuestionIds(useElection(), now)
  const key = JSON.stringify(ids)
  return useMemo(() => JSON.parse(key) as string[], [key])
}
