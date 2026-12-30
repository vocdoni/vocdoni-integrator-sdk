import type { ProcessQuestionStatus, VotingProcessQuestion, VotingProcessResponse } from '@vocdoni/api-types'
import { deriveQuestionState } from '@vocdoni/api-client'
import { useMemo } from 'react'
import { useElection, type ElectionContextValue, type QuestionVoteStatus } from './ElectionProvider'
import { useRerenderAt } from './use-rerender-at'

export type VotableQuestionsInput = Pick<
  ElectionContextValue,
  | 'election'
  | 'status'
  | 'voterLoaded'
  | 'isInCensus'
  | 'zeroWeight'
  | 'voterQuestions'
  | 'voteStatus'
  | 'pendingVotes'
  | 'voting'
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

// The check can know a question is over before the process read does. With `canVote: false`, `closed` is the
// whole process past its end date: `status` covers it, and an extended date undoes it. Other reasons may change too.
const isOverByCheck = (entry: ProcessQuestionStatus | undefined): boolean =>
  entry?.votableNow === false && entry.canVote !== false && (entry.reason === 'closed' || entry.reason === 'canceled')

type Gated = Pick<VotableQuestionsInput, 'election' | 'status' | 'voterLoaded' | 'isInCensus'>

// The process is ONGOING by the same gate vote() uses, and the voter's answer is known and in the census.
const isOpenToVoter = (voter: Gated): voter is Gated & { election: VotingProcessResponse } =>
  !!voter.election && voter.status === 'ONGOING' && voter.voterLoaded && voter.isInCensus

/** The open questions of `election` that pass `keep`, in process order. */
const openQuestions = (
  election: VotingProcessResponse,
  now: Date,
  keep: (question: VotingProcessQuestion) => boolean,
): VotingProcessQuestion[] =>
  election.questions.filter((question) => deriveQuestionState(question, election, now) === 'open' && keep(question))

// A secret question whose keys are not published yet: vote() refuses the whole call while one is in it.
const awaitsKeys = (question: VotingProcessQuestion): boolean =>
  !!question.secretUntilTheEnd && !question.encryptionKeys?.length

/**
 * The open questions this voter may cast now, keys aside. votableQuestionIds and awaitingKeysQuestionIds
 * split this list, so they never overlap.
 */
const castableQuestions = (voter: VotableQuestionsInput, now: Date): VotingProcessQuestion[] => {
  const { zeroWeight, voterQuestions, voteStatus, pendingVotes } = voter
  if (!isOpenToVoter(voter) || zeroWeight) return []
  const voterById = new Map(voterQuestions.map((v) => [v.questionId, v]))
  return openQuestions(voter.election, now, (question) => {
    // A pending question is re-sent with its stored tx, never signed again.
    if (pendingVotes[question.id]) return false
    // voteStatus does not say `confirmed` for a vote recovered on connect; the check does.
    const entry = voterById.get(question.id)
    if (entry?.hasVoted || entry?.canVote === false || isOverByCheck(entry)) return false
    const state = voteStatus[question.id]
    return !(state && SETTLED.has(state))
  })
}

/**
 * Ids, in process order, of the questions the voter can vote on now. Empty until `voterLoaded`, and `vote()`
 * rejects an empty `only`. `now` corrects only the scheduled end: the start follows `status`, read on the device clock.
 */
export function votableQuestionIds(voter: VotableQuestionsInput, now: Date = new Date()): string[] {
  return castableQuestions(voter, now)
    .filter((question) => !awaitsKeys(question))
    .map((question) => question.id)
}

/**
 * Ids, in process order, of the questions that would be votable but for their unpublished encryption keys.
 * Empty when nothing waits on keys; the keykeepers publish them asynchronously.
 */
export function awaitingKeysQuestionIds(voter: VotableQuestionsInput, now: Date = new Date()): string[] {
  return castableQuestions(voter, now)
    .filter(awaitsKeys)
    .map((question) => question.id)
}

/**
 * Ids, in process order, of the open questions with a stored vote that is not on chain and not being sent.
 * Re-sent as stored, so their entry in `encodedBallots` is ignored. Never overlaps {@link votableQuestionIds}.
 */
export function resendableQuestionIds(voter: VotableQuestionsInput, now: Date = new Date()): string[] {
  const { voterQuestions, pendingVotes, voting } = voter
  if (!isOpenToVoter(voter) || voting) return []
  const done = new Set(voterQuestions.filter((v) => v.hasVoted || isOverByCheck(v)).map((v) => v.questionId))
  return openQuestions(voter.election, now, (question) => !!pendingVotes[question.id] && !done.has(question.id)).map(
    (question) => question.id,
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
 * {@link awaitingKeysQuestionIds} over the current election. Same timing as {@link useVotableQuestionIds}.
 */
export function useAwaitingKeysQuestionIds(now?: Date): string[] {
  return useQuestionIds(awaitingKeysQuestionIds, now)
}

/**
 * {@link resendableQuestionIds} over the current election, for `vote(…, { only })`. Same timing as
 * {@link useVotableQuestionIds}.
 */
export function useResendableQuestionIds(now?: Date): string[] {
  return useQuestionIds(resendableQuestionIds, now)
}
