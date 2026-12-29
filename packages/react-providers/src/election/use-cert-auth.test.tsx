import { certAuthStorageKey } from '@vocdoni/api-client'
import { act, render, renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { renderToString } from 'react-dom/server'
import type { VotingProcessResponse } from '@vocdoni/api-types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockProcess } from '../../../../mocks/handlers'
import { server } from '../../../../mocks/server'
import { TestProvider } from '../test-utils'
import { ElectionProvider, useElection } from './ElectionProvider'
import { resetCertAuthStore, setCertAuthFlow } from './cert-auth-store'
import { useCertAuth, type CertAuthValue, type UseCertAuthOptions } from './use-cert-auth'
import { useElectionAuth, type ElectionAuthContextValue } from './use-election-auth'

const GATEWAY = 'https://gateway.example'
const CODE = 'c'.repeat(43)
const VERIFIER = 'v'.repeat(43)
const STATE = 's'.repeat(16)
const ID = mockProcess.id
const OTHER = 'e'.repeat(24)
const KEY = certAuthStorageKey(ID)

/** A flow stored by an earlier page load, as startCertAuth leaves it before the voter goes to the gateway. */
function storeFlow(extra: Record<string, unknown> = {}) {
  sessionStorage.setItem(
    KEY,
    JSON.stringify({ state: STATE, codeVerifier: VERIFIER, startedAt: Date.now(), loadId: 'earlier', ...extra }),
  )
}

function returnTo(fragment: string, state: unknown = window.history.state) {
  window.history.replaceState(state, '', `/${fragment}`)
}

function certCensus({ twoFa = false } = {}) {
  server.use(
    http.get('http://localhost/processes/:id', ({ params }) =>
      HttpResponse.json({
        ...mockProcess,
        id: params.id as string,
        census: { authFields: ['nationalId'], twoFaFields: twoFa ? ['email'] : [], certAuth: true },
      }),
    ),
  )
}

/** Records the bodies of the step-0 requests and answers with `response`. */
function captureAuth0(response: Record<string, unknown> | number = { authToken: 'cert-token' }) {
  const bodies: Record<string, unknown>[] = []
  server.use(
    http.post('http://localhost/processes/:id/auth/0', async ({ request }) => {
      bodies.push((await request.json()) as Record<string, unknown>)
      if (typeof response === 'number') return HttpResponse.json({ error: 'refused', code: response }, { status: 401 })
      return HttpResponse.json(response)
    }),
  )
  return bodies
}

/** Holds the step-0 answers until `release()`, so a test can act while the request is in flight. */
function holdAuth0() {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const bodies: Record<string, unknown>[] = []
  server.use(
    http.post('http://localhost/processes/:id/auth/0', async ({ request }) => {
      bodies.push((await request.json()) as Record<string, unknown>)
      await gate
      return HttpResponse.json({ authToken: 'cert-token' })
    }),
  )
  return { bodies, release }
}

/** Mounts the hook under a process id that can change, for the process-change cases. */
function mountCertAuth(id: string, options: UseCertAuthOptions = { gatewayUrl: GATEWAY }) {
  const latest: { current?: { cert: CertAuthValue; auth: ElectionAuthContextValue } } = {}
  function Probe() {
    latest.current = { cert: useCertAuth(options), auth: useElectionAuth() }
    return null
  }
  const tree = (current: string) => (
    <TestProvider>
      <ElectionProvider id={current}>
        <Probe />
      </ElectionProvider>
    </TestProvider>
  )
  const view = render(tree(id))
  return { latest, rerender: (next: string) => view.rerender(tree(next)), unmount: view.unmount }
}

// `strict` runs every effect of the mount twice, with the election loaded from the start so that the
// effects that need the process are covered. RTL's option is needed: a StrictMode in `wrapper` runs them once.
function renderCertAuth(options: UseCertAuthOptions = { gatewayUrl: GATEWAY }, { strict = false } = {}) {
  const census = { authFields: ['nationalId'], twoFaFields: [], certAuth: true }
  const election = { ...mockProcess, id: ID, census } as unknown as VotingProcessResponse
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <TestProvider>
      <ElectionProvider {...(strict ? { election } : { id: ID })}>{children}</ElectionProvider>
    </TestProvider>
  )
  return renderHook(
    () => ({ cert: useCertAuth(options), election: useElection(), auth: useElectionAuth() }),
    { wrapper, reactStrictMode: strict },
  )
}

