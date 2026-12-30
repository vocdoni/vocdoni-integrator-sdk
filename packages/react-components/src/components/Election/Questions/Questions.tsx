import type { VotingProcessQuestion } from '@vocdoni/api-types'
import { ComponentPropsWithoutRef } from 'react'
import { useComponents } from '../../context/useComponents'
import { useReactComponentsLocalize } from '../../../i18n/localize'
import { useElection } from '@vocdoni/react-providers'
import { ElectionQuestion } from './Fields'
import { lockedQuestionNotice, QuestionsFormProvider, QuestionsFormProviderProps, useQuestionsForm } from './Form'
import { Voted } from './Voted'
import { CLOSED_REASONS } from './vote-error'

export type ElectionQuestionsFormProps = ComponentPropsWithoutRef<'div'> & {
  onInvalid?: (errors: unknown) => void
}

export type ElectionQuestionsProps = ElectionQuestionsFormProps & QuestionsFormProviderProps

export const ElectionQuestions = (props: ElectionQuestionsProps) => (
  <QuestionsFormProvider>
    <ElectionQuestionsForm {...props} />
  </QuestionsFormProvider>
)

export const ElectionQuestionsForm = ({ onInvalid, ...rest }: ElectionQuestionsFormProps) => {
  const { election } = useElection()
  const { ElectionQuestions: Slot } = useComponents()

  if (!election) return null

  return <Slot {...rest} form={<QuestionsFormContents onInvalid={onInvalid} />} />
}

const QuestionsFormContents = ({ onInvalid }: { onInvalid?: (errors: unknown) => void }) => {
  const { election, status, hasVoted, isAbleToVote, pendingVotes, voteStatus, voterQuestions, droppedQuestions } =
    useElection()
  const { QuestionsEmpty, QuestionsError } = useComponents()
  const t = useReactComponentsLocalize()
  const { fmethods, vote } = useQuestionsForm()
  const questions: VotingProcessQuestion[] | undefined = election?.questions

  if (hasVoted && !isAbleToVote) {
    return <Voted />
  }

  if (!questions || !questions.length) {
    return <QuestionsEmpty text={t('empty')} />
  }

  // Why the cast failed, set by the form's vote handler. Form-level rather
  // than per-field: the chain rejects the batch, not one answer. RHF clears
  // `root` errors when the form is submitted again, so a retry starts clean.
  const voteError = fmethods.formState.errors.root?.vote?.message
  // Answers the last cast skipped as not votable now: not counted, so the voter is told which.
  // Hidden while the vote error shows, which already says the vote failed.
  // A loose useElection mock may omit the field, hence the fallback.
  const checkOf = (id: string) => voterQuestions?.find((q) => q.questionId === id)
  const isOver = (id: string) => {
    const check = checkOf(id)
    return check?.votableNow === false && check.reason !== undefined && CLOSED_REASONS.includes(check.reason)
  }
  const dropped = new Map((droppedQuestions ?? []).map((d) => [d.questionId, d.reason]))
  const droppedNotices = voteError
    ? []
    : questions.flatMap((question, index) => {
        // A stored vote left out may still turn up on chain from an earlier relay.
        if (!dropped.has(question.id) || checkOf(question.id)?.hasVoted) return []
        const reason = dropped.get(question.id)
        const closed = reason !== undefined && CLOSED_REASONS.includes(reason)
        const key = closed ? 'errors.vote_dropped_question' : 'errors.vote_dropped_question_not_votable'
        return [
          <QuestionsError
            key={`dropped-${index}`}
            error={t(key, { number: index + 1 })}
            variant='form'
            data-question-id={question.id}
          />,
        ]
      })

  return (
    <form onSubmit={fmethods.handleSubmit((values) => vote(values), onInvalid)} id={`election-questions-${election!.id}`}>
      <Voted />
      {questions.map((question, index) => {
        // A question already voted, ineligible, signed (its stored tx is being
        // re-sent, or nothing in this tab can send it) or not open is read-only.
        const locked = lockedQuestionNotice(question.id, pendingVotes, voteStatus, {
          questionStatus: question.status,
          processStatus: status,
          voted: checkOf(question.id)?.hasVoted,
        })
        // A stored vote is never re-sent to a question the voter check reads as over.
        const notice = locked === 'vote.pending_resend' && isOver(question.id) ? 'vote.disabled.question_not_open' : locked
        return notice ? (
          <QuestionsError key={index} error={t(notice)} variant='field' data-question-id={question.id} />
        ) : (
          <ElectionQuestion key={index} index={index.toString()} question={question} />
        )
      })}
      {voteError ? <QuestionsError error={String(voteError)} variant='form' /> : null}
      {droppedNotices}
    </form>
  )
}
