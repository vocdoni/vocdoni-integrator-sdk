import type { Choice, Question, VotingProcessResponse } from '@vocdoni/api-types'
import { ComponentPropsWithoutRef, ComponentType, FormEvent, HTMLAttributes, ReactNode } from 'react'
import { FieldValues, UseFormRegisterReturn } from 'react-hook-form'

type BaseProps<T extends HTMLElement = HTMLElement> = Omit<HTMLAttributes<T>, 'children'>

export type ElectionTitleSlotProps = BaseProps<HTMLHeadingElement> & { title: string }
export type ElectionDescriptionSlotProps = BaseProps<HTMLDivElement> & { description: string }
export type ElectionScheduleSlotProps = BaseProps<HTMLParagraphElement> & { text: string }
export type ElectionStatusBadgeSlotProps = BaseProps<HTMLSpanElement> & {
  label: string
  tone: 'success' | 'warning' | 'danger'
}
export type ElectionHeaderSlotProps = BaseProps<HTMLImageElement> & { src?: string; alt?: string }
export type QuestionsTypeBadgeSlotProps = BaseProps<HTMLDivElement> & { title: string; tooltip?: string }
export type QuestionTipSlotProps = BaseProps<HTMLDivElement> & { text: string }
export type QuestionsEmptySlotProps = BaseProps<HTMLDivElement> & { text: string }
export type QuestionsErrorSlotProps = BaseProps<HTMLDivElement> & { error: string; variant?: 'field' | 'form' }
/** One voted question's vote id, as rendered by the `Voted` slot. */
export type VotedVote = {
  questionId: string
  /** Resolved question title — empty when the question is no longer in the process. */
  questionTitle: string
  /** The vote id (nullifier) of that question's vote. */
  voteId: string
  /** Ready-to-render line for this vote, with the id link-ified. */
  description: ReactNode
  /** Explorer verify link of this vote, absent when the network is unknown. */
  url?: string
}

export type VotedSlotProps = BaseProps<HTMLDivElement> & {
  title: string
  /**
   * Every vote's line, joined — one per voted question. Kept so existing
   * overrides keep rendering all the information; prefer {@link votes} to lay
   * the entries out yourself.
   */
  description: ReactNode
  /** One entry per voted question, in process order. */
  votes: VotedVote[]
}
export type VoteButtonSlotProps = BaseProps<HTMLButtonElement> & {
  label: ReactNode
  form?: string
  disabled?: boolean
  loading?: boolean
  /**
   * Why the button is disabled, localized (e.g. "Voting opens on Sep 29, 2026,
   * 9:00 AM"). Only set when the SDK knows the reason — a consumer's own
   * `disabled` carries none. Render as a tooltip or helper text.
   */
  tooltip?: string
  type?: 'button' | 'submit'
  onClick?: () => void | Promise<void>
}
export type VoteWeightSlotProps = BaseProps<HTMLDivElement> & { label: string; weight: number }

export type ElectionResultChoice = {
  title: string
  /**
   * Empty (as is `percent`) when the question's results cannot be decoded because no
   * ballot type can be inferred for it — render the choice without a tally.
   */
  votes: string
  percent: string
  description?: string
  image?: string
  /** Marks the question's blank-vote choice, so a results slot can set it apart from the options. */
  blank?: boolean
}

export type ElectionResultQuestion = {
  title: string
  choices: ElectionResultChoice[]
}

export type ElectionResultsSlotProps = BaseProps<HTMLDivElement> & {
  secretText?: string
  questions?: ElectionResultQuestion[]
}

/** One text input of the CSP identify form (step 0), built by `CspAuth` from the census `authFields`/`twoFaFields`. */
export type CspAuthField = {
  name: string
  label: string
  /** The HTML input type: `email`, `tel`, `date`, `password` or `text`. */
  type: string
  required: boolean
  helper?: string
  /** Validation message, set once the field failed validation. */
  error?: string
  inputProps: UseFormRegisterReturn
}

/** The required terms acceptance checkbox, present only when `CspAuth` gets `requireTerms`. */
export type CspAuthTermsField = {
  /** Validation message, set once the checkbox was submitted unchecked. */
  error?: string
  inputProps: UseFormRegisterReturn
}

export type CspAuthTriggerSlotProps = BaseProps<HTMLButtonElement> & {
  label: string
  onClick: () => void
  /** True while an auth request is in flight, whichever dialog sent it. Set as `aria-busy`. */
  loading?: boolean
}

export type CspAuthLogoutSlotProps = BaseProps<HTMLButtonElement> & {
  label: string
  onClick: () => void
  /** True while a vote is being sent: clearing the session then would leak the vote into the next voter's. */
  disabled?: boolean
  /** True when this button replaces an open auth dialog: take focus, since the dialog's trigger is gone. */
  autoFocus?: boolean
}

