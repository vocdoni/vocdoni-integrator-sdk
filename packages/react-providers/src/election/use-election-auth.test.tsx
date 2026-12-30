import { act, renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockProcess } from '../../../../mocks/handlers'
import { server } from '../../../../mocks/server'
import { TestProvider } from '../test-utils'
import { ElectionProvider, useElection } from './ElectionProvider'
import { useElectionAuth, type VoterSession } from './use-election-auth'

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <TestProvider>
      <ElectionProvider id={mockProcess.id}>{children}</ElectionProvider>
    </TestProvider>
  )
}

const useHooks = () => ({ auth: useElectionAuth(), election: useElection() })

/** Overrides the process read so the census reads as auth-only (no 2FA fields). */
function useAuthOnlyCensus() {
  server.use(
    http.get('http://localhost/processes/:id', ({ params }) =>
      HttpResponse.json({
        ...mockProcess,
        id: params.id as string,
        census: { authFields: ['memberNumber'], twoFaFields: [] },
      }),
    ),
  )
}

describe('useElectionAuth', () => {
  it('exposes an unconnected session once the election loads', async () => {
    const { result } = renderHook(useHooks, { wrapper })
    await waitFor(() => expect(result.current.election.election).not.toBeNull())
    expect(result.current.election.chainId).toBe('test')
    expect(result.current.auth.connected).toBe(false)
    expect(result.current.auth.authToken).toBeNull()
  })

  describe('2FA census', () => {
    it('stays unverified after step 0 and connects only after step 1', async () => {
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())

      // Step 0: identify the participant — token issued but NOT yet verified.
      await act(async () => {
        await result.current.auth.auth0({ email: 'voter@example.com' })
      })
      expect(result.current.auth.connected).toBe(false)
      expect(result.current.auth.weight).toBeNull()

      // Step 1: confirm the OTP — now verified, weight resolved.
      await act(async () => {
        await result.current.auth.auth1(['123456'])
      })
      expect(result.current.auth.connected).toBe(true)
      expect(result.current.auth.weight).toBe(42)
      // The merged election context reflects the same session.
      expect(result.current.election.connected).toBe(true)
      expect(result.current.election.weight).toBe(42)
    })

    it('auth1 before auth0 throws', async () => {
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      await expect(result.current.auth.auth1(['123456'])).rejects.toThrow('step 0 first')
    })

    it('does not redeem a confirmed step-0 token a second time', async () => {
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      await act(async () => {
        await result.current.auth.auth0({ email: 'voter@example.com' })
      })
      await act(async () => {
        await result.current.auth.auth1(['123456'])
      })

      await expect(result.current.auth.auth1(['123456'])).rejects.toThrow('step 0 first')
    })

    it('resend works on the pending (non-verified) token', async () => {
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      await act(async () => {
        await result.current.auth.auth0({ email: 'voter@example.com' })
      })
      await act(async () => {
        await result.current.auth.resend({ email: 'voter@example.com' })
      })
      expect(result.current.auth.connected).toBe(false)
    })

    it('reports challengePending from step 0 until step 1 or clear()', async () => {
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      expect(result.current.auth.challengePending).toBe(false)

      await act(async () => {
        await result.current.auth.auth0({ email: 'voter@example.com' })
      })
      expect(result.current.auth.challengePending).toBe(true)
      expect(result.current.election.challengePending).toBe(true)

      await act(async () => {
        await result.current.auth.auth1(['123456'])
      })
      expect(result.current.auth.challengePending).toBe(false)

      await act(async () => {
        await result.current.auth.auth0({ email: 'voter@example.com' })
      })
      act(() => result.current.auth.clear())
      expect(result.current.auth.challengePending).toBe(false)
      expect(result.current.election.challengePending).toBe(false)
    })
  })

  describe('auth-only census', () => {
    it('connects directly at step 0 (no OTP), per-question state + weight via check', async () => {
      useAuthOnlyCensus()
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())

      await act(async () => {
        await result.current.auth.auth0({ memberNumber: '5' })
      })
      // Verified straight away — no auth1 needed.
      expect(result.current.auth.connected).toBe(true)

      let membership
      await act(async () => {
        membership = await result.current.auth.check()
      })
      // The process check reports membership plus per-question state.
      expect(membership).toMatchObject({
        belongsToProcess: true,
        questions: [{ questionId: 'q-0', canVote: true, hasVoted: false }],
      })
      expect(result.current.auth.weight).toBe(42)
    })

    it('posts the member password client hash with the other auth fields', async () => {
      useAuthOnlyCensus()
      let body: unknown
      server.use(
        http.post('http://localhost/processes/:id/auth/0', async ({ request }) => {
          body = await request.json()
          return HttpResponse.json({ authToken: 'csp-step0-token' })
        }),
      )
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())

      const password = '2f7e83a0b19a82fa9a5dc6ecc6ff44ec82679ea87012a7187bd3313366bf277e'
      await act(async () => {
        await result.current.auth.auth0({ memberNumber: '5', password })
      })
      expect(body).toEqual({ memberNumber: '5', password })
      expect(result.current.auth.connected).toBe(true)
    })

    it('clear() resets the session AND the election voter state', async () => {
      useAuthOnlyCensus()
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      await act(async () => {
        await result.current.auth.auth0({ memberNumber: '5' })
      })
      expect(result.current.auth.connected).toBe(true)
      await waitFor(() => expect(result.current.election.isInCensus).toBe(true))

      // Clearing from the auth hook must propagate to the election context —
      // no stale isInCensus/hasVoted left behind.
      act(() => result.current.auth.clear())
      expect(result.current.auth.connected).toBe(false)
      expect(result.current.auth.weight).toBeNull()
      await waitFor(() => expect(result.current.election.isInCensus).toBe(false))
      expect(result.current.election.hasVoted).toBe(false)
      expect(result.current.election.voteId).toBeNull()
    })
  })

  describe('owner', () => {
    // sha256('{"memberNumber":"5","name":"Ada"}') — keys sorted, whatever order auth0 got them in.
    const ADA = 'b9b3e9e5352889d265d59f34ff9d186c892891e9bdc9a0ec3f9a1e4f229cb37e'
    const ownerOf = (auth: unknown) => (auth as VoterSession).owner

    it('is the sha256 of the sorted-key auth0 payload, stable across re-identification', async () => {
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      expect(ownerOf(result.current.auth)).toBeNull()

      await act(async () => {
        await result.current.auth.auth0({ name: 'Ada', memberNumber: '5' })
      })
      expect(ownerOf(result.current.auth)).toBe(ADA)

      act(() => result.current.auth.clear())
      expect(ownerOf(result.current.auth)).toBeNull()

      await act(async () => {
        await result.current.auth.auth0({ memberNumber: '5', name: 'Ada' })
      })
      expect(ownerOf(result.current.auth)).toBe(ADA)

      await act(async () => {
        await result.current.auth.auth0({ memberNumber: '6', name: 'Ada' })
      })
      expect(ownerOf(result.current.auth)).not.toBe(ADA)
    })
  })

  it('refuses a plain sign() on an anonymous census instead of spending the authorization', async () => {
    let signCalls = 0
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          census: { authFields: ['memberNumber'], twoFaFields: [], anonymous: true },
        }),
      ),
      http.post('http://localhost/processes/:id/sign', () => {
        signCalls++
        return HttpResponse.json({ signature: 'ab'.repeat(65) })
      }),
    )
    const { result } = renderHook(useHooks, { wrapper })
    await waitFor(() => expect(result.current.election.election?.census?.anonymous).toBe(true))
    await act(async () => {
      await result.current.auth.auth0({ memberNumber: '5' })
    })

    // The endpoint would answer — with a proof rooted at the wrong key, after
    // the one-shot authorization is already spent.
    await expect(result.current.auth.sign('aa'.repeat(32), '0x' + '11'.repeat(20))).rejects.toThrow(/signBatch/)
    expect(signCalls).toBe(0)
  })

  describe('process change while a request is in flight', () => {
    // The process the wrapper renders: changed in place, then re-rendered.
    let processId = mockProcess.id
    beforeEach(() => {
      processId = mockProcess.id
    })
    const processWrapper = ({ children }: { children: React.ReactNode }) => (
      <TestProvider>
        <ElectionProvider id={processId}>{children}</ElectionProvider>
      </TestProvider>
    )
    // Holds a msw response until `release()`.
    const gated = () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      return { gate, release }
    }

    it('ignores a step-0 result that settles after the process changed', async () => {
      const { gate, release } = gated()
      server.use(
        http.post('http://localhost/processes/:processId/auth/0', async () => {
          await gate
          return HttpResponse.json({ authToken: 'late-step0-token' })
        }),
      )
      const { result, rerender } = renderHook(useHooks, { wrapper: processWrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())

      let identify!: Promise<{ coolDownTime?: number }>
      act(() => {
        identify = result.current.auth.auth0({ email: 'voter@example.com' })
      })
      processId = 'other-process'
      rerender()
      await act(async () => {
        release()
        await identify
      })

      expect(result.current.auth.challengePending).toBe(false)
      expect(result.current.auth.connected).toBe(false)
    })

    it('ignores a step-1 result that settles after the process changed', async () => {
      const { result, rerender } = renderHook(useHooks, { wrapper: processWrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      await act(async () => {
        await result.current.auth.auth0({ email: 'voter@example.com' })
      })

      const { gate, release } = gated()
      server.use(
        http.post('http://localhost/processes/:processId/auth/1', async () => {
          await gate
          return HttpResponse.json({ authToken: 'late-confirmed', weight: '2a' })
        }),
      )
      let confirm!: Promise<void>
      act(() => {
        confirm = result.current.auth.auth1(['123456'])
      })
      processId = 'other-process'
      rerender()
      await act(async () => {
        release()
        await confirm
      })

      expect(result.current.auth.connected).toBe(false)
      expect(result.current.auth.weight).toBeNull()
    })
  })

  describe('signBatch', () => {
    async function connectAuthOnly() {
      useAuthOnlyCensus()
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      await act(async () => {
        await result.current.auth.auth0({ memberNumber: '5' })
      })
      expect(result.current.auth.connected).toBe(true)
      return result
    }

    it('signs every ballot in ONE sign-batch call, in request order', async () => {
      const batches: Array<Array<{ upstreamId: string; address: string }>> = []
      server.use(
        http.post('http://localhost/processes/:id/sign-batch', async ({ request }) => {
          const body = (await request.json()) as {
            authToken: string
            ballots: Array<{ upstreamId: string; address: string }>
          }
          batches.push(body.ballots)
          return HttpResponse.json({
            signatures: body.ballots.map((b) => ({
              upstreamId: b.upstreamId,
              signature: 'ab'.repeat(65),
              weight: '2a',
            })),
          })
        }),
      )
      const result = await connectAuthOnly()

      let signed: unknown
      await act(async () => {
        signed = await result.current.auth.signBatch([
          { electionId: 'aa'.repeat(32), address: '0x' + '11'.repeat(20) },
          { electionId: 'bb'.repeat(32), address: '0x' + '22'.repeat(20) },
        ])
      })
      // ONE request carrying both ballots, in request order.
      expect(batches).toHaveLength(1)
      expect(batches[0].map((b) => b.upstreamId)).toEqual(['aa'.repeat(32), 'bb'.repeat(32)])
      expect(batches[0].map((b) => b.address)).toEqual(['0x' + '11'.repeat(20), '0x' + '22'.repeat(20)])
      expect(signed).toEqual([
        { electionId: 'aa'.repeat(32), signature: 'ab'.repeat(65), weight: '2a' },
        { electionId: 'bb'.repeat(32), signature: 'ab'.repeat(65), weight: '2a' },
      ])
    })

    it('matches results by upstreamId, so a reordered response cannot shift signatures', async () => {
      server.use(
        http.post('http://localhost/processes/:id/sign-batch', () =>
          HttpResponse.json({
            // Deliberately NOT in request order.
            signatures: [
              { upstreamId: 'bb'.repeat(32), signature: 'b2'.repeat(65), weight: '2a' },
              { upstreamId: 'aa'.repeat(32), signature: 'a1'.repeat(65), weight: '2a' },
            ],
          }),
        ),
      )
      const result = await connectAuthOnly()

      let signed: Array<{ electionId: string; signature?: string }> = []
      await act(async () => {
        signed = await result.current.auth.signBatch([
          { electionId: 'aa'.repeat(32), address: '0x' + '11'.repeat(20) },
          { electionId: 'bb'.repeat(32), address: '0x' + '22'.repeat(20) },
        ])
      })
      expect(signed[0]).toMatchObject({ electionId: 'aa'.repeat(32), signature: 'a1'.repeat(65) })
      expect(signed[1]).toMatchObject({ electionId: 'bb'.repeat(32), signature: 'b2'.repeat(65) })
    })

    it('reports a dropped entry as an inline error instead of shifting the rest', async () => {
      server.use(
        http.post('http://localhost/processes/:id/sign-batch', () =>
          HttpResponse.json({
            // Only the SECOND ballot came back; zipping would hand its
            // signature to the first question.
            signatures: [{ upstreamId: 'bb'.repeat(32), signature: 'b2'.repeat(65), weight: '2a' }],
          }),
        ),
      )
      const result = await connectAuthOnly()

      let signed: Array<{ electionId: string; signature?: string; error?: string }> = []
      await act(async () => {
        signed = await result.current.auth.signBatch([
          { electionId: 'aa'.repeat(32), address: '0x' + '11'.repeat(20) },
          { electionId: 'bb'.repeat(32), address: '0x' + '22'.repeat(20) },
        ])
      })
      expect(signed[0].signature).toBeUndefined()
      expect(signed[0].error).toMatch(/no result/)
      expect(signed[1].signature).toBe('b2'.repeat(65))
    })

    it('passes per-ballot failures through inline', async () => {
      server.use(
        http.post('http://localhost/processes/:id/sign-batch', () =>
          HttpResponse.json({
            signatures: [{ upstreamId: 'aa'.repeat(32), code: 'already_consumed', error: 'slot is spent' }],
          }),
        ),
      )
      const result = await connectAuthOnly()

      let signed: Array<{ electionId: string; code?: string; error?: string }> = []
      await act(async () => {
        signed = await result.current.auth.signBatch([
          { electionId: 'aa'.repeat(32), address: '0x' + '11'.repeat(20) },
        ])
      })
      expect(signed[0].code).toBe('already_consumed')
      expect(signed[0].error).toBe('slot is spent')
    })

    it('refuses duplicate electionIds instead of letting results collapse', async () => {
      let calls = 0
      server.use(
        http.post('http://localhost/processes/:id/sign-batch', () => {
          calls++
          return HttpResponse.json({ signatures: [] })
        }),
      )
      const result = await connectAuthOnly()

      // The backend would 400 the whole batch anyway; the client must fail
      // fast BEFORE the request, not let the by-election map collapse two
      // ballots into one result.
      await expect(
        result.current.auth.signBatch([
          { electionId: 'aa'.repeat(32), address: '0x' + '11'.repeat(20) },
          { electionId: 'aa'.repeat(32), address: '0x' + '22'.repeat(20) },
        ]),
      ).rejects.toThrow(/twice/)
      expect(calls).toBe(0)
    })

    it('returns [] for an empty ballot list without hitting the API', async () => {
      let calls = 0
      server.use(
        http.post('http://localhost/processes/:id/sign-batch', () => {
          calls++
          return HttpResponse.json({ signatures: [] })
        }),
      )
      const result = await connectAuthOnly()

      let signed: unknown
      await act(async () => {
        signed = await result.current.auth.signBatch([])
      })
      expect(signed).toEqual([])
      expect(calls).toBe(0)
    })

    it('throws before authenticating', async () => {
      const { result } = renderHook(useHooks, { wrapper })
      await waitFor(() => expect(result.current.election.election).not.toBeNull())
      await expect(
        result.current.auth.signBatch([{ electionId: 'aa'.repeat(32), address: '0x' + '11'.repeat(20) }]),
      ).rejects.toThrow(/authenticate/)
    })
  })
})

