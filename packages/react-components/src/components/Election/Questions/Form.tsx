import type { ProcessQuestionStatus, VotingProcessQuestion, VotingProcessResponse } from '@vocdoni/api-types'
import { encodeQuestionSelections, hasUncastableChoices, tryInferQuestionBallotType } from '@vocdoni/ballot'
import {
  BaseSyntheticEvent,
  createContext,
  PropsWithChildren,
  ReactElement,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { FieldValues, FormProvider, useForm, UseFormReturn } from 'react-hook-form'
import { EnsureConfirmProvider } from '../../../confirm/ConfirmProvider'
import { useConfirm } from '../../../confirm/useConfirm'
import { useReactComponentsLocalize } from '../../../i18n/localize'
import { useElection, type VoteCallOptions } from '@vocdoni/react-providers'
import { QuestionsConfirmation } from './Confirmation'
import {
  CLOSED_STATUSES,
  describeVoteError,
  voteErrorCode,
  voteErrorFailures,
  type VoteErrorCode,
  type VoteErrorTranslate,
  type VoteFormError,
} from './vote-error'

/**
 * The i18n key of the notice that replaces a question's fields, or undefined
 * when the voter can still answer it. Pass `open` (the question's and the
 * process's status) to also lock a question that is not open while the process
 * is (or is between questions, PROCESS_UNKNOWN): `vote()` only signs open
 * questions, so an answer to it would be dropped.
 * Pass `voted` (the voter state's `hasVoted`) to lock a question cast in an
 * earlier session, which this session's `voteStatus` never reads as confirmed.
 * An `ineligible` status locks the question for good: the voter is not in its subset.
 */
export const lockedQuestionNotice = (
  questionId: string,
  pendingVotes: Record<string, true> | undefined,
  voteStatus: Record<string, string> | undefined,
  open?: { questionStatus?: string; processStatus?: string | null; voted?: boolean },
): string | undefined => {
  const status = voteStatus?.[questionId]
  if (status === 'confirmed' || open?.voted) return 'vote.disabled.question_voted'
  if (status === 'ineligible') return 'vote.disabled.question_ineligible'
  // Before the pending check: a stored tx is only re-sent while its question is open.
  // PROCESS_UNKNOWN is a mixed process with none ONGOING (e.g. between two questions).
  const live = open?.processStatus === 'ONGOING' || open?.processStatus === 'PROCESS_UNKNOWN'
  // A raw wire READY is a live question; no status at all cannot be read as closed.
  const questionStatus = open?.questionStatus === 'READY' ? 'ONGOING' : open?.questionStatus
  if (live && questionStatus !== undefined && questionStatus !== 'ONGOING') return 'vote.disabled.question_not_open'
  if (pendingVotes?.[questionId]) return 'vote.pending_resend'
  if (status === 'unconfirmed') return 'vote.disabled.unconfirmed'
  if (status === 'signed') return 'vote.disabled.signed'
  return undefined
}

// Whether the question's layout refuses its own blank choice, judged by encoding the blank alone.
const refusesBlankChoice = (question: VotingProcessQuestion): boolean => {
  const blank = question.choices.find((choice) => choice.blank === true)
  if (blank === undefined) return false
  try {
    encodeQuestionSelections(question, [blank.value])
    return false
  } catch {
    return true
  }
}

// The ballot only: a background read changes the process's other fields on every poll.
// Sorted keys, so the same content serialised in another order gives the same string.
const ballotSignature = (election: VotingProcessResponse): string =>
  JSON.stringify(
    {
      id: election.id,
      questions: (election.questions ?? []).map((q) => ({
        id: q.id,
        title: q.title,
        description: q.description,
        type: q.type,
        typeSetup: q.typeSetup,
        ballotProtocol: q.ballotProtocol,
        metadata: q.metadata,
        choices: q.choices,
      })),
    },
    (_key, value: unknown) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
      const record = value as Record<string, unknown>
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]))
    }
  )

/** Recorded on chain: this session's status says so, or a later read of the voter's questions does. */
const isRecorded = (
  questionId: string,
  voteStatus: Record<string, string> | undefined,
  voterQuestions: ProcessQuestionStatus[] | undefined
) =>
  voteStatus?.[questionId] === 'confirmed' ||
  voterQuestions?.some((q) => q.questionId === questionId && q.hasVoted) === true