/**
 * The dialog shell. Closes on Escape and on an overlay click. The default has no positioning or
 * visual styles: it only gives the overlay and dialog class names and roles, so style them in CSS
 * or override the slot.
 */
export type CspAuthModalSlotProps = Omit<BaseProps<HTMLDivElement>, 'content'> & {
  isOpen: boolean
  onClose: () => void
  title: string
  closeLabel: string
  /** The current step: the identify form, or the one-time code form. */
  content: ReactNode
}

export type CspAuthIdentifyFormSlotProps = BaseProps<HTMLFormElement> & {
  fields: CspAuthField[]
  /**
   * Terms content rendered above the submit button. Without `termsField` it is plain content;
   * with it (`requireTerms`) it is the label of the required checkbox.
   */
  terms?: ReactNode
  /** The required terms checkbox; set only when `CspAuth` gets `requireTerms`. */
  termsField?: CspAuthTermsField
  error?: string
  loading: boolean
  submitLabel: string
  /** Shown under the submit button, e.g. how the one-time code will be delivered. */
  info?: string
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
}

export type CspAuthCodeFormSlotProps = BaseProps<HTMLFormElement> & {
  title: string
  helper: string
  /** The digits typed so far. */
  code: string
  /** How many digits the code has; the form submits itself once all of them are filled. */
  length: number
  onCodeChange: (code: string) => void
  error?: string
  notice?: string
  loading: boolean
  submitLabel: string
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  resendLabel: string
  onResend: () => void
  resending: boolean
  /** Disables only the resend button during a cooldown period (independent of `actionsDisabled`). */
  resendDisabled?: boolean
  startOverLabel: string
  onStartOver: () => void
  /** Disables resend and start over while any auth request is in flight. */
  actionsDisabled: boolean
  footer?: string
}

export type CertAuthFormSlotProps = BaseProps<HTMLFormElement> & {
  /** The terms, shown with the start form. With `termsField` (`requireTerms`) it is the checkbox label. */
  terms?: ReactNode
  termsField?: CspAuthTermsField
  /** The contact the 2FA code is sent to, after the gateway returned a code. */
  contactField?: CspAuthField
  error?: string
  /** A status line: the in-app browser explanation, a page that didn't load, or "Signing you in…". */
  notice?: string
  hints: string[]
  loading: boolean
  /** Absent when there is no primary action, e.g. the certificate login is unavailable here. */
  submitLabel?: string
  /** Disabled until the browser was read after hydration. */
  submitDisabled?: boolean
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  /** Opens the page in the default browser from an Android in-app browser. */
  openInBrowser?: { label: string; href: string }
  copyLink?: { label: string; onClick: () => void; status?: string }
}

export type ElectionActionsSlotProps = BaseProps<HTMLDivElement> & { actions?: ReactNode }

export type ActionButtonSlotProps = BaseProps<HTMLButtonElement> & {
  label: ReactNode
  disabled?: boolean
  loading?: boolean
  onClick?: () => void | Promise<void>
}

export type ConfirmActionModalSlotProps = BaseProps<HTMLDivElement> & {
  title: string
  description: string
  confirm: string
  cancel: string
  onConfirm: () => void
  onCancel: () => void
}
export type ConfirmShellSlotProps = Omit<BaseProps<HTMLDivElement>, 'content'> & {
  isOpen: boolean
  onClose: () => void
  content: ReactNode
}

export type AccountBalanceSlotProps = BaseProps<HTMLSpanElement> & {
  balance: number
  tone: 'success' | 'warning' | 'danger'
  label: string
}

export type PaginationContainerSlotProps = BaseProps<HTMLDivElement> & {
  items?: ReactNode
}

export type PaginationButtonSlotProps = {
  label?: ReactNode
  isActive?: boolean
  disabled?: boolean
  href?: string
  className?: string
  type?: 'button' | 'submit' | 'reset'
  onClick?: (...args: any[]) => void
}

export type PaginationEllipsisButtonSlotProps = {
  className?: string
  isInput: boolean
  placeholder: string
  onToggle: () => void
  onSubmitPage: (page: number) => void
  buttonProps?: ComponentPropsWithoutRef<'button'>
  inputProps?: ComponentPropsWithoutRef<'input'>
}

export type PaginationSummarySlotProps = BaseProps<HTMLParagraphElement> & {
  text: string
}

