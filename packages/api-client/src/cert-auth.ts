// Browser side of the certificate gateway flow: the voting page keeps a random `state` and a PKCE
// verifier in this tab's sessionStorage, then redeems the code the gateway returns in the fragment.
// No DNI, name or certificate data ever reaches the browser.

/**
 * Every non-retryable gateway and backend error code: retrying as is gets the same answer, because
 * the browser keeps offering the same certificate (or none) until it is restarted.
 */
export const STICKY_CERT_ERRORS = [
  'no_certificate',
  'not_in_census',
  'zero_weight',
  'not_cert_census',
  'anonymous_unavailable',
  'process_not_open',
  'provider_mismatch',
  'untrusted_issuer',
  'unsupported_profile',
  'invalid_chain',
  'expired',
  'not_yet_valid',
  'unsupported_purpose',
  'weak_algorithm',
  'test_certificate',
  'identity_invalid',
  'identity_unsupported_document',
  'revoked',
  'revocation_unknown',
] as const

/** Sticky codes about the process or its census, not the certificate: no other attempt helps. */
export const PROCESS_CERT_ERRORS = ['process_not_open', 'not_cert_census', 'anonymous_unavailable'] as const

/** Error codes worth retrying as is, a bit later. */
export const RETRYABLE_CERT_ERRORS = ['revocation_unavailable', 'internal', 'backend_unavailable', 'rate_limited'] as const

export type CertErrorKind = 'sticky' | 'process' | 'retryable' | 'unknown'

/** Classifies a gateway error code. A code about the process wins over the sticky group it belongs to. */
export function certErrorKind(code: string): CertErrorKind {
  if ((PROCESS_CERT_ERRORS as readonly string[]).includes(code)) return 'process'
  if ((STICKY_CERT_ERRORS as readonly string[]).includes(code)) return 'sticky'
  if ((RETRYABLE_CERT_ERRORS as readonly string[]).includes(code)) return 'retryable'
  return 'unknown'
}

/** The gateway pages' languages. */
const GATEWAY_LANGS = ['es', 'ca', 'en']

// `loadId`: the page load that left for the gateway. `hinted`: the "page didn't load" hint was shown.
type StoredFlow = { state: string; codeVerifier: string; startedAt: number; loadId: string; hinted?: boolean }

/** What the voting page found in its fragment on load. */
export type CertReturn =
  | { kind: 'code'; certCode: string; codeVerifier: string }
  // `ref`: the gateway's diagnostic id (32 hex digits), shown as the support reference
  | { kind: 'error'; code: string; ref?: string }
  // a fragment whose state is not the one this tab stored (or none was): nothing is called
  | { kind: 'mismatch' }

export const certAuthStorageKey = (processId: string) => `vocdoni.certAuth.${processId}`

/** The storage calls this module makes; sessionStorage has them all. */
type KeyValueStore = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** The parts of the browser window this module reads, typed here so the SDK builds without the DOM lib. */
type BrowserWindow = {
  sessionStorage: KeyValueStore
  location: { hash: string; pathname: string; search: string }
  history: { state: unknown; replaceState(data: unknown, unused: string, url?: string | null): void }
}

const browserWindow = () => (globalThis as { window?: BrowserWindow }).window

/** The session storage of this tab, or undefined where there is none (no window, or storage blocked). */
const sessionStore = (): KeyValueStore | undefined => {
  try {
    return browserWindow()?.sessionStorage
  } catch {
    return undefined
  }
}

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')

const randomBase64Url = (size: number) => base64Url(crypto.getRandomValues(new Uint8Array(size)))

// Created on first use, so importing this module on the server touches nothing browser-only.
let pageLoadId: string | undefined
/** This document's load: a flow stored by another one means the voter left for the gateway since. */
const currentPageLoadId = () => (pageLoadId ??= randomBase64Url(8))

/**
 * A fresh host label for each attempt: 26 lowercase base32 characters (130 random bits). Browsers
 * remember the certificate chosen for a host until they restart, so a new host shows the picker
 * again. 256 is a multiple of 32, so taking the low 5 bits of each byte is unbiased.
 */
const randomHostLabel = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(26)), (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b & 31]).join('')

/** base64url(sha256(verifier)), unpadded: the PKCE S256 challenge. */
export const codeChallengeOf = async (codeVerifier: string) =>
  base64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))))

export interface StartCertAuthOptions {
  gatewayUrl: string
  processId: string
  /** Where the gateway sends the voter back: the voting page, `/[lang/]processes/<processId>`. */
  returnUrl: string
  /** The voter's language; only the gateway's languages are sent, the region is stripped. */
  language?: string
  storage?: Pick<KeyValueStore, 'setItem'>
}

/**
 * The gateway's /v1/auth URL for a voting page, on a random subdomain of `gatewayUrl`. Stores a fresh
 * state and verifier for the process first; rejects when the flow cannot be stored, since the verifier
 * must survive the navigation.
 */
