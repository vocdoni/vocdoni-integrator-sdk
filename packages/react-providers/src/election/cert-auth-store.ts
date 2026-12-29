import type { CertAuthContact, CertAuthFailure } from './use-cert-auth'

export interface CertCode {
  certCode: string
  codeVerifier: string
}

/** A failure without `canRetry`, which the hook derives from its options at render time. */
export type StoredCertAuthFailure = Omit<CertAuthFailure, 'canRetry'>

export interface CertAuthFlow {
  code: CertCode | null
  phase: 'idle' | 'starting' | 'redeeming'
  failure: StoredCertAuthFailure | null
  unanswered: boolean
  contact: CertAuthContact
  /** Identifies the attempt in flight: an answer for an older one is dropped. */
  attempt: number
}

const EMPTY: CertAuthFlow = Object.freeze({
  code: null,
  phase: 'idle',
  failure: null,
  unanswered: false,
  contact: {},
  attempt: 0,
})

// Module scope, so every hook instance of a page sees one flow per process. A code is single-use,
// so a second reader must find the first one's answer instead of reading the URL again.
const flows = new Map<string, CertAuthFlow>()
const listeners = new Set<() => void>()
const users = new Map<string, number>()
const lastToLeave = new Map<string, object>()
let attemptCount = 0

const emit = () => listeners.forEach((listener) => listener())

export const subscribeCertAuth = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The flow of a process: the same object until it changes, so it is safe as a snapshot. */
export const getCertAuthFlow = (processId?: string): CertAuthFlow =>
  (processId && flows.get(processId)) || EMPTY

export const setCertAuthFlow = (processId: string, patch: Partial<CertAuthFlow>) => {
  flows.set(processId, { ...getCertAuthFlow(processId), ...patch })
  emit()
}

export const clearCertAuthFlow = (processId: string) => {
  flows.delete(processId)
  emit()
}

/** A new attempt id: any answer still in flight for the previous one is then dropped. */
export const nextCertAuthAttempt = () => ++attemptCount

/**
 * Counts the hooks reading a process. Once all have left, a new one no longer gets the `unanswered` hint;
 * StrictMode brings back the same `hook`, which keeps it.
 */
export const retainCertAuth = (processId: string, hook: object) => {
  const left = lastToLeave.get(processId)
  lastToLeave.delete(processId)
  users.set(processId, (users.get(processId) ?? 0) + 1)
  if (left && left !== hook && getCertAuthFlow(processId).unanswered) setCertAuthFlow(processId, { unanswered: false })
}

/** Returns how many hooks still read the process. */
export const releaseCertAuth = (processId: string, hook: object): number => {
  const left = Math.max((users.get(processId) ?? 0) - 1, 0)
  if (left > 0) users.set(processId, left)
  else {
    users.delete(processId)
    lastToLeave.set(processId, hook)
  }
  return left
}

/**
 * Takes the waiting code out of the store, in the same synchronous step that marks the redeem in
 * flight, so no second caller can send it, and clears the failure of the last one. Null when there is no code.
 */
export const claimCertCode = (processId: string): CertCode | null => {
  const { code } = getCertAuthFlow(processId)
  if (!code) return null
  setCertAuthFlow(processId, { code: null, phase: 'redeeming', failure: null })
  return code
}

/** For tests: forgets every certificate sign-in, as a new page load does. Clear `sessionStorage` apart. */
export const resetCertAuthStore = () => {
  flows.clear()
  users.clear()
  lastToLeave.clear()
  emit()
}
