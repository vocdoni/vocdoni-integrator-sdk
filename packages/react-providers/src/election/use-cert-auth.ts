import {
  VocdoniApiError,
  androidIntentUrl as androidIntentUrlOf,
  certErrorKind,
  inAppPlatform,
  readCertReturn,
  startCertAuth,
  unansweredCertAuth,
  type CertErrorKind,
  type CertReturn,
} from '@vocdoni/api-client'
import type { OrgMemberTwoFaField } from '@vocdoni/api-types'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  claimCertCode,
  clearCertAuthFlow,
  getCertAuthFlow,
  nextCertAuthAttempt,
  releaseCertAuth,
  retainCertAuth,
  setCertAuthFlow,
  subscribeCertAuth,
  type CertAuthFlow,
  type StoredCertAuthFailure,
} from './cert-auth-store'
import { useElection } from './ElectionProvider'
import { useElectionAuth } from './use-election-auth'

export interface UseCertAuthOptions {
  /** Base origin of the certificate gateway. Without it nothing can start. */
  gatewayUrl?: string
  /** Where the gateway returns the voter: default, the voting page without its query or fragment. */
  returnUrl?: string
  /** The voter's language, for the gateway's own pages. */
  language?: string
  /**
   * Leaves the page for the gateway. Default: `window.location.assign`. It must unload the page: if it
   * does not, the login stays `starting` until this hook unmounts.
   */
  navigate?: (url: string) => void
}

export type CertAuthStatus =
  /** The election is not loaded, or its census has no certificate auth. */
  | 'disabled'
  /** Offer `start()`. */
  | 'idle'
  /** Leaving for the gateway; back to `idle` when the page is shown again. */
  | 'starting'
  /** `redeem()` in flight, or about to be; on a 2FA census, while the contact is sent with the code. */
  | 'redeeming'
  /**
   * A 2FA census: call `redeem({ email | phone })`. Also after a `redeem_failed` that kept the code (`error` set):
   * correct the contact and redeem again.
   */
  | 'contact'
  /** The 2FA code was sent in this page load (a reload starts the voter again): `auth1(code)`, or `resend(contact)`. */
  | 'challenge'
  /** See `error`. */
  | 'error'
  | 'connected'

export interface CertAuthFailure {
  /** Where it failed: the gateway's answer, a state mismatch, the redeem or the start. */
  source: 'gateway' | 'mismatch' | 'redeem' | 'start'
  /** The gateway's error code for `gateway`; otherwise `mismatch`, `code_refused`, `code_refused_contact`, `redeem_failed` or `start_failed`. */
  code: string
  /** Gateway errors only: how the code classifies. */
  kind?: CertErrorKind
  /** Gateway errors only: the support reference, 32 hex digits. */
  ref?: string
  /** Whether `start()` again can help. */
  canRetry: boolean
  /** The thrown error, for `redeem` and `start`. */
  cause?: unknown
}

export interface CertAuthContact {
  email?: string
  phone?: string
}

export interface CertAuthValue {
  /** A loaded election whose census has certificate auth. */
  enabled: boolean
  /** A `gatewayUrl` was given. */
  available: boolean
  /** False on the server and until the browser was read after hydration. */
  ready: boolean
  status: CertAuthStatus
  /** The failure of the last step, cleared by the next `redeem`, `start` or `reset`. */
  error: CertAuthFailure | null
  /** The platform of an in-app browser, which can't present a certificate. */
  inApp: 'android' | 'ios' | 'other' | null
  /** The voting page's link, to copy or open elsewhere. */
  pageUrl: string | null
  /** Set only in an Android in-app browser: opens the page in the default browser. */
  androidIntentUrl: string | null
  /** A login this tab started never came back: its gateway page likely failed to load. */
  unanswered: boolean
  twoFaFields: OrgMemberTwoFaField[]
  /** The contact the 2FA code was sent to. */
  contact: CertAuthContact
  /** Starts a login. Never rejects: a failure lands in `error`. */
  start(): Promise<void>
  /** Redeems the waiting code once. Null when there is none, or the gateway's code was refused. */
  redeem(contact?: CertAuthContact): Promise<{ coolDownTime?: number } | null>
  /** Forgets the error, the code and the contact. */
  reset(): void
}

const REFUSED_CODES = [40802, 40029]
// Refusals after which a 2FA census keeps the code redeemable: the voter waits, or corrects the contact.
const KEPT_CODE_REFUSALS = [40017, 40103, 40037, 50302]
const NO_FIELDS: OrgMemberTwoFaField[] = []
const assignLocation = (url: string) => window.location.assign(url)

