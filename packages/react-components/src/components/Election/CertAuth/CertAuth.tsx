import { useCertAuth, useElection, useElectionAuth } from '@vocdoni/react-providers'
import { type ReactNode, useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useReactComponentsLocalize } from '../../../i18n/localize'
import { useComponents } from '../../context/useComponents'
import { CspAuthCodeStep } from '../CspAuth/CspAuthCodeStep'
import { CspAuthSession, useCspAuthSession, useOptionalCspAuthSession } from '../CspAuth/CspAuthSession'
import { useCspAuthPending } from '../CspAuth/mutations'
import { CertAuthStep } from './CertAuthStep'

export type CertAuthProps = {
  /** Base origin of the certificate gateway. Without it the button shows the unavailable message. */
  gatewayUrl?: string
  /** Where the gateway returns the voter: default, the voting page. */
  returnUrl?: string
  /** Same meaning as in `CspAuth`: the terms above the start button, or the label of a required checkbox. */
  terms?: ReactNode
  requireTerms?: boolean
  className?: string
  /** Leaves the page for the gateway. Default: `window.location.assign`. */
  navigate?: (url: string) => void
}

// One auto-opening dialog per process: a second <CertAuth> of the same process stays closed.
const autoOpeners = new Map<string, string>()

/**
 * The certificate sign-in of a certificate census (`census.certAuth`): an Identify button opening a modal
 * that starts the gateway login, and asks for the contact of the 2FA code when there is one. Renders nothing
 * for other censuses, and once connected. Pair it with `CspAuth`, which covers the other censuses and Logout.
 */
export const CertAuth = (props: CertAuthProps) => {
  const { election } = useElection()
  const { clear } = useElectionAuth()
  const session = useOptionalCspAuthSession()

  if (!election) return null

  // Reuse a session only when it belongs to this ElectionProvider and process, as CspAuth does.
  if (session?.processId === election.id && session.providerClear === clear) return <CertAuthControls {...props} />

  return (
    <CspAuthSession>
      <CertAuthControls {...props} />
    </CspAuthSession>
  )
}

const CertAuthControls = ({ gatewayUrl, returnUrl, terms, requireTerms, className, navigate }: CertAuthProps) => {
  const t = useReactComponentsLocalize()
  const { i18n } = useTranslation()
  const { currentStep, processId } = useCspAuthSession()
  const cert = useCertAuth({ gatewayUrl, returnUrl, navigate, language: i18n.language })
  const authPending = useCspAuthPending()
  const { CspAuthTrigger, CspAuthModal } = useComponents()
  const instance = useId()
  const [open, setOpen] = useState(false)

  // Once connected the dialog has done its job, and must not reopen after a logout.
  useEffect(() => {
    if (cert.status === 'connected') setOpen(false)
  }, [cert.status])

  // Unmounting drops the claim, so the next instance to see a status claims it.
  useEffect(() => {
    if (!processId) return
    return () => {
      if (autoOpeners.get(processId) === instance) autoOpeners.delete(processId)
    }
  }, [processId, instance])

  // A returned 2FA code, or a refusal, needs the voter's attention: the dialog opens by itself.
  useEffect(() => {
    if (!processId || (cert.status !== 'contact' && cert.status !== 'error')) return
    if (!autoOpeners.has(processId)) autoOpeners.set(processId, instance)
    if (autoOpeners.get(processId) === instance) setOpen(true)
  }, [processId, instance, cert.status])

  if (!cert.enabled || cert.status === 'connected') return null

  return (
    <>
      <CspAuthTrigger
        className={className}
        label={t('csp.identify')}
        onClick={() => setOpen(true)}
        loading={cert.status === 'starting' || cert.status === 'redeeming' || authPending}
      />
      <CspAuthModal
        isOpen={open}
        onClose={() => setOpen(false)}
        title={t('csp.cert.title')}
        closeLabel={t('csp.close')}
        content={
          // Keyed by process: a process change must not carry typed values into the new process.
          currentStep === 1 ? (
            <CspAuthCodeStep />
          ) : (
            <CertAuthStep key={processId} cert={cert} terms={terms} requireTerms={requireTerms} />
          )
        }
      />
    </>
  )
}