export type ElectionQuestionsSlotProps = BaseProps<HTMLDivElement> & { form?: ReactNode }
/**
 * How a question asks for its answer: `single` = one-of-N (radios), `multiple` =
 * any-of-N (checkboxes), `ranked` = an ordering of every option, rendered through
 * {@link QuestionRankChoiceSlotProps}.
 */
export type QuestionSelectionMode = 'single' | 'multiple' | 'ranked'
export type QuestionChoicePresentation = 'basic' | 'extended'
export type QuestionLayout = 'list' | 'grid'

export type ElectionQuestionSlotProps = BaseProps<HTMLDivElement> & {
  question: Question
  index: string
  layout: QuestionLayout
  invalid: boolean
  hasExtendedChoices: boolean
  selectionMode: QuestionSelectionMode
  title: string
  description?: string
  fields: ReactNode
  tip?: ReactNode
}

export type QuestionChoiceSlotProps = BaseProps<HTMLLabelElement> & {
  choice: Choice
  value: string
  label: string
  description?: string
  image?: {
    default?: string
    thumbnail?: string
  }
  compact: boolean
  hasImage: boolean
  canOpenImageModal: boolean
  dataAttrs?: { [key: string]: string | undefined }
  /** Assistive-only text the control reads as its description, e.g. what ticking it does to the rest. */
  hint?: string
  presentation: QuestionChoicePresentation
  selectionMode: QuestionSelectionMode
  selected: boolean
  disabled?: boolean
  controlType: 'checkbox' | 'radio'
  onSelect: (checked: boolean) => void
}

/** One selectable rank position offered for a choice by {@link QuestionRankChoiceSlotProps}. */
export type QuestionRankOption = {
  /** 1-based position: 1 is the voter's top pick. */
  position: number
  /** Ready-to-render label for the position, localized via `vote.rank_position` (default: "#1", "#2", …). */
  label: string
  /** True when another choice already holds this position. */
  taken: boolean
}

/**
 * One option of a **ranked** question: the voter assigns it a position rather than
 * ticking it, hence a separate slot from {@link QuestionChoiceSlotProps}. The default
 * renders a `<select>`; override for drag-and-drop or numbered buttons. `position` is
 * 1-based and human — the wire orientation (highest = best) is applied later by
 * `@vocdoni/ballot`'s `rankedOrderToScores`, never by this slot.
 */
export type QuestionRankChoiceSlotProps = BaseProps<HTMLLabelElement> & {
  choice: Choice
  value: string
  label: string
  description?: string
  image?: {
    default?: string
    thumbnail?: string
  }
  compact: boolean
  hasImage: boolean
  canOpenImageModal: boolean
  dataAttrs?: { [key: string]: string | undefined }
  presentation: QuestionChoicePresentation
  /** The position this choice currently holds, or `null` while it is unranked. */
  position: number | null
  /** Every position the voter may assign, in order. */
  options: QuestionRankOption[]
  disabled?: boolean
  /** Assign this choice a position, or `null` to unrank it. */
  onRank: (position: number | null) => void
}

export type QuestionsConfirmationAnswerItem = {
  question: string
  answers: string[]
  /** Position in `election.questions`: skipped questions leave gaps in `answersView`. */
  index: number
  questionId: string
}

export type QuestionsConfirmationSlotProps = BaseProps<HTMLDivElement> & {
  election: VotingProcessResponse
  answers: FieldValues
  answersView: QuestionsConfirmationAnswerItem[]
  onConfirm: () => void
  onCancel: () => void
}

export type OrganizationNameSlotProps = BaseProps<HTMLHeadingElement> & { name: string }
export type OrganizationDescriptionSlotProps = BaseProps<HTMLDivElement> & { description: string }
export type OrganizationAvatarSlotProps = BaseProps<HTMLImageElement> & { src?: string; alt?: string }