describe('useCertAuth', () => {
  beforeEach(() => {
    resetCertAuthStore()
    sessionStorage.clear()
    window.history.replaceState(null, '', '/')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    delete (navigator as { userAgent?: string }).userAgent
  })

  describe('return with a code', () => {
    it('redeems the code once, strips the fragment and connects', async () => {
      certCensus()
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`, { kept: true })
      const bodies = captureAuth0()
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('connected'))
      expect(bodies).toEqual([{ certCode: CODE, codeVerifier: VERIFIER }])
      expect(window.location.hash).toBe('')
      expect(window.history.state).toEqual({ kept: true })
      expect(sessionStorage.getItem(KEY)).toBeNull()
    })

    it('sends the code once under StrictMode', async () => {
      certCensus()
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      const bodies = captureAuth0()
      const { result } = renderCertAuth({ gatewayUrl: GATEWAY }, { strict: true })
      await waitFor(() => expect(result.current.cert.status).toBe('connected'))
      expect(bodies).toHaveLength(1)
    })

    it('sends the code once to two instances of the hook', async () => {
      certCensus()
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      const bodies = captureAuth0()
      const { result } = renderHook(
        () => ({ a: useCertAuth({ gatewayUrl: GATEWAY }), b: useCertAuth({ gatewayUrl: GATEWAY }), election: useElection() }),
        { wrapper: ({ children }) => <TestProvider><ElectionProvider id={ID}>{children}</ElectionProvider></TestProvider> },
      )
      await waitFor(() => expect(result.current.a.status).toBe('connected'))
      expect(result.current.b.status).toBe('connected')
      expect(bodies).toHaveLength(1)
    })

    it('keeps an unredeemed 2FA code across a remount', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      const first = renderCertAuth()
      await waitFor(() => expect(first.result.current.cert.status).toBe('contact'))
      first.unmount()
      const second = renderCertAuth()
      await waitFor(() => expect(second.result.current.cert.status).toBe('contact'))
    })
  })

  it('leaves the fragment alone and sends nothing for a non-certificate census', async () => {
    returnTo(`#certCode=${CODE}&state=${STATE}`)
    storeFlow()
    const bodies = captureAuth0()
    const { result } = renderCertAuth()
    await waitFor(() => expect(result.current.election.election).not.toBeNull())
    expect(result.current.cert.enabled).toBe(false)
    expect(result.current.cert.status).toBe('disabled')
    expect(window.location.hash).toBe(`#certCode=${CODE}&state=${STATE}`)
    expect(bodies).toEqual([])
  })

  describe('error return', () => {
    it.each([
      ['expired', true],
      ['internal', true],
      ['process_not_open', false],
      ['made_up', false],
    ])('gateway error %s gives canRetry %s', async (code, canRetry) => {
      certCensus()
      storeFlow()
      returnTo(`#certError=${code}&ref=${'a'.repeat(32)}&state=${STATE}`)
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('error'))
      expect(result.current.cert.error).toMatchObject({
        source: 'gateway',
        code,
        kind: expect.any(String),
        ref: 'a'.repeat(32),
        canRetry,
      })
    })

    it('reports the gateway kind and reference', async () => {
      certCensus()
      storeFlow()
      returnTo(`#certError=expired&ref=${'a'.repeat(32)}&state=${STATE}`)
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.error).not.toBeNull())
      expect(result.current.cert.error?.kind).toBe('sticky')
    })
  })

  it('reports a mismatched state without sending anything', async () => {
    certCensus()
    returnTo(`#certCode=${CODE}&state=${STATE}`)
    const bodies = captureAuth0()
    const { result } = renderCertAuth()
    await waitFor(() => expect(result.current.cert.status).toBe('error'))
    expect(result.current.cert.error).toMatchObject({ source: 'mismatch', code: 'mismatch', canRetry: true })
    expect(bodies).toEqual([])
  })

  describe('2FA census', () => {
    it('waits for the contact, sends it with the code, then confirms the challenge', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      const bodies = captureAuth0()
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('contact'))
      expect(bodies).toEqual([])

      await act(async () => {
        await result.current.cert.redeem({ email: 'voter@example.com' })
      })
      expect(bodies).toEqual([{ certCode: CODE, codeVerifier: VERIFIER, email: 'voter@example.com' }])
      expect(result.current.cert.status).toBe('challenge')
      expect(result.current.cert.contact).toEqual({ email: 'voter@example.com' })

      await act(async () => {
        await result.current.auth.auth1(['123456'])
      })
      expect(result.current.cert.status).toBe('connected')
      expect(sessionStorage.getItem(KEY)).toBeNull()
      expect(result.current.cert.contact).toEqual({})
      expect(await result.current.cert.redeem({ email: 'voter@example.com' })).toBeNull()
      expect(bodies).toHaveLength(1)
    })

    it('calls the gateway code once when redeem is called twice', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      const bodies = captureAuth0()
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('contact'))
      await act(async () => {
        await Promise.all([
          result.current.cert.redeem({ email: 'voter@example.com' }),
          result.current.cert.redeem({ email: 'voter@example.com' }),
        ])
      })
      expect(bodies).toHaveLength(1)
    })

    it.each([
      [40802, {}, 'code_refused'],
      [40029, { email: 'voter@example.com' }, 'code_refused_contact'],
      [40802, { phone: '+34600000000' }, 'code_refused_contact'],
    ])('a refusal %s with contact %j gives %s', async (code, contact, expected) => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      captureAuth0(code)
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('contact'))
      await act(async () => {
        await result.current.cert.redeem(contact)
      })
      expect(result.current.cert.status).toBe('error')
      expect(result.current.cert.error).toMatchObject({ source: 'redeem', code: expected })
    })

    it('keeps the API error as the cause of an unexpected failure', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      captureAuth0(40017)
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('contact'))
      await act(async () => {
        await result.current.cert.redeem({})
      })
      expect(result.current.cert.error?.cause).toMatchObject({ code: 40017 })
    })

    it('reports a network failure as redeem_failed', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      server.use(http.post('http://localhost/processes/:id/auth/0', () => HttpResponse.error()))
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('contact'))
      await act(async () => {
        await result.current.cert.redeem({})
      })
      expect(result.current.cert.error?.code).toBe('redeem_failed')
      expect(result.current.cert.status).toBe('error')
    })

    it.each([40017, 40103, 40037, 50302])(
      'keeps the code after a refusal %s: the contact can be corrected and redeemed again',
      async (code) => {
        certCensus({ twoFa: true })
        storeFlow()
        returnTo(`#certCode=${CODE}&state=${STATE}`)
        captureAuth0(code)
        const { result } = renderCertAuth()
        await waitFor(() => expect(result.current.cert.status).toBe('contact'))
        await act(async () => {
          await result.current.cert.redeem({ email: 'wrong@example.com' })
        })
        expect(result.current.cert.status).toBe('contact')
        expect(result.current.cert.error).toMatchObject({ source: 'redeem', code: 'redeem_failed', canRetry: true })
        expect(result.current.cert.error?.cause).toMatchObject({ code })

        const retried = captureAuth0()
        await act(async () => {
          await result.current.cert.redeem({ email: 'voter@example.com' })
        })
        expect(retried).toEqual([{ certCode: CODE, codeVerifier: VERIFIER, email: 'voter@example.com' }])
        expect(result.current.cert.error).toBeNull()
        expect(result.current.cert.status).toBe('challenge')
      },
    )

    it('drops the kept code on reset', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      captureAuth0(40017)
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('contact'))
      await act(async () => {
        await result.current.cert.redeem({ email: 'voter@example.com' })
      })
      act(() => result.current.cert.reset())
      expect(result.current.cert.status).toBe('idle')
      expect(result.current.cert.error).toBeNull()
    })

    it('does not keep the code of a census without 2FA: no resend loop', async () => {
      certCensus()
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      const bodies = captureAuth0(40017)
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('error'))
      expect(result.current.cert.error).toMatchObject({ source: 'redeem', code: 'redeem_failed' })
      expect(bodies).toHaveLength(1)
    })
  })

  describe('start', () => {
    it('navigates to the gateway with a fresh subdomain and the voting page as return', async () => {
      certCensus()
      const navigate = vi.fn()
      const { result } = renderCertAuth({ gatewayUrl: GATEWAY, language: 'es-ES', navigate })
      await waitFor(() => expect(result.current.cert.status).toBe('idle'))
      await act(async () => {
        await result.current.cert.start()
      })
      expect(navigate).toHaveBeenCalledTimes(1)
      const url = new URL(navigate.mock.calls[0][0] as string)
      expect(url.hostname).toMatch(/^[a-z2-7]{26}\.gateway\.example$/)
      expect(url.pathname).toBe('/v1/auth')
      expect(url.searchParams.get('processId')).toBe(ID)
      expect(url.searchParams.get('returnUrl')).toBe(`${window.location.origin}/`)
      expect(url.searchParams.get('lang')).toBe('es')
      expect(result.current.cert.status).toBe('starting')
    })

    it('goes back to idle when the page is shown again', async () => {
      certCensus()
      const navigate = vi.fn()
      const { result } = renderCertAuth({ gatewayUrl: GATEWAY, navigate })
      await waitFor(() => expect(result.current.cert.status).toBe('idle'))
      await act(async () => {
        await result.current.cert.start()
      })
      act(() => {
        window.dispatchEvent(new Event('pageshow'))
      })
      expect(result.current.cert.status).toBe('idle')
    })

    it('reports a throwing navigation as a start failure', async () => {
      certCensus()
      const navigate = vi.fn(() => {
        throw new Error('blocked')
      })
      const { result } = renderCertAuth({ gatewayUrl: GATEWAY, navigate })
      await waitFor(() => expect(result.current.cert.status).toBe('idle'))
      await act(async () => {
        await result.current.cert.start()
      })
      expect(result.current.cert.error).toMatchObject({ source: 'start', code: 'start_failed', canRetry: true })
      expect(result.current.cert.error?.cause).toEqual(new Error('blocked'))
    })

    it('does nothing without a gateway URL', async () => {
      certCensus()
      const navigate = vi.fn()
      const { result } = renderCertAuth({ navigate })
      await waitFor(() => expect(result.current.cert.status).toBe('idle'))
      expect(result.current.cert.available).toBe(false)
      await act(async () => {
        await result.current.cert.start()
      })
      expect(navigate).not.toHaveBeenCalled()
    })

    it('forgets a started attempt when reset is called before it resolves', async () => {
      certCensus()
      const navigate = vi.fn()
      const { result } = renderCertAuth({ gatewayUrl: GATEWAY, navigate })
      await waitFor(() => expect(result.current.cert.status).toBe('idle'))
      let pending: Promise<void> = Promise.resolve()
      act(() => {
        pending = result.current.cert.start()
        result.current.cert.reset()
      })
      await act(async () => {
        await pending
      })
      expect(navigate).not.toHaveBeenCalled()
      expect(result.current.cert.status).toBe('idle')
    })
  })

  describe('unanswered', () => {
    // Every value `unanswered` takes from the mount until the election has loaded and its effects have run.
    const mountUnanswered = async (key?: string) => {
      const seen: boolean[] = []
      function Probe() {
        const cert = useCertAuth({ gatewayUrl: GATEWAY })
        seen.push(cert.unanswered)
        return <span>{cert.enabled ? 'loaded' : 'loading'}</span>
      }
      const tree = (probeKey?: string) => (
        <TestProvider>
          <ElectionProvider id={ID}>
            <Probe key={probeKey} />
          </ElectionProvider>
        </TestProvider>
      )
      const view = render(tree(key))
      await view.findByText('loaded')
      await act(async () => {})
      return { ...view, seen, remount: (next: string) => act(async () => view.rerender(tree(next))) }
    }

    it.each([
      ['in the same page load', () => {}],
      ['on another page load', resetCertAuthStore],
    ])('is true for a flow stored by an earlier page load, and never again after a remount %s', async (_name, between) => {
      certCensus()
      storeFlow()
      const first = await mountUnanswered()
      expect(first.seen.at(-1)).toBe(true)
      first.unmount()
      between()
      const again = await mountUnanswered()
      expect(again.seen).not.toContain(true)
    })

    it('is not told to a hook that replaces the last one in the same commit', async () => {
      certCensus()
      storeFlow()
      const view = await mountUnanswered('a')
      expect(view.seen.at(-1)).toBe(true)
      const before = view.seen.length
      await view.remount('b')
      expect(view.seen.length).toBeGreaterThan(before)
      expect(view.seen.slice(before)).not.toContain(true)
    })

    it('is kept under StrictMode, which runs the effects of one mount twice', async () => {
      certCensus()
      storeFlow()
      const { result } = renderCertAuth({ gatewayUrl: GATEWAY }, { strict: true })
      await act(async () => {})
      expect(result.current.cert.unanswered).toBe(true)
    })

    it('is true after a restored page that had a login started', async () => {
      certCensus()
      const { result } = renderCertAuth({ gatewayUrl: GATEWAY, navigate: vi.fn() })
      await waitFor(() => expect(result.current.cert.status).toBe('idle'))
      await act(async () => {
        await result.current.cert.start()
      })
      act(() => {
        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      })
      expect(result.current.cert.unanswered).toBe(true)
    })
  })

  describe('in-app browsers', () => {
    const setUserAgent = (userAgent: string) =>
      Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true })

    it('reports an iOS in-app browser without an intent link', async () => {
      certCensus()
      setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Instagram 300.0')
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.ready).toBe(true))
      expect(result.current.cert.inApp).toBe('ios')
      expect(result.current.cert.androidIntentUrl).toBeNull()
    })

    it('gives an Android in-app browser an intent link for the page', async () => {
      certCensus()
      setUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36')
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.ready).toBe(true))
      expect(result.current.cert.inApp).toBe('android')
      expect(result.current.cert.pageUrl).toBe(`${window.location.origin}/`)
      expect(result.current.cert.androidIntentUrl).toBe(`intent://${window.location.host}/#Intent;scheme=https;end`)
    })

    it.each([
      ['/ca/processes/x', '/ca/processes/x'],
      ['https://', '/'],
    ])('resolves the returnUrl %s against the page', async (returnUrl, path) => {
      certCensus()
      setUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36')
      const { result } = renderCertAuth({ returnUrl })
      await waitFor(() => expect(result.current.cert.ready).toBe(true))
      expect(result.current.cert.pageUrl).toBe(`${window.location.origin}${path}`)
      expect(result.current.cert.androidIntentUrl).toBe(`intent://${window.location.host}${path}#Intent;scheme=https;end`)
    })
  })

  describe('leaving a flow in flight', () => {
    it('reset during a 2FA redeem drops its answer', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      const hold = holdAuth0()
      const view = mountCertAuth(ID)
      await waitFor(() => expect(view.latest.current?.cert.status).toBe('contact'))
      let pending: Promise<unknown> = Promise.resolve()
      act(() => {
        pending = view.latest.current!.cert.redeem({ email: 'voter@example.com' })
        view.latest.current!.cert.reset()
      })
      hold.release()
      await act(async () => {
        expect(await pending).toBeNull()
      })
      expect(view.latest.current?.cert.status).toBe('idle')
      expect(view.latest.current?.cert.contact).toEqual({})
    })

    it('reset during a 2FA redeem that is then refused does not bring the kept code back', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      captureAuth0(40017)
      const view = mountCertAuth(ID)
      await waitFor(() => expect(view.latest.current?.cert.status).toBe('contact'))
      let pending: Promise<unknown> = Promise.resolve()
      act(() => {
        pending = view.latest.current!.cert.redeem({ email: 'voter@example.com' })
        view.latest.current!.cert.reset()
      })
      await act(async () => {
        expect(await pending).toBeNull()
      })
      expect(view.latest.current?.cert.status).toBe('idle')
      expect(view.latest.current?.cert.error).toBeNull()
    })

    it('a start still in flight when the process changes does not navigate', async () => {
      certCensus()
      const navigate = vi.fn()
      const view = mountCertAuth(ID, { gatewayUrl: GATEWAY, navigate })
      await waitFor(() => expect(view.latest.current?.cert.status).toBe('idle'))
      let pending: Promise<void> = Promise.resolve()
      act(() => {
        pending = view.latest.current!.cert.start()
        view.rerender(OTHER)
      })
      await act(async () => {
        await pending
      })
      expect(navigate).not.toHaveBeenCalled()
      view.rerender(ID)
      await waitFor(() => expect(view.latest.current?.cert.status).toBe('idle'))
    })

    it('a start that never unloads the page is ended when its last hook unmounts', async () => {
      certCensus()
      const view = mountCertAuth(ID, { gatewayUrl: GATEWAY, navigate: vi.fn() })
      await waitFor(() => expect(view.latest.current?.cert.status).toBe('idle'))
      await act(async () => {
        await view.latest.current!.cert.start()
      })
      expect(view.latest.current?.cert.status).toBe('starting')
      view.unmount()
      const again = mountCertAuth(ID, { gatewayUrl: GATEWAY, navigate: vi.fn() })
      await waitFor(() => expect(again.latest.current?.cert.status).toBe('idle'))
    })

    it('start forgets the contact of an earlier challenge', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      captureAuth0()
      const view = mountCertAuth(ID, { gatewayUrl: GATEWAY, navigate: vi.fn() })
      await waitFor(() => expect(view.latest.current?.cert.status).toBe('contact'))
      await act(async () => {
        await view.latest.current!.cert.redeem({ email: 'voter@example.com' })
      })
      expect(view.latest.current?.cert.contact).toEqual({ email: 'voter@example.com' })
      await act(async () => {
        await view.latest.current!.cert.start()
      })
      expect(view.latest.current?.cert.contact).toEqual({})
    })

    it('the contact of a 2FA challenge is dropped when the challenge is cleared', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      captureAuth0()
      const { result } = renderCertAuth()
      await waitFor(() => expect(result.current.cert.status).toBe('contact'))
      await act(async () => {
        await result.current.cert.redeem({ email: 'voter@example.com' })
      })
      expect(result.current.cert.contact).toEqual({ email: 'voter@example.com' })
      act(() => {
        result.current.auth.clear()
      })
      expect(result.current.cert.status).toBe('idle')
      expect(result.current.cert.contact).toEqual({})
    })

    it('a redeem still in flight when the process changes leaves the old process idle', async () => {
      certCensus({ twoFa: true })
      storeFlow()
      returnTo(`#certCode=${CODE}&state=${STATE}`)
      const hold = holdAuth0()
      const view = mountCertAuth(ID)
      await waitFor(() => expect(view.latest.current?.cert.status).toBe('contact'))
      let pending: Promise<unknown> = Promise.resolve()
      act(() => {
        pending = view.latest.current!.cert.redeem({ email: 'voter@example.com' })
        view.rerender(OTHER)
      })
      hold.release()
      await act(async () => {
        expect(await pending).toBeNull()
      })
      view.rerender(ID)
      await waitFor(() => expect(view.latest.current?.cert.status).toBe('idle'))
    })
  })

  it('a waiting 2FA code is dropped when the voter connects by another route', async () => {
    certCensus({ twoFa: true })
    storeFlow()
    returnTo(`#certCode=${CODE}&state=${STATE}`)
    const bodies = captureAuth0()
    const { result } = renderCertAuth()
    await waitFor(() => expect(result.current.cert.status).toBe('contact'))
    await act(async () => {
      await result.current.auth.auth0({ email: 'other@example.com' })
    })
    await act(async () => {
      await result.current.auth.auth1(['123456'])
    })
    expect(result.current.cert.status).toBe('connected')
    const sent = bodies.length
    act(() => {
      result.current.auth.clear()
    })
    expect(result.current.cert.status).toBe('idle')
    await act(async () => {
      expect(await result.current.cert.redeem({ email: 'voter@example.com' })).toBeNull()
    })
    expect(bodies).toHaveLength(sent)
  })

  it('start works again after a certificate connection is cleared', async () => {
    certCensus()
    storeFlow()
    returnTo(`#certCode=${CODE}&state=${STATE}`)
    captureAuth0()
    const navigate = vi.fn()
    const { result } = renderCertAuth({ gatewayUrl: GATEWAY, navigate })
    await waitFor(() => expect(result.current.cert.status).toBe('connected'))
    act(() => {
      result.current.auth.clear()
    })
    expect(result.current.cert.status).toBe('idle')
    await act(async () => {
      await result.current.cert.start()
    })
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it('renders the empty snapshot on the server, not a waiting code', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    const userAgent = vi.fn(() => 'Mozilla/5.0')
    Object.defineProperty(navigator, 'userAgent', { get: userAgent, configurable: true })
    setCertAuthFlow(ID, { code: { certCode: CODE, codeVerifier: VERIFIER }, unanswered: true })
    const certProcess = {
      ...mockProcess,
      census: { authFields: ['nationalId'], twoFaFields: ['email'], certAuth: true },
    } as unknown as VotingProcessResponse
    function Probe() {
      const cert = useCertAuth({ gatewayUrl: GATEWAY })
      return <span>{`${cert.ready}:${cert.status}:${cert.unanswered}`}</span>
    }
    const html = renderToString(
      <TestProvider>
        <ElectionProvider election={certProcess}>
          <Probe />
        </ElectionProvider>
      </TestProvider>,
    )
    expect(html).toContain('false:idle:false')
    expect(getItem).not.toHaveBeenCalled()
    expect(userAgent).not.toHaveBeenCalled()
  })
})
