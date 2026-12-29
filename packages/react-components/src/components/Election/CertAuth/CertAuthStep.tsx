import type { CertAuthContact, CertAuthFailure, CertAuthValue } from '@vocdoni/react-providers'
import { type ReactNode, useState } from 'react'
import { useForm } from 'react-hook-form'
import { useReactComponentsLocalize } from '../../../i18n/localize'
import { useComponents } from '../../context/useComponents'
import { useCspAuthSession } from '../CspAuth/CspAuthSession'
import { CspAuthError, translateCspAuthError } from '../CspAuth/errors'
import { getContactFieldLabel, getContactInputType } from '../CspAuth/fields'
import { certErrorMessageKey } from './messages'

type Translate = ReturnType<typeof useReactComponentsLocalize>

type CertAuthValues = { contact?: string; terms?: boolean }

export type CertAuthStepProps = {
  cert: CertAuthValue
  terms?: ReactNode
  requireTerms?: boolean
}

const failureMessage = (failure: CertAuthFailure, t: Translate): string => {
  switch (failure.source) {
    case 'gateway':
      return t(certErrorMessageKey(failure.code))
    case 'mismatch':
      return t('csp.cert.errors.mismatch')
    case 'redeem': {
      if (failure.code === 'redeem_failed') {
        const translated = translateCspAuthError(failure.cause, t, { step: 'identify', hasPassword: false })
        return translated instanceof CspAuthError ? translated.message : t('csp.cert.errors.generic')
      }
      return t(failure.code === 'code_refused_contact' ? 'csp.cert.errors.code_refused_contact' : 'csp.cert.errors.code_refused')
    }
    case 'start':
      return t('csp.cert.errors.generic')
  }
}

// Routes the typed contact like the identify step: with both channels allowed, an '@' makes it an email.
const contactOf = (value: string, twoFaFields: readonly string[]): CertAuthContact => {
  const email = twoFaFields.includes('email')
  const phone = twoFaFields.includes('phone')
  return email && (!phone || value.includes('@')) ? { email: value } : { phone: value }
}

/** The start form, the errors of a refused login and the contact step of a 2FA code, as the form slot's props. */
export const CertAuthStep = ({ cert, terms, requireTerms }: CertAuthStepProps) => {
  const t = useReactComponentsLocalize()
  const { setCurrentStep, setContact, setPendingNotice, setResendAvailableAt } = useCspAuthSession()
  const { CertAuthForm: Slot } = useComponents()
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<CertAuthValues>()
  const [copied, setCopied] = useState<'copied' | 'failed'>()
  const { status, error: failure, inApp } = cert
  const twoFa = cert.twoFaFields.length > 0
  const redeeming = status === 'redeeming'
  // A 2FA census redeems only from the contact step, which stays on screen (value and focus) while it is in flight.
  const contactStep = status === 'contact' || (redeeming && twoFa)
  const gateway = failure?.source === 'gateway' ? failure : undefined
  // A refused login (other than a mismatch, which restarts it) and a code in flight show no start form.
  const startMode = !redeeming && !contactStep && (!failure || failure.source === 'mismatch')
  const inAppBrowser = cert.available && !!inApp && (startMode || gateway?.code === 'no_certificate')
  const showStart = startMode && cert.available && !inAppBrowser
  const unavailable = startMode && !cert.available

  const copyPageLink = async () => {
    if (!cert.pageUrl) return
    try {
      await navigator.clipboard.writeText(cert.pageUrl)
      setCopied('copied')
    } catch {
      setCopied('failed')
    }
  }

  const submit = async (values: CertAuthValues) => {
    if (redeeming) return
    if (!contactStep) {
      await cert.start()
      return
    }
    const destination = contactOf((values.contact ?? '').trim(), cert.twoFaFields)
    const result = await cert.redeem(destination)
    if (!result) return
    setContact(destination)
    if (result.coolDownTime) setResendAvailableAt(Date.now() + result.coolDownTime)
    setPendingNotice('csp.code_sent')
    setCurrentStep(1)
  }

  let submitLabel: string | undefined
  if (contactStep) submitLabel = t('csp.receive_code')
  else if (redeeming) submitLabel = t('csp.cert.start')
  else if (failure ? failure.canRetry : cert.available && !inAppBrowser)
    submitLabel = gateway ? t('csp.cert.retry') : t('csp.cert.start')

  let notice: string | undefined
  if (redeeming && !twoFa) notice = t('csp.cert.signing_in')
  else if (inAppBrowser) notice = t('csp.cert.in_app.explanation')
  else if (showStart && cert.unanswered) notice = t('csp.cert.not_loaded')

  const hints: string[] = []
  if (inAppBrowser) hints.push(t('csp.cert.in_app.steps'))
  if (showStart) hints.push(t('csp.cert.picker_help'))
  if (gateway?.kind === 'sticky' && !inApp) hints.push(t('csp.cert.restart_browser'))
  if (gateway?.code === 'no_certificate' && !inApp) hints.push(t('csp.cert.other_device'))
  if (gateway?.ref) hints.push(t('csp.cert.reference', { reference: gateway.ref }))

  const showCopy = inAppBrowser || (showStart && cert.unanswered) || (gateway?.code === 'no_certificate' && !inApp)
  const copyStatus = copied === 'copied' ? t('csp.cert.link_copied') : copied === 'failed' ? t('csp.cert.copy_failed') : undefined

  const termsField =
    showStart && requireTerms
      ? { error: errors.terms ? t('csp.terms_required') : undefined, inputProps: register('terms', { required: true }) }
      : undefined
  const contactField = contactStep
    ? {
        name: 'contact',
        label: getContactFieldLabel(t, cert.twoFaFields),
        type: getContactInputType(cert.twoFaFields),
        required: true,
        helper: t('csp.contact_match_help'),
        error: errors.contact ? t('validation.required') : undefined,
        inputProps: register('contact', { required: true, validate: (value) => !!value?.trim() }),
      }
    : undefined

  return (
    <Slot
      terms={showStart ? terms : undefined}
      termsField={termsField}
      contactField={contactField}
      error={unavailable ? t('csp.cert.unavailable') : failure ? failureMessage(failure, t) : undefined}
      notice={notice}
      hints={hints}
      loading={status === 'starting' || redeeming}
      submitLabel={submitLabel}
      submitDisabled={!cert.ready}
      onSubmit={handleSubmit(submit)}
      openInBrowser={inAppBrowser && cert.androidIntentUrl ? { label: t('csp.cert.in_app.open'), href: cert.androidIntentUrl } : undefined}
      copyLink={showCopy ? { label: t('csp.cert.copy_link'), onClick: () => void copyPageLink(), status: copyStatus } : undefined}
    />
  )
}
