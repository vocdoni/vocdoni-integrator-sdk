import { decodeQuestionResults, questionReservesAbstain, tryInferQuestionBallotType } from '@vocdoni/ballot'
import { questionsEndedAt, resolveEndDate } from '@vocdoni/api-client'
import { format } from 'date-fns'
import { ComponentPropsWithoutRef } from 'react'
import { resolveMedia, useResolveMediaUrl } from '../context/media'
import { useComponents } from '../context/useComponents'
import { useReactComponentsLocalize } from '../../i18n/localize'
import { useElection } from '@vocdoni/react-providers'
import { resolveTitle } from '../../election/normalized'
import { visibleChoices } from './Questions/visible-choices'

const formatPercent = (pct: number | null) => (pct ?? 0).toFixed(1) + '%'

export type ElectionResultsProps = ComponentPropsWithoutRef<'div'> & {
  forceRender?: boolean
}

export const ElectionResults = ({ forceRender, ...rest }: ElectionResultsProps) => {
  const { election, status, results } = useElection()
  const localize = useReactComponentsLocalize()
  const { ElectionResults: Slot } = useComponents()
  const resolveMediaUrl = useResolveMediaUrl()

  // A choice image's slot props: the resolved URL, or the pending flag while
  // the context's resolver reports it not ready.
  const choiceImage = (url: string | undefined) => {
    const media = resolveMedia(url, resolveMediaUrl)
    return media.pending ? { image: undefined, imagePending: true } : { image: media.src }
  }

  if (!election || status === 'CANCELED') return null

  // Results entries are keyed by question id — never pair by array position,
  // since the backend omits not-yet-published questions and guarantees no order.
  const resultsByQuestionId = new Map(
    (results?.questions ?? []).map((qResults) => [qResults.questionId, qResults])
  )

  // Secret-until-the-end: show placeholder if any question is still secret
  // and its results are not yet final.
  const blockingQuestions = forceRender
    ? []
    : election.questions.filter((q) => q.secretUntilTheEnd && !resultsByQuestionId.get(q.id)?.finalResults)
  const anySecretNotFinal = blockingQuestions.length > 0

  if (anySecretNotFinal) {
    // The process-level `endedAt` is omitted while any question is still open,
    // but the placeholder only waits on the secret questions: once they have all
    // ended, the latest of their own `endedAt` is when voting really stopped.
    const endDate = questionsEndedAt(blockingQuestions) ?? resolveEndDate(election)
    return (
      <Slot
        {...rest}
        secretText={localize('results.secret_until_the_end', {
          endDate: endDate ? format(endDate, localize('results.date_format')) : '',
        })}
      />
    )
  }

  const questions = election.questions.map((question) => {
    const title = localize('results.title', { title: resolveTitle(question.title) })

    // No derivable ballot type (e.g. a legacy election projected without one): the
    // results matrix cannot be read without knowing its layout, so list the choices
    // with no tally rather than guess one — or throw and take down every other question.
    if (tryInferQuestionBallotType(question) === undefined) {
      return {
        title,
        choices: visibleChoices(question.choices).map((choice) => ({
          title: resolveTitle(choice.title),
          votes: '',
          percent: '',
          ...choiceImage(choice.meta?.image?.default),
          ...(choice.blank === true ? { blank: true } : {}),
        })),
      }
    }

    const rawResults = resultsByQuestionId.get(question.id)?.results ?? []
    const decoded = decodeQuestionResults(question, rawResults)
    const choiceByValue = new Map(question.choices.map((choice) => [choice.value, choice]))
    // Copies of a blank group are not options: the decoder drops them, but an older ballot peer keeps
    // them as rows, so the blank's row and percentage count each copy and read low.
    const visible = visibleChoices(question.choices)
    const hiddenValues = new Set(question.choices.filter((choice) => !visible.includes(choice)).map((c) => c.value))

    return {
      title,
      choices: decoded
        // Same rule as ballot's isAbstainVisible, inlined while the ballot peer range
        // still admits releases without it.
        .filter((row) => row.choice !== 'abstain' || row.votes > 0 || questionReservesAbstain(question))
        .filter((row) => row.choice === 'abstain' || !hiddenValues.has(row.choice))
        .map((row) => {
          if (row.choice === 'abstain') {
            return {
              title: localize('vote.abstain'),
              votes: String(row.votes),
              percent: formatPercent(row.percentage),
              image: undefined,
            }
          }

          // Read from the creator's choice, not the decoded row, so ballot peers without
          // a blank flag still mark it.
          const choice = choiceByValue.get(row.choice)
          const image = choice?.meta?.image?.default

          return {
            title: choice ? resolveTitle(choice.title) : String(row.choice),
            votes: String(row.votes),
            percent: formatPercent(row.percentage),
            ...choiceImage(image),
            ...(choice?.blank === true ? { blank: true } : {}),
          }
        }),
    }
  })

  return <Slot {...rest} questions={questions} />
}
