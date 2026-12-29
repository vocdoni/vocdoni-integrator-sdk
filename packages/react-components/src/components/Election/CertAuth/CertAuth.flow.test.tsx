import { certAuthStorageKey } from '@vocdoni/api-client'
import { ClientProvider, ElectionProvider, useElectionAuth } from '@vocdoni/react-providers'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { type ReactNode } from 'react'
import { beforeEach, describe, expect, it } from 'vitest'
import { mockProcess } from '../../../../../../mocks/handlers'
import { server } from '../../../../../../mocks/server'
import { renderWithComponents } from '../../../test-utils'
import { CspAuth } from '../CspAuth/CspAuth'
import { CspAuthSession } from '../CspAuth/CspAuthSession'
import { CertAuth } from './CertAuth'

const GATEWAY = 'https://gateway.example'
const CODE = 'c'.repeat(43)
const VERIFIER = 'v'.repeat(43)
const STATE = 's'.repeat(16)
const START = 'Sign in with a digital certificate'

type Body = Record<string, unknown>

// Each test gets its own process: the return and the flow live per process, and the store is module-level.
const processOf = (n: number) => n.toString(16).padStart(24, '0')

/** The flow a login of this tab stored before it left for the gateway, and the gateway's return to this page. */
const returnFromGateway = (id: string) => {
  sessionStorage.setItem(
    certAuthStorageKey(id),
    JSON.stringify({ state: STATE, codeVerifier: VERIFIER, startedAt: Date.now(), loadId: 'earlier' }),
  )
  window.history.replaceState(null, '', `/#certCode=${CODE}&state=${STATE}`)
}

/** Records the bodies of the step 0 and step 1 requests, and answers each with `step0` or `step1`. */
const answerSteps = ({
  step0 = { authToken: 'pending-token', coolDownTime: 30000 },
  step1 = { authToken: 'final-token', weight: '1' },
}: { step0?: Body | number; step1?: Body | number } = {}) => {
  const step0Bodies: Body[] = []
  const step1Bodies: Body[] = []
  const respond = (answer: Body | number) =>
    typeof answer === 'number'
      ? HttpResponse.json({ error: 'refused', code: answer }, { status: 401 })
      : HttpResponse.json(answer)
  server.use(
    http.post('http://localhost/processes/:id/auth/0', async ({ request }) => {
      step0Bodies.push((await request.json()) as Body)
      return respond(step0)
    }),
    http.post('http://localhost/processes/:id/auth/1', async ({ request }) => {
      step1Bodies.push((await request.json()) as Body)
      return respond(step1)
    }),
  )
  return { step0Bodies, step1Bodies }
}

/** Holds the step 0 answer until `release()`, so the test can look at the screen while the request is in flight. */
const holdStep0 = () => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const bodies: Body[] = []
  server.use(
    http.post('http://localhost/processes/:id/auth/0', async ({ request }) => {
      bodies.push((await request.json()) as Body)
      await gate
      return HttpResponse.json({ authToken: 'pending-token', coolDownTime: 30000 })
    }),
  )
  return { bodies, release }
}

beforeEach(() => {
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
  server.use(
    http.get('http://localhost/processes/:id', ({ params }) =>
      HttpResponse.json({
        ...mockProcess,
        id: params.id as string,
        census: { authFields: [], twoFaFields: ['email'], certAuth: true },
      }),
    ),
  )
})

const layouts: [string, (children: ReactNode) => ReactNode][] = [
  ['without a shared session', (children) => children],
  ['under a shared CspAuthSession', (children) => <CspAuthSession>{children}</CspAuthSession>],
]