/** The page the gateway returns to: `returnUrl`, resolved against this page, or this page alone. */
const pageLink = (returnUrl?: string) => {
  const { href, origin, pathname } = window.location
  try {
    if (returnUrl) return new URL(returnUrl, href).href
  } catch {
    // an unusable returnUrl must not break the render: fall back to this page
  }
  return origin + pathname
}

/** A refused code proves nothing about the census: it is spent, expired or bound to another verifier. */
const redeemFailure = (cause: unknown, hasContact: boolean): StoredCertAuthFailure => {
  const refused = cause instanceof VocdoniApiError && REFUSED_CODES.includes(cause.code ?? 0)
  const code = refused ? (hasContact ? 'code_refused_contact' : 'code_refused') : 'redeem_failed'
  return { source: 'redeem', code, cause }
}

/**
 * Certificate sign-in for the voting page. The gateway's single-use answer is kept per process, so every
 * instance, StrictMode or remount sees it and the code is sent at most once. Use one certificate process
 * per page: the first hook that mounts reads the return.
 */
export function useCertAuth({
  gatewayUrl,
  returnUrl,
  language,
  navigate = assignLocation,
}: UseCertAuthOptions = {}): CertAuthValue {
  const { election } = useElection()
  const { connected, challengePending, auth0 } = useElectionAuth()
  const processId = election?.id
  const enabled = !!processId && !!election?.census?.certAuth
  const twoFaFields = election?.census?.twoFaFields ?? NO_FIELDS
  const twoFa = twoFaFields.length > 0
  const flow = useSyncExternalStore(
    subscribeCertAuth,
    () => getCertAuthFlow(processId),
    () => getCertAuthFlow()
  )

  const [hook] = useState(() => ({}))
  // Set once the hook has joined the process, so a hint already told to an earlier one never flashes.
  const [joined, setJoined] = useState<string>()
  const [ready, setReady] = useState(false)
  const [inApp, setInApp] = useState<CertAuthValue['inApp']>(null)
  const connectedRef = useRef(connected)
  const processIdRef = useRef(processId)
  const challenge = useRef({ processId, pending: challengePending })

  useEffect(() => {
    connectedRef.current = connected
    processIdRef.current = processId
  }, [connected, processId])

  useEffect(() => {
    setInApp(inAppPlatform())
    setReady(true)
  }, [])

  useEffect(() => {
    if (!processId) return
    retainCertAuth(processId, hook)
    setJoined(processId)
    return () => {
      // The last hook to leave ends a login whose navigation never unloaded the page.
      if (releaseCertAuth(processId, hook) === 0 && getCertAuthFlow(processId).phase === 'starting') {
        setCertAuthFlow(processId, { phase: 'idle' })
      }
    }
  }, [processId, hook])

  // The answer is read once: readCertReturn strips the fragment, so a second reader finds nothing.
  useEffect(() => {
    if (!processId || !enabled) return
    const answer = readCertReturn(processId)
    if (!answer) {
      if (unansweredCertAuth(processId)) setCertAuthFlow(processId, { unanswered: true })
      return
    }
    if (connectedRef.current) return
    storeAnswer(processId, answer)
  }, [processId, enabled])

  useEffect(() => {
    if (connected && processId) clearCertAuthFlow(processId)
  }, [connected, processId])

  // A challenge cleared without a connection drops the contact it was sent to; a replacing one keeps it.
  useEffect(() => {
    const previous = challenge.current
    challenge.current = { processId, pending: challengePending }
    if (previous.processId === processId && previous.pending && !challengePending && !connected && processId) {
      setCertAuthFlow(processId, { contact: {} })
    }
  }, [challengePending, connected, processId])

  const redeem = useCallback(
    async (contact: CertAuthContact = {}) => {
      if (!processId) return null
      const code = claimCertCode(processId)
      if (!code) return null
      const attempt = getCertAuthFlow(processId).attempt
      // An answer is kept only while its attempt is still the current one and the process has not changed.
      // On a process change the old flow is left idle here, so it cannot stick at `redeeming`.
      const settle = (patch: Partial<CertAuthFlow>) => {
        if (getCertAuthFlow(processId).attempt !== attempt) return false
        if (processIdRef.current !== processId) {
          setCertAuthFlow(processId, { phase: 'idle' })
          return false
        }
        setCertAuthFlow(processId, patch)
        return true
      }
      try {
        const { coolDownTime } = await auth0({ ...code, ...contact })
        if (!settle({ phase: 'idle', contact })) return null
        return { coolDownTime }
      } catch (cause) {
        const kept = twoFa && cause instanceof VocdoniApiError && KEPT_CODE_REFUSALS.includes(cause.code ?? 0)
        settle({
          phase: 'idle',
          ...(kept && { code }),
          failure: redeemFailure(cause, !!(contact.email || contact.phone)),
        })
        return null
      }
    },
    [processId, auth0, twoFa]
  )

  // A code without 2FA is redeemed as soon as it is read; claiming it synchronously keeps this to one request.
  useEffect(() => {
    if (flow.code && !twoFa && !connected) void redeem()
  }, [flow.code, twoFa, connected, redeem])

  // The page can come back from the back/forward cache after the voter left for the gateway.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!processId) return
      if (getCertAuthFlow(processId).phase === 'starting') setCertAuthFlow(processId, { phase: 'idle' })
      if (event.persisted && unansweredCertAuth(processId, { restored: true })) {
        setCertAuthFlow(processId, { unanswered: true })
      }
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [processId])

  const start = useCallback(async () => {
    if (!processId || !enabled || !gatewayUrl) return
    const attempt = nextCertAuthAttempt()
    setCertAuthFlow(processId, {
      attempt,
      phase: 'starting',
      failure: null,
      unanswered: false,
      code: null,
      contact: {},
    })
    const current = () => getCertAuthFlow(processId).attempt === attempt
    try {
      const url = await startCertAuth({
        gatewayUrl,
        processId,
        returnUrl: pageLink(returnUrl),
        language,
      })
      if (!current()) return
      // A process change ended this attempt: the voter must not leave for another process's gateway.
      if (processIdRef.current !== processId) {
        setCertAuthFlow(processId, { phase: 'idle' })
        return
      }
      navigate(url)
    } catch (cause) {
      if (current()) {
        setCertAuthFlow(processId, { phase: 'idle', failure: { source: 'start', code: 'start_failed', cause } })
      }
    }
  }, [processId, enabled, gatewayUrl, returnUrl, language, navigate])

  const reset = useCallback(() => {
    if (!processId) return
    setCertAuthFlow(processId, {
      attempt: nextCertAuthAttempt(),
      phase: 'idle',
      failure: null,
      code: null,
      contact: {},
    })
  }, [processId])

  const hasContact = !!(flow.contact.email || flow.contact.phone)
  const available = !!gatewayUrl
  let status: CertAuthStatus
  if (!enabled) status = 'disabled'
  else if (connected) status = 'connected'
  else if (flow.phase === 'starting') status = 'starting'
  else if (flow.phase === 'redeeming' || (flow.code && !twoFa)) status = 'redeeming'
  else if (flow.code) status = 'contact'
  else if (flow.failure) status = 'error'
  else if (challengePending && hasContact) status = 'challenge'
  else status = 'idle'

  const unanswered = !!processId && joined === processId && flow.unanswered
  const failure = flow.failure
  const canRetry =
    available && !inApp && (failure?.source !== 'gateway' || failure.kind === 'sticky' || failure.kind === 'retryable')
  const error = useMemo(() => (failure ? { ...failure, canRetry } : null), [failure, canRetry])
  const pageUrl = ready ? pageLink(returnUrl) : null
  const intentUrl = inApp === 'android' && pageUrl ? androidIntentUrlOf(pageUrl) : null

  return useMemo(
    () => ({
      enabled,
      available,
      ready,
      status,
      error,
      inApp,
      pageUrl,
      androidIntentUrl: intentUrl,
      unanswered,
      twoFaFields,
      contact: flow.contact,
      start,
      redeem,
      reset,
    }),
    [
      enabled,
      available,
      ready,
      status,
      error,
      inApp,
      pageUrl,
      intentUrl,
      unanswered,
      twoFaFields,
      flow.contact,
      start,
      redeem,
      reset,
    ]
  )
}

/** Keeps the gateway's answer for the process until it is redeemed, or shown as a failure. */
function storeAnswer(processId: string, answer: CertReturn) {
  if (answer.kind === 'code') {
    const { certCode, codeVerifier } = answer
    setCertAuthFlow(processId, { code: { certCode, codeVerifier }, failure: null, unanswered: false })
    return
  }
  const failure: StoredCertAuthFailure =
    answer.kind === 'error'
      ? { source: 'gateway', code: answer.code, kind: certErrorKind(answer.code), ref: answer.ref }
      : { source: 'mismatch', code: 'mismatch' }
  setCertAuthFlow(processId, { code: null, failure, unanswered: false })
}