/** The questions a shown vote error waits on, and those seen not open since it was shown. */
type PendingVote = { questionIds: string[]; code: VoteErrorCode; notOpen: string[] }

const OPEN_STATUSES: string[] = ['ONGOING', 'READY']
// Codes that say the questions were not open: one of them reopening means the error is out of date.
const NOT_OPEN_CODES: VoteErrorCode[] = ['no_open_question', 'closed', 'not_votable']

/**
 * Whether a shown vote error no longer says what is left to cast, and the questions seen not open so far.
 * ONGOING right after the failure does not clear a not-open code: the backend may still refuse the vote.
 */
const staleVoteError = (
  pending: PendingVote,
  questions: VotingProcessQuestion[],
  voteStatus: Record<string, string> | undefined,
  voterQuestions: ProcessQuestionStatus[] | undefined
): { stale: boolean; notOpen: string[] } => {
  const statusOf = (id: string): string | undefined => questions.find((q) => q.id === id)?.status
  const seenNotOpen = pending.questionIds.filter((id) => {
    const status = statusOf(id)
    return status !== undefined && !OPEN_STATUSES.includes(status)
  })
  const notOpen = [...new Set([...pending.notOpen, ...seenNotOpen])]
  const recorded = pending.questionIds.filter((id) => isRecorded(id, voteStatus, voterQuestions))
  const open = pending.questionIds.filter((id) => !recorded.includes(id))
  // Cannot be voted on any more: ineligible, or closed for good (a pause may still end).
  const gone = (id: string) => voteStatus?.[id] === 'ineligible' || CLOSED_STATUSES.includes(statusOf(id) ?? '')
  const reopened =
    NOT_OPEN_CODES.includes(pending.code) && notOpen.some((id) => OPEN_STATUSES.includes(statusOf(id) ?? ''))
  const stale = open.length === 0 || (recorded.length > 0 && open.every(gone)) || reopened
  return { stale, notOpen }
}

/** The `root.vote` error of a ballot that changed under the voter during the confirmation. */
const ballotChangedError = (t: VoteErrorTranslate): VoteFormError => ({
  type: 'vote',
  message: t('errors.vote_ballot_changed'),
  code: 'ballot_changed',
  error: new Error('the ballot changed while the vote was being confirmed'),
  failed: [],
})

// Set by hand, an error on a field that never mounted is never re-validated, and blocks every submit.
const dropUnmountedErrors = (fmethods: UseFormReturn<any>, questions: VotingProcessQuestion[]) =>
  questions.forEach((_question, index) => {
    const name = index.toString()
    const error = fmethods.getFieldState(name).error
    if (error && (error.type === 'unsupported' || error.type === 'encode') && error.ref === undefined) {
      fmethods.clearErrors(name)
    }
  })

// Layout, so a reset lands before the paint that would show the old answers.
// Server rendering has no layout effects, so it falls back to a passive one.
const useBallotEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export type QuestionsFormContextState = {
  fmethods: UseFormReturn<any>
  /** Casts the form's answers. `options.only` casts just those question ids; the rest are not encoded.
   *  The event type keeps `handleSubmit(vote)` compiling: an event carries no `only`. */
  vote: (values: FieldValues, options?: VoteCallOptions | BaseSyntheticEvent) => Promise<string | false | void>
}

const QuestionsFormContext = createContext<QuestionsFormContextState | undefined>(undefined)

export const useQuestionsForm = () => {
  const context = useContext(QuestionsFormContext)
  if (!context) {
    throw new Error('useQuestionsForm must be used within a QuestionsFormProvider')
  }
  return context
}

export type QuestionsFormProviderProps = {}

// Mounts its own ConfirmProvider when the app doesn't provide one, so the
// vote-confirmation dialog works out of the box.
export const QuestionsFormProvider = (props: PropsWithChildren<QuestionsFormProviderProps>) => (
  <EnsureConfirmProvider>
    <QuestionsFormProviderInner {...props} />
  </EnsureConfirmProvider>
)

