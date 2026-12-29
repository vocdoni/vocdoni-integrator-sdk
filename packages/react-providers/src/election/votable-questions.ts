import { deriveQuestionState } from '@vocdoni/api-client'
import { useMemo } from 'react'
import { useElection, type ElectionContextValue, type QuestionVoteStatus } from './ElectionProvider'
import { useRerenderAt } from './use-rerender-at'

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
 * Ids, in process order, of the questions the voter can vote on now. Empty until `voterLoaded`, and `vote()`
 * rejects an empty `only`. `now` corrects only the scheduled end: the start follows `status`, read on the device clock.
 */
export function votableQuestionIds(voter: VotableQuestionsInput, now: Date = new Date()): string[] {
  const { election, status, voterLoaded, isInCensus, zeroWeight, voterQuestions, voteStatus, pendingVotes } = voter
  // The start date and the server's end are not in deriveQuestionState, so the process status gates here, as in vote().
  if (!election || status !== 'ONGOING' || !voterLoaded || !isInCensus || zeroWeight) return []
  const voterById = new Map(voterQuestions.map((v) => [v.questionId, v]))
  return election.questions
    .filter((question) => {
      if (deriveQuestionState(question, election, now) !== 'open') return false
      // A pending question is re-sent with its stored tx, never signed again.
      if (pendingVotes[question.id]) return false
      // voteStatus does not say `confirmed` for a vote recovered on connect; the check does.
      const entry = voterById.get(question.id)
      if (entry?.hasVoted || entry?.canVote === false) return false
      // vote() rejects the whole call over a secret question whose keys are not published yet.
      if (question.secretUntilTheEnd && !question.encryptionKeys?.length) return false
      const state = voteStatus[question.id]
      return !(state && SETTLED.has(state))
    })
    .map((question) => question.id)
}

/**
 * {@link votableQuestionIds} over the current election, for `vote(…, { only })`. Empty until `voterLoaded`.
 * Re-renders at the scheduled end, unless `now` is passed. The array keeps its identity while the ids do not change.
 */
export function useVotableQuestionIds(now?: Date): string[] {
  const voter = useElection()
  // A caller that passes its own clock drives its own renders.
  useRerenderAt(now ? null : voter.election?.endDate, new Date())
  const ids = votableQuestionIds(voter, now)
  const key = JSON.stringify(ids)
  return useMemo(() => JSON.parse(key) as string[], [key])
}