export type ComponentsDefinition<ExternalProps extends object = {}> = {
  HR: ComponentType<BaseProps<HTMLHRElement> & ExternalProps>
  ElectionTitle: ComponentType<ElectionTitleSlotProps & ExternalProps>
  ElectionDescription: ComponentType<ElectionDescriptionSlotProps & ExternalProps>
  ElectionSchedule: ComponentType<ElectionScheduleSlotProps & ExternalProps>
  ElectionStatusBadge: ComponentType<ElectionStatusBadgeSlotProps & ExternalProps>
  ElectionHeader: ComponentType<ElectionHeaderSlotProps & ExternalProps>
  ElectionQuestions: ComponentType<ElectionQuestionsSlotProps & ExternalProps>
  ElectionQuestion: ComponentType<ElectionQuestionSlotProps & ExternalProps>
  QuestionChoice: ComponentType<QuestionChoiceSlotProps & ExternalProps>
  QuestionRankChoice: ComponentType<QuestionRankChoiceSlotProps & ExternalProps>
  QuestionsTypeBadge: ComponentType<QuestionsTypeBadgeSlotProps & ExternalProps>
  QuestionTip: ComponentType<QuestionTipSlotProps & ExternalProps>
  QuestionsEmpty: ComponentType<QuestionsEmptySlotProps & ExternalProps>
  QuestionsError: ComponentType<QuestionsErrorSlotProps & ExternalProps>
  QuestionsConfirmation: ComponentType<QuestionsConfirmationSlotProps & ExternalProps>
  Voted: ComponentType<VotedSlotProps & ExternalProps>
  VoteButton: ComponentType<VoteButtonSlotProps & ExternalProps>
  VoteWeight: ComponentType<VoteWeightSlotProps & ExternalProps>
  ElectionResults: ComponentType<ElectionResultsSlotProps & ExternalProps>
  CspAuthTrigger: ComponentType<CspAuthTriggerSlotProps & ExternalProps>
  CspAuthLogout: ComponentType<CspAuthLogoutSlotProps & ExternalProps>
  CspAuthModal: ComponentType<CspAuthModalSlotProps & ExternalProps>
  CspAuthIdentifyForm: ComponentType<CspAuthIdentifyFormSlotProps & ExternalProps>
  CspAuthCodeForm: ComponentType<CspAuthCodeFormSlotProps & ExternalProps>
  CertAuthForm: ComponentType<CertAuthFormSlotProps & ExternalProps>
  ElectionActions: ComponentType<ElectionActionsSlotProps & ExternalProps>
  ActionContinue: ComponentType<ActionButtonSlotProps & ExternalProps>
  ActionPause: ComponentType<ActionButtonSlotProps & ExternalProps>
  ActionEnd: ComponentType<ActionButtonSlotProps & ExternalProps>
  ActionCancel: ComponentType<ActionButtonSlotProps & ExternalProps>
  ConfirmActionModal: ComponentType<ConfirmActionModalSlotProps & ExternalProps>
  ConfirmShell: ComponentType<ConfirmShellSlotProps & ExternalProps>
  AccountBalance: ComponentType<AccountBalanceSlotProps & ExternalProps>
  PaginationContainer: ComponentType<PaginationContainerSlotProps & ExternalProps>
  PaginationButton: ComponentType<PaginationButtonSlotProps & ExternalProps>
  PaginationEllipsisButton: ComponentType<PaginationEllipsisButtonSlotProps & ExternalProps>
  PaginationSummary: ComponentType<PaginationSummarySlotProps & ExternalProps>
  OrganizationName: ComponentType<OrganizationNameSlotProps & ExternalProps>
  OrganizationDescription: ComponentType<OrganizationDescriptionSlotProps & ExternalProps>
  OrganizationAvatar: ComponentType<OrganizationAvatarSlotProps & ExternalProps>
}

export type ComponentsPartialDefinition<ExternalProps extends object = {}> = Partial<
  ComponentsDefinition<ExternalProps>
>

export type ElectionComponentsDefinition = Pick<
  ComponentsDefinition,
  | 'ElectionTitle'
  | 'ElectionDescription'
  | 'ElectionSchedule'
  | 'ElectionStatusBadge'
  | 'ElectionHeader'
  | 'ElectionQuestions'
  | 'ElectionQuestion'
  | 'QuestionChoice'
  | 'QuestionRankChoice'
  | 'QuestionsTypeBadge'
  | 'QuestionTip'
  | 'QuestionsEmpty'
  | 'QuestionsError'
  | 'QuestionsConfirmation'
  | 'Voted'
  | 'VoteButton'
  | 'VoteWeight'
  | 'ElectionResults'
  | 'CspAuthTrigger'
  | 'CspAuthLogout'
  | 'CspAuthModal'
  | 'CspAuthIdentifyForm'
  | 'CspAuthCodeForm'
  | 'CertAuthForm'
  | 'ElectionActions'
  | 'ActionContinue'
  | 'ActionPause'
  | 'ActionEnd'
  | 'ActionCancel'
  | 'ConfirmActionModal'
  | 'ConfirmShell'
>

export type OrganizationComponentsDefinition = Pick<
  ComponentsDefinition,
  'OrganizationName' | 'OrganizationDescription' | 'OrganizationAvatar'
>

export type PaginationComponentsDefinition = Pick<
  ComponentsDefinition,
  'PaginationContainer' | 'PaginationButton' | 'PaginationEllipsisButton' | 'PaginationSummary'
>

export type AccountComponentsDefinition = Pick<ComponentsDefinition, 'AccountBalance'>