const QuestionsFormProviderInner = ({ children }: PropsWithChildren<QuestionsFormProviderProps>) => {
  const fmethods = useForm()
  const confirmState = useConfirm()
  const { confirm } = confirmState
  const {
    election,
    status,
    vote: baseVote,
    pendingVotes,
    voteStatus,
    voterQuestions,
    authToken,
    challengePending,
    voterChanges,
  } = useElection()
  const t = useReactComponentsLocalize()
  const ballotKey = useMemo(() => (election ? ballotSignature(election) : undefined), [election])
  // The process and ballot the form's values belong to.
  const formBallot = useRef<{ id: string; key?: string } | undefined>(undefined)
  // What the shown vote error is about, until it no longer holds.
  const pendingVote = useRef<PendingVote | undefined>(undefined)
  // The session the form's values were typed under, and how many sessions have ended since the mount.
  const formVoter = useRef<{ token?: string | null; pending: boolean; voterChanges?: number; ended: number }>({
    pending: false,
    ended: 0,
  })
  // The ended count as of this render: a submit validated under an earlier session casts nothing.
  const [session, setSession] = useState(0)
  // The provider's latest state: a cancel must see the prompt open now, not the one of an old render.
  const latestConfirm = useRef(confirmState)
  latestConfirm.current = confirmState
  // This form's own prompt: a shared ConfirmProvider may show another one over it.
  const ownPrompt = useRef<ReactElement | undefined>(undefined)

  const vote = async (values: FieldValues, options?: VoteCallOptions | BaseSyntheticEvent) => {
    // Validated under a voter who has since left: its answers are not the next voter's to confirm or cast.
    if (formVoter.current.ended !== session) return false
    // Outside handleSubmit nothing else clears the last cast's error.
    fmethods.clearErrors('root.vote')
    pendingVote.current = undefined
    if (!election) {
      console.warn('vote attempt with no valid election defined')
      return false
    }

    // A copy: the caller's array must not change between the confirmation and the cast.
    const given = options && 'only' in options ? options.only : undefined
    const only = Array.isArray(given) ? [...given] : given
    // A programming error, not the voter's: refuse before the confirmation, with the provider's text.
    if (
      only !== undefined &&
      (!Array.isArray(only) || only.length === 0 || !only.every((id) => election.questions.some((q) => q.id === id)))
    ) {
      throw new Error("`only` must be a non-empty array of this process's question ids")
    }

    // A locked question renders no fields; the provider ignores its ballot
    // (a pending one re-sends its stored tx, the others are never signed).
    // A question outside `only` is not cast either, so it is handled the same way.
    const notices = election.questions.map((question) =>
      lockedQuestionNotice(question.id, pendingVotes, voteStatus, {
        questionStatus: question.status,
        processStatus: status,
        voted: isRecorded(question.id, voteStatus, voterQuestions),
      })
    )
    const locked = election.questions.flatMap((question, index) =>
      (only !== undefined && !only.includes(question.id)) || notices[index] ? [index] : []
    )
    // The questions this cast sends: in `only` (or all), and not locked or locked only by a pending re-send.
    const sent = election.questions.flatMap((question, index) => {
      const inScope = only === undefined || only.includes(question.id)
      return inScope && (!locked.includes(index) || notices[index] === 'vote.pending_resend') ? [question.id] : []
    })

    // A question with no derivable ballot type has no encoding, so no ballot including it
    // can be built. The default field (UnsupportedQuestion) already fails validation, so
    // this only fires for a custom slot that never mounted it. Refuse before asking the
    // voter to confirm a vote that cannot be cast, not after. Locked questions are
    // skipped: they mount no field to show the error, and their ballot is ignored.
    const unsupported = election.questions.flatMap((question, index) =>
      tryInferQuestionBallotType(question) === undefined && !locked.includes(index) ? [index] : []
    )
    if (unsupported.length) {
      for (const index of unsupported) {
        fmethods.setError(index.toString(), { type: 'unsupported', message: t('errors.question_unsupported') })
      }
      return false
    }

    // Every question locked (e.g. a pending re-send): nothing to summarize, so submit straight away.
    const allLocked = locked.length === election.questions.length
    if (!allLocked) {
      const prompt = <QuestionsConfirmation election={election} answers={values} skip={locked} />
      ownPrompt.current = prompt
      const confirmed = await confirm(prompt).finally(() => {
        if (ownPrompt.current === prompt) ownPrompt.current = undefined
      })
      if (!confirmed) return false
    }
    // The voter who submitted is gone: these answers are not the next one's to cast, nor to be told about.
    if (formVoter.current.ended !== session) return false
    // The ballot changed during the confirmation: the answers were reset under the voter, so say so.
    if (formBallot.current?.key !== ballotKey) {
      if (formBallot.current?.id === election.id) fmethods.setError('root.vote', ballotChangedError(t))
      return false
    }

    // Build per-question raw selections from the form values. NaN entries are dropped:
    // a ranked question's array is the ordering padded with '' (parseInt('') is NaN),
    // and forwarded NaN would reach rankedOrderToScores as "NaN is not a choice value"
    // instead of the accurate "every option must be ranked". No-op for other types.
    const selections = election.questions.map((_q, index) => {
      const raw = values[index.toString()]
      if (Array.isArray(raw)) {
        return raw.map((value) => parseInt(value, 10)).filter((value) => Number.isFinite(value))
      }
      if (raw === undefined || raw === '') return []
      return [parseInt(raw, 10)]
    })

    // Encode each question's ballot using its own ballot protocol. Encoding throws
    // rather than produce a ballot the chain would accept and silently drop at tally
    // (unsatisfiable config, out-of-range value, repeated unique pick) — mark the
    // offending question invalid and abort, instead of letting the rejection escape
    // handleSubmit as an unhandled promise on a vote that was never going to count.
    const encodedBallots: number[][] = []
    for (const [index, question] of election.questions.entries()) {
      if (locked.includes(index)) {
        encodedBallots.push([])
        continue
      }
      try {
        // encodeQuestionSelections, not encodeQuestionBallot: a ranked question's form
        // value is the voter's ordering; the wire transposition and its highest-is-best
        // orientation live in the ballot package, not in a per-type branch here.
        encodedBallots.push(encodeQuestionSelections(question, selections[index] ?? []))
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        // Two very different failures land here and only one of them is the voter's to
        // act on. "Too many selections" they can fix. A question that published an
        // option nobody can record is a defect in the election, fixable only before
        // publish, and the encoder explains it in the creator's terms — maxValue,
        // voteCount, the scrutinizer. Rendering that verbatim in a ballot field asks
        // someone to act on something they have no power over, on a form that offered
        // them the option in the first place. Keep the detail for whoever is debugging.
        // A blank choice the question's layout cannot encode is the same creator defect.
        const unvotable = hasUncastableChoices(question) || refusesBlankChoice(question)
        if (unvotable) {
          console.error(`question ${index} publishes a choice no voter can cast: ${detail}`)
        }
        fmethods.setError(index.toString(), {
          type: 'encode',
          message: unvotable ? t('errors.question_not_votable') : detail,
        })
        return false
      }
    }

    // Reserved `memo.{index}` form fields become per-question vote memos
    // (free-text notes, e.g. an open "Other" answer) — register one as
    // `memo.0`, `memo.1`, … in the form slot to collect them. ⚠️ Memos ride
    // the vote envelope in cleartext, even on secret elections.
    const memos = election.questions.map((_q, i) => {
      if (locked.includes(i)) return undefined
      const raw = (values.memo as Record<string, unknown> | undefined)?.[i.toString()]
      return typeof raw === 'string' && raw !== '' ? raw : undefined
    })

    // Report a failed cast where the voter can see it: an escaping rejection
    // leaves `handleSubmit`'s promise rejected with nobody awaiting it, so the
    // vote vanishes silently (integrator-sdk#53). Same shape as the encode branch.
    try {
      const anyMemo = memos.some((m) => m !== undefined)
      // Without `only`, the call keeps its one- or two-argument shape, which callers' tests assert.
      if (only !== undefined) return await baseVote(encodedBallots, anyMemo ? memos : undefined, { only })
      return anyMemo ? await baseVote(encodedBallots, memos) : await baseVote(encodedBallots)
    } catch (error) {
      // Built apart so the excess-property check does not apply; every key is written, so none
      // of an earlier cast's `failed` or `code` outlives it.
      const formError: VoteFormError = {
        type: 'vote',
        message: describeVoteError(error, t),
        code: voteErrorCode(error),
        error,
        failed: voteErrorFailures(error),
      }
      // The form has moved on to another process or voter: this cast's failure is not its to show.
      if (formBallot.current?.id !== election.id || formVoter.current.ended !== session) return false
      fmethods.setError('root.vote', formError)
      // The provider may complete these questions by itself, which would leave the error stale.
      // Those already recorded when the cast failed are not waited on.
      const scope = only ?? election.questions.map((q) => q.id)
      const named = formError.failed.length ? formError.failed.map((f) => f.questionId) : sent.length ? sent : scope
      const questionIds = named.filter((id) => !isRecorded(id, voteStatus, voterQuestions))
      pendingVote.current = questionIds.length ? { questionIds, code: formError.code, notOpen: [] } : undefined
      return false
    }
  }

  // The provider may confirm a failed question by itself: its error then no longer says what is left.
  useEffect(() => {
    const pending = pendingVote.current
    if (!pending || pending.code === 'already_voted') return
    const { stale, notOpen } = staleVoteError(pending, election?.questions ?? [], voteStatus, voterQuestions)
    pending.notOpen = notOpen
    if (!stale) return
    pendingVote.current = undefined
    fmethods.clearErrors('root.vote')
  })

  const syncBallot = () => {
    if (!election?.questions) return
    if (ballotKey === formBallot.current?.key) {
      dropUnmountedErrors(fmethods, election.questions)
      return
    }
    const replacing = formBallot.current !== undefined
    formBallot.current = { id: election.id, key: ballotKey }
    pendingVote.current = undefined

    // A mounted uncontrolled memo input keeps its DOM text unless the reset names its path.
    // The first ballot keeps the memo defaults; a replaced one blanks them.
    const memo = fmethods.getValues('memo')
    fmethods.reset({
      ...election.questions.reduce((acc, _question, index) => ({ ...acc, [index]: '' }), {}),
      ...(memo !== undefined && {
        memo: replacing ? Object.fromEntries(Object.keys(memo).map((key) => [key, ''])) : memo,
      }),
    })
  }

  // Ends the session for this form: its own open prompt is closed, and a vote from the ended session casts
  // nothing.
  const endSession = () => {
    formVoter.current.ended += 1
    setSession(formVoter.current.ended)
    const { prompt, isOpen, cancel } = latestConfirm.current
    if (ownPrompt.current !== undefined && prompt === ownPrompt.current && isOpen) cancel?.()
  }

  // Unmounting ends the session too: an app that drops the form at logout must not keep its prompt open.
  // Not when its own prompt unmounts the form: an app may show that prompt in place of the form.
  useEffect(
    () => () => {
      const { prompt, isOpen } = latestConfirm.current
      const openingOwnPrompt = ownPrompt.current !== undefined && !(prompt === ownPrompt.current && isOpen)
      if (!openingOwnPrompt) endSession()
    },
    []
  )

  // A session that ends (logout, another login over it, or a 2FA code abandoned) leaves a form the next
  // voter must not see. Answers picked with no session are kept: they belong to whoever signs in next.
  useBallotEffect(() => {
    const previous = formVoter.current
    const tokenEnded = !!previous.token && previous.token !== authToken
    const challengeEnded = previous.pending && !challengePending && !authToken
    const voterChanged =
      voterChanges !== undefined && previous.voterChanges !== undefined && voterChanges !== previous.voterChanges
    formVoter.current = { ...previous, token: authToken, pending: !!challengePending, voterChanges }
    if (!tokenEnded && !challengeEnded && !voterChanged) return
    endSession()
    if (formBallot.current === undefined) return
    // Without its key the ballot reads as replaced, now or when the election is back.
    formBallot.current = { id: formBallot.current.id }
    syncBallot()
  }, [authToken, challengePending, voterChanges])

  useBallotEffect(() => {
    if (formBallot.current !== undefined) syncBallot()
  }, [ballotKey, election, fmethods])
  // Passive, not layout: until useForm's mount effect runs, getValues reads only the defaults,
  // which would drop the memo defaults registered during render.
  useEffect(() => {
    if (formBallot.current === undefined) syncBallot()
  }, [ballotKey, election, fmethods])

  return (
    <FormProvider {...fmethods}>
      <QuestionsFormContext.Provider value={{ fmethods, vote }}>{children}</QuestionsFormContext.Provider>
    </FormProvider>
  )
}
