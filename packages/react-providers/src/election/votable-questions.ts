import type { VotingProcessQuestion, VotingProcessResponse } from '@vocdoni/api-types'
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

type Gated = Pick<VotableQuestionsInput, 'election' | 'status' | 'voterLoaded' | 'isInCensus'>

// The process is ONGOING by the same gate vote() uses, and the voter's answer is known and in the census.
const isOpenToVoter = (voter: Gated): voter is Gated & { election: VotingProcessResponse } =>
  !!voter.election && voter.status === 'ONGOING' && voter.voterLoaded && voter.isInCensus

/** Ids, in process order, of the open questions that pass `keep`. */
const openIds = (
  election: VotingProcessResponse,
  now: Date,
  keep: (question: VotingProcessQuestion) => boolean,
): string[] =>
  election.questions
    .filter((question) => deriveQuestionState(question, election, now) === 'open' && keep(question))
    .map((question) => question.id)

/**
 * Ids, in process order, of the questions the voter can vote on now. Empty until `voterLoaded`, and `vote()`
 * rejects an empty `only`. `now` corrects only the scheduled end: the start follows `status`, read on the device clock.
 */
export function votableQuestionIds(voter: VotableQuestionsInput, now: Date = new Date()): string[] {
  const { zeroWeight, voterQuestions, voteStatus, pendingVotes } = voter
  if (!isOpenToVoter(voter) || zeroWeight) return []
  const voterById = new Map(voterQuestions.map((v) => [v.questionId, v]))
  return openIds(voter.election, now, (question) => {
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
}

/**
 * Ids, in process order, of the open questions whose stored vote failed and can be re-sent. Re-sent as stored,
 * so their entry in `encodedBallots` is ignored. Never overlaps {@link votableQuestionIds}.
 */
export function resendableQuestionIds(voter: VotableQuestionsInput, now: Date = new Date()): string[] {
  const { voterQuestions, voteStatus, pendingVotes } = voter
  if (!isOpenToVoter(voter)) return []
  const onChain = new Set(voterQuestions.filter((v) => v.hasVoted).map((v) => v.questionId))
  return openIds(
    voter.election,
    now,
    (question) => pendingVotes[question.id] && voteStatus[question.id] === 'failed' && !onChain.has(question.id),
  )
}

/** Shared by the hooks: the ids of `select` over the current election, stable while they do not change. */
function useQuestionIds(select: (voter: VotableQuestionsInput, now?: Date) => string[], now?: Date): string[] {
  const voter = useElection()
  // A caller that passes its own clock drives its own renders.
  useRerenderAt(now ? null : voter.election?.endDate, new Date())
  const ids = select(voter, now)
  const key = JSON.stringify(ids)
  return useMemo(() => JSON.parse(key) as string[], [key])
}

/**
 * {@link votableQuestionIds} over the current election, for `vote(…, { only })`. Empty until `voterLoaded`.
 * Re-renders at the scheduled end, unless `now` is passed. The array keeps its identity while the ids do not change.
 */
export function useVotableQuestionIds(now?: Date): string[] {
  return useQuestionIds(votableQuestionIds, now)
}

/**
 * {@link resendableQuestionIds} over the current election, for `vote(…, { only })`. Same timing as
 * {@link useVotableQuestionIds}.
 */
export function useResendableQuestionIds(now?: Date): string[] {
  return useQuestionIds(resendableQuestionIds, now)
}
