import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { VocdoniApiError } from '@vocdoni/api-client'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { type Context, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { renderWithComponents } from '../../../test-utils'
import type { ComponentsPartialDefinition } from '../../context/types'

// `useElection` / `useElectionAuth` / `useCertAuth` read a real React context, so the test drives the hook's value.
const electionScope = vi.hoisted(() => ({ context: null as unknown as Context<unknown> }))
vi.mock('@vocdoni/react-providers', async () => {
  const { createContext, useContext } = await import('react')
  electionScope.context = createContext<unknown>(null)
  const read = () => useContext(electionScope.context) as ElectionScope
  return { useElection: read, useElectionAuth: read, useCertAuth: () => read().cert }
})

import { CertAuth } from './CertAuth'
import { CspAuth } from '../CspAuth/CspAuth'
import { CspAuthSession } from '../CspAuth/CspAuthSession'

const ORG = '0x00000000000000000000000000000000000000AA'
const PAGE = 'https://vote.example/processes/proc-1'

type CertValue = {
  enabled: boolean
  available: boolean
  ready: boolean
  status: string
  error: Record<string, unknown> | null
  inApp: 'android' | 'ios' | 'other' | null
  pageUrl: string | null
  androidIntentUrl: string | null
  unanswered: boolean
  twoFaFields: string[]
  contact: { email?: string; phone?: string }
  start: Mock
  redeem: Mock
  reset: Mock
}

type ElectionScope = {
  election: { id: string; orgAddress: string; census: { authFields: string[]; twoFaFields: string[]; certAuth?: boolean } } | null
  connected: boolean
  challengePending: boolean
  voting: boolean
  auth0: Mock
  auth1: Mock
  resend: Mock
  clear: Mock
  cert: CertValue
}

const makeCert = (over: Partial<CertValue> = {}): CertValue => ({
  enabled: true,
  available: true,
  ready: true,
  status: 'idle',
  error: null,
  inApp: null,
  pageUrl: PAGE,
  androidIntentUrl: null,
  unanswered: false,
  twoFaFields: [],
  contact: {},
  start: vi.fn(async () => {}),
  redeem: vi.fn(async () => ({})),
  reset: vi.fn(),
  ...over,
})

const makeScope = (over: Partial<ElectionScope> = {}): ElectionScope => ({
  election: { id: 'proc-1', orgAddress: ORG, census: { authFields: [], twoFaFields: [], certAuth: true } },
  connected: false,
  challengePending: false,
  voting: false,
  auth0: vi.fn(async () => {}),
  auth1: vi.fn(async () => {}),
  resend: vi.fn(async () => {}),
  clear: vi.fn(),
  cert: makeCert(),
  ...over,
})

const renderCert = (ui: ReactNode, scope: ElectionScope, components?: ComponentsPartialDefinition) => {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  const tree = (value: ElectionScope) => (
    <QueryClientProvider client={queryClient}>
      <electionScope.context.Provider value={value}>{ui}</electionScope.context.Provider>
    </QueryClientProvider>
  )
  const view = renderWithComponents(tree(scope), { components })
  return { ...view, setScope: (next: ElectionScope) => view.rerender(tree(next)) }
}

const START = 'Sign in with a digital certificate'
const openDialog = () => fireEvent.click(screen.getByRole('button', { name: 'Identify' }))
const startButton = () => screen.queryByRole('button', { name: START })

afterEach(() => vi.restoreAllMocks())

describe('CertAuth', () => {
  it('renders nothing for a census without certificate auth, or once connected', () => {
    const plain = makeScope({
      election: { id: 'proc-1', orgAddress: ORG, census: { authFields: [], twoFaFields: [] } },
      cert: makeCert({ enabled: false }),
    })
    expect(renderCert(<CertAuth gatewayUrl='https://gw.example' />, plain).container).toBeEmptyDOMElement()

    const connected = makeScope({ connected: true, cert: makeCert({ status: 'connected' }) })
    expect(renderCert(<CertAuth gatewayUrl='https://gw.example' />, connected).container).toBeEmptyDOMElement()
  })

  it('opens a dialog with the certificate button and no national ID input', () => {
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, makeScope())
    openDialog()
    expect(screen.getByRole('dialog', { name: 'Digital certificate' })).toBeInTheDocument()
    expect(startButton()).toBeInTheDocument()
    expect(screen.getByRole('dialog').querySelector('input')).toBeNull()
  })

  it('blocks start until the required terms are accepted', async () => {
    const scope = makeScope()
    renderCert(<CertAuth gatewayUrl='https://gw.example' terms='I accept' requireTerms />, scope)
    openDialog()
    fireEvent.click(startButton()!)
    await waitFor(() => expect(screen.getByText('You must accept the terms to continue.')).toBeInTheDocument())
    expect(scope.cert.start).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(startButton()!)
    await waitFor(() => expect(scope.cert.start).toHaveBeenCalledTimes(1))
  })

  it('disables start until the browser was read', () => {
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, makeScope({ cert: makeCert({ ready: false }) }))
    openDialog()
    expect(startButton()).toBeDisabled()
  })

  it('says the certificate login is unavailable without a gateway, with no button', () => {
    renderCert(<CertAuth />, makeScope({ cert: makeCert({ available: false, ready: true }) }))
    openDialog()
    expect(screen.getByText('Signing in with a digital certificate is not available here.')).toBeInTheDocument()
    expect(startButton()).toBeNull()
  })

  it('says only that the login is unavailable in an in-app browser without a gateway', () => {
    renderCert(<CertAuth />, makeScope({ cert: makeCert({ available: false, inApp: 'android', androidIntentUrl: 'intent://x' }) }))
    openDialog()
    expect(screen.getByText('Signing in with a digital certificate is not available here.')).toBeInTheDocument()
    expect(screen.queryByText(/You opened this link inside an app/)).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open in your browser' })).toBeNull()
  })

  it('shows the in-app explanation and copy link, and the intent link only on Android', () => {
    const { unmount } = renderCert(
      <CertAuth gatewayUrl='https://gw.example' />,
      makeScope({ cert: makeCert({ inApp: 'android', androidIntentUrl: 'intent://vote.example/x' }) }),
    )
    openDialog()
    expect(screen.getByText(/You opened this link inside an app/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open in your browser' })).toHaveAttribute('href', 'intent://vote.example/x')
    expect(startButton()).toBeNull()
    unmount()

    renderCert(<CertAuth gatewayUrl='https://gw.example' />, makeScope({ cert: makeCert({ inApp: 'ios' }) }))
    openDialog()
    expect(screen.queryByRole('link', { name: 'Open in your browser' })).toBeNull()
  })

  it('shows the not-loaded notice and the copy button when the last login never came back', () => {
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, makeScope({ cert: makeCert({ unanswered: true }) }))
    openDialog()
    expect(screen.getByText(/The certificate page didn't load/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
  })

  it('shows a sticky gateway error with a retry and the restart hint, and opens by itself', () => {
    renderCert(
      <CertAuth gatewayUrl='https://gw.example' />,
      makeScope({
        cert: makeCert({
          status: 'error',
          error: { source: 'gateway', code: 'expired', kind: 'sticky', canRetry: true },
        }),
      }),
    )
    expect(screen.getByText('This certificate has expired. Get a new one from its issuer.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.getByText(/close every window of the browser/)).toBeInTheDocument()
  })

  it('shows a process error without a retry', () => {
    renderCert(
      <CertAuth gatewayUrl='https://gw.example' />,
      makeScope({
        cert: makeCert({
          status: 'error',
          error: { source: 'gateway', code: 'process_not_open', kind: 'process', canRetry: false },
        }),
      }),
    )
    expect(screen.getByText("This vote can't be accessed with a certificate right now.")).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('retries a retryable gateway error through start', async () => {
    const scope = makeScope({
      cert: makeCert({
        status: 'error',
        error: { source: 'gateway', code: 'rate_limited', kind: 'retryable', canRetry: true },
      }),
    })
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(scope.cert.start).toHaveBeenCalledTimes(1))
  })

  it('offers another device and the copy link when no certificate was selected', () => {
    renderCert(
      <CertAuth gatewayUrl='https://gw.example' />,
      makeScope({
        cert: makeCert({ status: 'error', error: { source: 'gateway', code: 'no_certificate', kind: 'sticky', canRetry: true } }),
      }),
    )
    expect(screen.getByText('Is your certificate on another device? Copy the link and open it there.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
  })

  it('shows the start form again with the terms after a mismatch', () => {
    renderCert(
      <CertAuth gatewayUrl='https://gw.example' terms='I accept' requireTerms />,
      makeScope({
        cert: makeCert({ status: 'error', error: { source: 'mismatch', code: 'mismatch', canRetry: true } }),
      }),
    )
    expect(screen.getByText("Your certificate sign-in didn't finish in this tab. Sign in again.")).toBeInTheDocument()
    expect(startButton()).toBeInTheDocument()
    expect(screen.getByRole('checkbox')).toBeInTheDocument()
  })

  it('shows the support reference of a gateway error', () => {
    const reference = 'a'.repeat(32)
    renderCert(
      <CertAuth gatewayUrl='https://gw.example' />,
      makeScope({
        cert: makeCert({
          status: 'error',
          error: { source: 'gateway', code: 'revoked', kind: 'sticky', ref: reference, canRetry: true },
        }),
      }),
    )
    expect(screen.getByText(`Support reference: ${reference}`)).toBeInTheDocument()
  })

  it('shows the signing-in status and a busy trigger while the code is redeemed', () => {
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, makeScope({ cert: makeCert({ status: 'redeeming' }) }))
    expect(screen.getByRole('button', { name: 'Identify' })).toHaveAttribute('aria-busy', 'true')
    openDialog()
    expect(screen.getByText('Signing you in…')).toBeInTheDocument()
  })

  it('sends the trimmed email to redeem and then shows the code form', async () => {
    // The challenge is pending once auth0 has sent the code; without it the code step resets to the start.
    const scope = makeScope({
      challengePending: true,
      cert: makeCert({ status: 'contact', twoFaFields: ['email'] }),
    })
    scope.cert.redeem.mockResolvedValue({})
    scope.election!.census.twoFaFields = ['email']
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope)

    // The dialog opens by itself on the contact step.
    const email = screen.getByLabelText(/^Email/)
    expect(email).toHaveAttribute('type', 'email')
    fireEvent.change(email, { target: { value: '  voter@example.org ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Receive Code' }))

    await waitFor(() => expect(scope.cert.redeem).toHaveBeenCalledWith({ email: 'voter@example.org' }))
    await waitFor(() => expect(screen.getByText('Enter the verification code')).toBeInTheDocument())
  })

  it('does not show the code form when the contact refuses the code, and reports the refusal', async () => {
    const scope = makeScope({ cert: makeCert({ status: 'contact', twoFaFields: ['phone'], redeem: vi.fn(async () => null) }) })
    const { setScope } = renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope)
    fireEvent.change(screen.getByLabelText(/^Phone/), { target: { value: '600000000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Receive Code' }))
    await waitFor(() => expect(scope.cert.redeem).toHaveBeenCalledWith({ phone: '600000000' }))
    expect(screen.queryByText('Enter the verification code')).toBeNull()

    // The hook reports the refusal: the code is spent, so the voter starts again.
    setScope({
      ...scope,
      cert: makeCert({
        status: 'error',
        twoFaFields: ['phone'],
        error: { source: 'redeem', code: 'code_refused_contact', canRetry: true },
      }),
    })
    expect(screen.getByText(/Your certificate sign-in expired, or the email or phone doesn't match/)).toBeInTheDocument()
    expect(screen.queryByText('Enter the verification code')).toBeNull()
  })

  it('opens only one dialog per process when two instances see the same answer', () => {
    renderCert(
      <>
        <CertAuth gatewayUrl='https://gw.example' />
        <CertAuth gatewayUrl='https://gw.example' />
      </>,
      makeScope({
        cert: makeCert({ status: 'error', error: { source: 'mismatch', code: 'mismatch', canRetry: true } }),
      }),
    )
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  it('hands the props to a custom CertAuthForm slot', () => {
    const CertAuthForm = vi.fn((_props: object) => null)
    renderCert(
      <CertAuth gatewayUrl='https://gw.example' />,
      makeScope(),
      { CertAuthForm } as unknown as ComponentsPartialDefinition,
    )
    openDialog()
    expect(CertAuthForm.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ submitLabel: START, submitDisabled: false, loading: false, hints: expect.any(Array) }),
    )
  })

  it('keeps the contact field, its value and the receive-code label while a 2FA code is redeemed', () => {
    const scope = makeScope({
      challengePending: false,
      cert: makeCert({ status: 'contact', twoFaFields: ['email'] }),
    })
    scope.election!.census.twoFaFields = ['email']
    const { setScope } = renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope)
    fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'voter@example.org' } })

    setScope({ ...scope, cert: makeCert({ status: 'redeeming', twoFaFields: ['email'] }) })
    expect(screen.getByLabelText(/^Email/)).toHaveValue('voter@example.org')
    expect(screen.getByRole('button', { name: 'Receive Code' })).toBeDisabled()
    expect(screen.queryByText('Signing you in…')).toBeNull()

    // A refusal that keeps the code: the voter corrects the contact in place.
    const cause = new VocdoniApiError(400, null, 'attempts', 40017)
    const error = { source: 'redeem', code: 'redeem_failed', canRetry: true, cause }
    setScope({ ...scope, cert: makeCert({ status: 'contact', twoFaFields: ['email'], error }) })
    expect(screen.getByLabelText(/^Email/)).toHaveValue('voter@example.org')
    expect(screen.getByRole('alert')).toHaveTextContent('Too many attempts. Please try again later.')
    expect(screen.getByRole('button', { name: 'Receive Code' })).toBeEnabled()
  })

  it('says it is signing in while a code without 2FA is redeemed', () => {
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, makeScope({ cert: makeCert({ status: 'redeeming' }) }))
    openDialog()
    expect(screen.getByText('Signing you in…')).toBeInTheDocument()
    expect(screen.queryByLabelText(/^Email/)).toBeNull()
  })

  it('opens the dialog when a code without 2FA is refused during its redeem', () => {
    const scope = makeScope({ cert: makeCert({ status: 'redeeming' }) })
    const { setScope } = renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope)
    expect(screen.queryByRole('dialog')).toBeNull()

    setScope({
      ...scope,
      cert: makeCert({ status: 'error', error: { source: 'redeem', code: 'code_refused', canRetry: true } }),
    })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('Your certificate sign-in expired. Sign in again.')).toBeInTheDocument()
  })

  const generic = "We couldn't sign you in with your certificate."
  it.each<[string, NonNullable<ReturnType<typeof makeCert>['error']>, string]>([
    [
      'rate limits keep their own sentence (40017)',
      { source: 'redeem', code: 'redeem_failed', canRetry: true, cause: new VocdoniApiError(429, null, 'rate limited', 40017) },
      'Too many attempts. Please try again later.',
    ],
    [
      'a failure without its own sentence keeps the generic certificate one',
      { source: 'redeem', code: 'redeem_failed', canRetry: true, cause: new Error('boom') },
      generic,
    ],
    [
      'a login that could not start shows the generic certificate sentence',
      { source: 'start', code: 'start_failed', canRetry: true, cause: new Error('no storage') },
      generic,
    ],
  ])('%s', (_name, error, message) => {
    renderCert(<CertAuth />, makeScope({ cert: makeCert({ status: 'error', error }) }))
    expect(screen.getByRole('alert')).toHaveTextContent(message)
  })

  it('stays closed after the voter closes an auto-opened dialog, until the trigger opens it', () => {
    const scope = makeScope({
      cert: makeCert({ status: 'error', error: { source: 'mismatch', code: 'mismatch', canRetry: true } }),
    })
    const { setScope } = renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(scope.cert.reset).toHaveBeenCalledTimes(1)

    // The reset clears the error, so the status is idle and the dialog does not reopen by itself.
    setScope({ ...scope, cert: makeCert({ status: 'idle' }) })
    expect(screen.queryByRole('dialog')).toBeNull()

    openDialog()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('resets a process error the voter closes, so a remount stays closed and reopening starts over', () => {
    const scope = makeScope({
      cert: makeCert({ status: 'error', error: { source: 'gateway', code: 'process_not_open', kind: 'process', canRetry: false } }),
    })
    const { unmount } = renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(scope.cert.reset).toHaveBeenCalledTimes(1)

    unmount()
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, makeScope({ cert: makeCert({ status: 'idle' }) }))
    expect(screen.queryByRole('dialog')).toBeNull()
    openDialog()
    expect(startButton()).toBeInTheDocument()
    expect(screen.queryByText("This vote can't be accessed with a certificate right now.")).toBeNull()
  })

  it('keeps the waiting 2FA code when the voter closes the contact dialog', () => {
    const scope = makeScope({
      election: { id: 'proc-1', orgAddress: ORG, census: { authFields: [], twoFaFields: ['email'], certAuth: true } },
      cert: makeCert({ status: 'contact', twoFaFields: ['email'] }),
    })
    renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(scope.cert.reset).not.toHaveBeenCalled()
  })

  it('a dialog opened by hand takes the auto-open claim, so a later error opens no second dialog', () => {
    const scope = makeScope({ cert: makeCert({ status: 'idle' }) })
    const { setScope } = renderCert(
      <>
        <CertAuth gatewayUrl='https://gw.example' />
        <CertAuth gatewayUrl='https://gw.example' />
      </>,
      scope,
    )
    const error = { source: 'mismatch' as const, code: 'mismatch', canRetry: true }
    setScope({ ...scope, cert: makeCert({ status: 'error', error }) })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    setScope({ ...scope, cert: makeCert({ status: 'idle' }) })
    fireEvent.click(screen.getAllByRole('button', { name: 'Identify' })[1])
    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    setScope({ ...scope, cert: makeCert({ status: 'error', error }) })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  it('keeps the modal slot rendered with isOpen false once connected', () => {
    const CspAuthModal = vi.fn((_props: { isOpen: boolean }) => null)
    const scope = makeScope({ cert: makeCert({ status: 'idle' }) })
    const { setScope } = renderCert(<CertAuth gatewayUrl='https://gw.example' />, scope, {
      CspAuthModal,
    } as unknown as ComponentsPartialDefinition)
    openDialog()
    expect(CspAuthModal.mock.lastCall?.[0]).toEqual(expect.objectContaining({ isOpen: true }))

    setScope({ ...scope, connected: true, cert: makeCert({ status: 'connected' }) })
    expect(CspAuthModal.mock.lastCall?.[0]).toEqual(expect.objectContaining({ isOpen: false }))
    expect(screen.queryByRole('button', { name: 'Identify' })).toBeNull()
  })

  it.each<[string, (children: ReactNode) => ReactNode]>([
    ['with their own sessions', (children) => children],
    ['under a shared CspAuthSession', (children) => <CspAuthSession>{children}</CspAuthSession>],
  ])('moves the focus to the paired Logout when the dialog was open on connecting, %s', (_name, wrap) => {
    const scope = makeScope({ cert: makeCert({ status: 'idle' }) })
    const { setScope } = renderCert(
      wrap(
        <>
          <CertAuth gatewayUrl='https://gw.example' />
          <CspAuth />
        </>,
      ),
      scope,
    )
    openDialog()
    setScope({ ...scope, connected: true, cert: makeCert({ status: 'connected' }) })
    expect(screen.getByRole('button', { name: 'Logout' })).toHaveFocus()
  })

  it('does not move the focus on connecting when no certificate dialog was open', () => {
    const scope = makeScope({ cert: makeCert({ status: 'idle' }) })
    const { setScope } = renderCert(
      <>
        <CertAuth gatewayUrl='https://gw.example' />
        <CspAuth />
      </>,
      scope,
    )
    setScope({ ...scope, connected: true, cert: makeCert({ status: 'connected' }) })
    expect(screen.getByRole('button', { name: 'Logout' })).not.toHaveFocus()
    expect(document.activeElement).toBe(document.body)
  })

  it('lets a surviving instance auto-open once the instance that owned the process has unmounted', () => {
    const scope = makeScope({ cert: makeCert({ status: 'idle' }) })
    const Pair = ({ showFirst }: { showFirst: boolean }) => (
      <>
        {showFirst ? <CertAuth gatewayUrl='https://gw.example' /> : null}
        <CertAuth gatewayUrl='https://gw.example' />
      </>
    )
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const tree = (value: ElectionScope, showFirst: boolean) => (
      <QueryClientProvider client={queryClient}>
        <electionScope.context.Provider value={value}>
          <Pair showFirst={showFirst} />
        </electionScope.context.Provider>
      </QueryClientProvider>
    )
    const view = renderWithComponents(tree(scope, true))

    // The first instance claims the process when the status asks for the voter's attention, and opens.
    view.rerender(tree({ ...scope, cert: makeCert({ status: 'error', error: { source: 'start', code: 'start_failed', canRetry: true } }) }, true))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)

    view.rerender(tree({ ...scope, cert: makeCert({ status: 'error', error: { source: 'start', code: 'start_failed', canRetry: true } }) }, false))
    expect(screen.queryByRole('dialog')).toBeNull()

    // A new status is a new request for attention: the surviving instance claims it now.
    view.rerender(tree({ ...scope, cert: makeCert({ status: 'contact', twoFaFields: ['email'] }) }, false))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