export async function startCertAuth({
  gatewayUrl,
  processId,
  returnUrl,
  language,
  storage = sessionStore(),
}: StartCertAuthOptions): Promise<string> {
  if (!storage) throw new Error('startCertAuth needs sessionStorage')
  if (!globalThis.crypto?.subtle) throw new Error('startCertAuth needs Web Crypto (a secure context)')
  const flow: StoredFlow = {
    state: randomBase64Url(16),
    codeVerifier: randomBase64Url(32),
    startedAt: Date.now(),
    loadId: currentPageLoadId(),
  }
  // Stored before the digest, so overlapping starts leave the flow of the last call, as their order says.
  try {
    storage.setItem(certAuthStorageKey(processId), JSON.stringify(flow))
  } catch (cause) {
    throw new Error('startCertAuth could not store the flow', { cause })
  }
  const codeChallenge = await codeChallengeOf(flow.codeVerifier)
  const url = new URL('/v1/auth', gatewayUrl)
  url.hostname = `${randomHostLabel()}.${url.hostname}`
  url.searchParams.set('processId', processId)
  url.searchParams.set('returnUrl', returnUrl)
  url.searchParams.set('state', flow.state)
  url.searchParams.set('codeChallenge', codeChallenge)
  const lang = language?.split('-')[0]
  if (lang && GATEWAY_LANGS.includes(lang)) url.searchParams.set('lang', lang)
  return url.toString()
}

/**
 * Reads the gateway's answer from the fragment, if any. It always strips the fragment (without a
 * navigation) and deletes the stored flow: a mismatched `state` makes it useless too. Returns null
 * when the fragment carries no certificate answer, or when there is no window to read it from.
 */
export function readCertReturn(
  processId: string,
  {
    location = browserWindow()?.location,
    history = browserWindow()?.history,
    storage = sessionStore(),
  }: {
    location?: Pick<BrowserWindow['location'], 'hash' | 'pathname' | 'search'>
    history?: Pick<BrowserWindow['history'], 'replaceState' | 'state'>
    storage?: Pick<KeyValueStore, 'getItem' | 'removeItem'>
  } = {}
): CertReturn | null {
  if (!location || !history) return null
  const params = new URLSearchParams(location.hash.replace(/^#/, ''))
  const certCode = params.get('certCode')
  const certError = params.get('certError')
  if (!certCode && !certError) return null

  try {
    history.replaceState(history.state, '', location.pathname + location.search)
  } catch {
    // the answer is still read below; a fragment left in the URL is harmless
  }
  const key = certAuthStorageKey(processId)
  let stored: StoredFlow | null = null
  try {
    stored = JSON.parse(storage?.getItem(key) ?? 'null')
  } catch {
    stored = null
  }
  try {
    storage?.removeItem(key)
  } catch {
    // best effort: a flow left behind only matches its own state
  }
  if (!stored?.state || stored.state !== params.get('state')) return { kind: 'mismatch' }

  if (certCode) return { kind: 'code', certCode, codeVerifier: stored.codeVerifier }
  const ref = params.get('ref') ?? ''
  return { kind: 'error', code: certError ?? 'internal', ...(/^[0-9a-f]{32}$/.test(ref) && { ref }) }
}

/**
 * A dropped gateway port shows the browser's error page only after the TCP connect timeout (~2 min),
 * and the voter may stay on that page a while before going back, so 15 minutes covers both.
 */
const CERT_PAGE_LOAD_WINDOW_MS = 15 * 60_000

/**
 * Whether a login this tab started never came back, so its gateway page likely failed to load. Only a new
 * page load counts, or a back/forward cache restore (`restored`); going back from the browser's error page
 * is one. The flow is kept and marked hinted, so a late answer still signs in and the hint is told once.
 */
export function unansweredCertAuth(
  processId: string,
  {
    storage = sessionStore(),
    now = Date.now(),
    restored = false,
  }: { storage?: Pick<KeyValueStore, 'getItem' | 'setItem'>; now?: number; restored?: boolean } = {}
): boolean {
  if (!storage) return false
  const key = certAuthStorageKey(processId)
  let flow: StoredFlow | null = null
  try {
    flow = JSON.parse(storage.getItem(key) ?? 'null')
  } catch {
    // unreadable: no login to tell about
  }
  if (!flow || flow.hinted || (!restored && flow.loadId === currentPageLoadId())) return false
  const elapsed = now - Number(flow.startedAt ?? NaN)
  if (!(elapsed >= 0 && elapsed <= CERT_PAGE_LOAD_WINDOW_MS)) return false
  try {
    storage.setItem(key, JSON.stringify({ ...flow, hinted: true }))
  } catch {
    // the hint is still due; without the mark it may be shown again on the next check
  }
  return true
}