describe('voterChanges', () => {
  const identify = async (result: { current: ReturnType<typeof useHooks> }, memberNumber: string) => {
    await act(async () => {
      await result.current.auth.auth0({ memberNumber })
    })
  }

  it('does not move on the first identification, nor on the same member identifying again while pending', async () => {
    const { result } = renderHook(useHooks, { wrapper })
    await waitFor(() => expect(result.current.election.election).not.toBeNull())

    await identify(result, '5')
    expect(result.current.auth.voterChanges).toBe(0)

    await identify(result, '5')
    expect(result.current.auth.voterChanges).toBe(0)
  })

  it('moves when another member identifies over a pending code', async () => {
    const { result } = renderHook(useHooks, { wrapper })
    await waitFor(() => expect(result.current.election.election).not.toBeNull())
    await identify(result, '5')

    await identify(result, '6')

    expect(result.current.auth.voterChanges).toBe(1)
    expect(result.current.election.voterChanges).toBe(1)
  })

  it('moves when another member identifies over a connected session', async () => {
    useAuthOnlyCensus()
    const { result } = renderHook(useHooks, { wrapper })
    await waitFor(() => expect(result.current.election.election).not.toBeNull())
    await identify(result, '5')
    expect(result.current.auth.connected).toBe(true)

    await identify(result, '6')

    expect(result.current.auth.voterChanges).toBe(1)
  })

  it('moves on every repeat when nothing tells the voters apart', async () => {
    const { result } = renderHook(useHooks, { wrapper })
    await waitFor(() => expect(result.current.election.election).not.toBeNull())
    const subtle = vi.spyOn(globalThis.crypto, 'subtle', 'get').mockReturnValue(undefined as never)
    try {
      await identify(result, '5')
      await identify(result, '5')
    } finally {
      subtle.mockRestore()
    }

    expect(result.current.auth.voterChanges).toBe(1)
  })

  it('moves once for a clear() and the new member after it, and not for a clear() with no session', async () => {
    const { result } = renderHook(useHooks, { wrapper })
    await waitFor(() => expect(result.current.election.election).not.toBeNull())
    act(() => result.current.auth.clear())
    expect(result.current.auth.voterChanges).toBe(0)
    await identify(result, '5')

    act(() => result.current.auth.clear())
    expect(result.current.auth.voterChanges).toBe(1)
    await identify(result, '7')

    expect(result.current.auth.voterChanges).toBe(1)
  })
})