describe.each(layouts)('CertAuth 2FA journey %s', (_name, wrap) => {
  // Mounts the page's identify buttons for process `id`, and returns the election auth to call clear() on.
  const mountPage = (id: string) => {
    const auth: { current?: ReturnType<typeof useElectionAuth> } = {}
    function Probe() {
      auth.current = useElectionAuth()
      return null
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const view = renderWithComponents(
      <QueryClientProvider client={queryClient}>
        <ClientProvider apiUrl='http://localhost'>
          <ElectionProvider id={id}>
            {wrap(
              <>
                <CertAuth gatewayUrl={GATEWAY} />
                <CspAuth />
                <Probe />
              </>,
            )}
          </ElectionProvider>
        </ClientProvider>
      </QueryClientProvider>,
    )
    return { ...view, auth }
  }

  const sendContact = async (email: string) => {
    fireEvent.change(await screen.findByLabelText(/^Email/), { target: { value: email } })
    fireEvent.click(screen.getByRole('button', { name: 'Receive Code' }))
  }

  it('redeems the code with the contact, connects on the 6-digit code, and leaves Logout beside a CspAuth', async () => {
    const id = processOf(1)
    returnFromGateway(id)
    const { step0Bodies, step1Bodies } = answerSteps()
    mountPage(id)

    // The dialog opens by itself on the returned 2FA code.
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await sendContact('voter@example.org')

    expect(await screen.findByLabelText('Enter the verification code')).toBeInTheDocument()
    expect(step0Bodies).toEqual([{ certCode: CODE, codeVerifier: VERIFIER, email: 'voter@example.org' }])

    fireEvent.change(screen.getByLabelText('Enter the verification code'), { target: { value: '123456' } })
    await waitFor(() => expect(step1Bodies).toHaveLength(1))
    expect(step1Bodies[0]).toEqual({ authToken: 'pending-token', authData: ['123456'] })

    expect(await screen.findByRole('button', { name: 'Logout' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Identify' })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('brings the start form back when the challenge is cleared at the code step', async () => {
    const id = processOf(2)
    returnFromGateway(id)
    answerSteps()
    const { auth } = mountPage(id)

    await sendContact('voter@example.org')
    expect(await screen.findByLabelText('Enter the verification code')).toBeInTheDocument()

    act(() => auth.current?.clear())

    expect(await screen.findByRole('button', { name: START })).toBeInTheDocument()
    expect(screen.queryByLabelText('Enter the verification code')).toBeNull()
  })

  it('reports a refused contact with no code form, and keeps the start form for a new login', async () => {
    const id = processOf(3)
    returnFromGateway(id)
    answerSteps({ step0: 40802 })
    mountPage(id)

    await sendContact('voter@example.org')

    expect(
      await screen.findByText(/Your certificate sign-in expired, or the email or phone doesn't match/),
    ).toBeInTheDocument()
    expect(screen.queryByLabelText('Enter the verification code')).toBeNull()
    expect(screen.getByRole('button', { name: START })).toBeInTheDocument()
  })

  it('keeps the contact field and its value while the contact is redeemed, and shows the code form after', async () => {
    const id = processOf(4)
    returnFromGateway(id)
    const held = holdStep0()
    mountPage(id)

    await sendContact('voter@example.org')
    await waitFor(() => expect(held.bodies).toHaveLength(1))

    // The request is in flight: the field keeps the typed contact and the button is busy.
    expect(screen.getByLabelText(/^Email/)).toHaveValue('voter@example.org')
    expect(screen.getByRole('button', { name: 'Receive Code' })).toBeDisabled()
    expect(screen.queryByText('Signing you in…')).toBeNull()

    act(() => held.release())
    expect(await screen.findByLabelText('Enter the verification code')).toBeInTheDocument()
  })
})

describe('CertAuth on a return without 2FA', () => {
  it('redeems the returned code once, strips the fragment, and renders nothing once connected', async () => {
    const id = processOf(10)
    returnFromGateway(id)
    const { step0Bodies } = answerSteps({ step0: { authToken: 'cert-token' } })
    server.use(
      http.get('http://localhost/processes/:id', () =>
        HttpResponse.json({ ...mockProcess, id, census: { authFields: [], twoFaFields: [], certAuth: true } }),
      ),
    )
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const { container } = renderWithComponents(
      <QueryClientProvider client={queryClient}>
        <ClientProvider apiUrl='http://localhost'>
          <ElectionProvider id={id}>
            <CertAuth gatewayUrl={GATEWAY} />
          </ElectionProvider>
        </ClientProvider>
      </QueryClientProvider>,
    )

    // Empty before the election loads too, so wait for the one request first.
    await waitFor(() => expect(step0Bodies).toHaveLength(1))
    await waitFor(() => expect(container).toBeEmptyDOMElement())
    expect(step0Bodies).toEqual([{ certCode: CODE, codeVerifier: VERIFIER }])
    expect(window.location.hash).toBe('')
  })
})
