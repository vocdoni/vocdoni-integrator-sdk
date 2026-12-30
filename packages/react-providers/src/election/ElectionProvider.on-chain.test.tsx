import { act, renderHook, waitFor } from '@testing-library/react'
import { focusManager, onlineManager } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { VocdoniApiError } from '@vocdoni/api-client'
import { strip0x, voteNullifier } from '@vocdoni/api-voting'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MOCK_CSP_SIGNATURE, MOCK_WEIGHT_HEX, mockProcess } from '../../../../mocks/handlers'
import { server } from '../../../../mocks/server'
import { TestProvider } from '../test-utils'
import {
  ElectionProvider,
  EligibilityChangedError,
  NoEligibleQuestionError,
  NoOpenQuestionError,
  PartialVoteError,
  QuestionsAlreadyVotedError,
  UnconfirmedVoteError,
  useElection,
} from './ElectionProvider'
import { listPendingVotes, savePendingVote } from './pending-votes'

// A retry is 5 s or more; the retry tests shorten it. The real function otherwise.
const retryDelay = vi.hoisted(() => ({ ms: undefined as number | undefined }))
vi.mock('./voter-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./voter-check')>()
  return {
    ...actual,
    checkRetryDelay: (failures: number, factor?: number) => retryDelay.ms ?? actual.checkRetryDelay(failures, factor),
  }
})

// Verified vote status: a question counts as voted only on on-chain evidence,
// and a signed tx that did not land is re-sent from this tab's store.

const UPSTREAM_A = 'aa'.repeat(32)
const UPSTREAM_B = 'bb'.repeat(32)
/** sha256('{"memberNumber":"5"}') — the owner of the voter `connect()` identifies. */
const OWNER = '8167d5dc4919186f999eb3dd105c40ebf7f29ff46ba329a0232a7fbcdabd1549'

type Q = {
  questionId: string
  upstreamId: string
  canVote: boolean
  hasVoted: boolean
  hasSigned?: boolean
  votableNow?: boolean
  reason?: string
}

/**
 * Two-question process, plain or anonymous census; `statuses` overrides each
 * question's wire status. `endDate` defaults to the mock's past date: a
 * `canVote: false` reads ineligible only while the process runs.
 */
function useTwoQuestions(
  anonymous = false,
  statuses: [string, string] = ['READY', 'READY'],
  endDate = mockProcess.endDate,
  extra: Array<{ id: string; upstreamId: string }> = [],
) {
  server.use(
    http.get('http://localhost/processes/:id', ({ params }) =>
      HttpResponse.json({
        ...mockProcess,
        id: params.id as string,
        endDate,
        census: { ...mockProcess.census, anonymous },
        questions: [
          { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: statuses[0] },
          { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: statuses[1] },
          ...extra.map((e) => ({ ...mockProcess.questions[0], ...e, status: 'ONGOING' })),
        ],
      }),
    ),
  )
}

/** Answers /check with whatever `questions()` returns at call time; `fail()` → 500. */
function mockCheck(questions: () => Q[], fail: () => boolean = () => false) {
  const calls = { count: 0 }
  server.use(
    http.post('http://localhost/processes/:processId/check', () => {
      calls.count++
      if (fail()) return HttpResponse.json({ error: 'chain unreachable' }, { status: 500 })
      return HttpResponse.json({ belongsToProcess: true, weight: MOCK_WEIGHT_HEX, questions: questions() })
    }),
  )
  return calls
}

const q = (questionId: string, upstreamId: string, over: Partial<Q> = {}): Q => ({
  questionId,
  upstreamId,
  canVote: true,
  hasVoted: false,
  hasSigned: false,
  ...over,
})

/**
 * Records the batch-signed ballots and the relayed batches, and counts CSP
 * consumptions (plain sign-batch or the anonymous flow's round 1). `requested`
 * holds the upstream id of every question the CSP was asked to sign, in either
 * flow. The relay job answers `job(batch)`.
 */
function mockSignAndRelay(job: (txs: string[]) => object | 'pending' = () => ({})) {
  const signed: Array<{ upstreamId: string; address: string }> = []
  const requested: string[] = []
  const batches: string[][] = []
  const signCalls = { count: 0 }
  server.use(
    // Counted, then falls through to the default (real blind signer) handler.
    http.post('http://localhost/processes/:processId/blind-point', async ({ request }) => {
      signCalls.count++
      const body = (await request.clone().json()) as { electionIds: string[] }
      requested.push(...body.electionIds)
    }),
    // Round 2 of the anonymous flow: records what it blind-signs, then falls through.
    http.post('http://localhost/processes/:processId/blind-sign', async ({ request }) => {
      const body = (await request.clone().json()) as { ballots: Array<{ upstreamId: string }> }
      requested.push(...body.ballots.map((b) => b.upstreamId))
    }),
    http.post('http://localhost/processes/:processId/sign-batch', async ({ request }) => {
      signCalls.count++
      const body = (await request.json()) as { ballots: Array<{ upstreamId: string; address: string }> }
      requested.push(...body.ballots.map((b) => b.upstreamId))
      signed.push(...body.ballots)
      return HttpResponse.json({
        signatures: body.ballots.map((b) => ({ upstreamId: b.upstreamId, signature: MOCK_CSP_SIGNATURE, weight: MOCK_WEIGHT_HEX })),
      })
    }),
    http.post('http://localhost/votes', async ({ request }) => {
      const body = (await request.json()) as { votes: Array<{ txPayload: string }> }
      batches.push(body.votes.map((v) => v.txPayload))
      return HttpResponse.json({ jobId: `job-${batches.length - 1}` }, { status: 202 })
    }),
    http.get('http://localhost/jobs/:jobId', ({ params }) => {
      const batch = batches[Number(String(params.jobId).slice(4))]
      const res = job(batch)
      if (res === 'pending') return HttpResponse.json({ jobId: params.jobId, status: 'pending', type: 'relay_votes' })
      return HttpResponse.json({ jobId: params.jobId, type: 'relay_votes', ...res })
    }),
  )
  return { signed, requested, batches, signCalls }
}

/**
 * A relay_votes job body whose per-envelope outcomes are `statuses`. With
 * `nullifiers`, each entry carries that nullifier (and, completed, it as the
 * vote id, as Vochain does); otherwise placeholders.
 */
const jobOf = (statuses: Array<'completed' | 'failed'>, nullifiers?: string[]) => ({
  status: statuses.every((s) => s === 'completed') ? 'completed' : 'failed',
  result: {
    votes: statuses.map((st, i) => {
      const nullifier = nullifiers?.[i] ?? `n-${i}`
      return st === 'completed'
        ? { processId: 'p', nullifier, status: st, voteID: nullifiers ? nullifier : `vote-${i}` }
        : { processId: 'p', nullifier, status: st, error: 'could not submit signed tx: API error: 502 ()' }
    }),
  },
})

function mockVerify(verified: () => string[], fail: () => boolean = () => false) {
  const calls: string[][] = []
  server.use(
    http.post('http://localhost/votes/verify', async ({ request }) => {
      const { nullifiers } = (await request.json()) as { nullifiers: string[] }
      calls.push(nullifiers)
      if (fail()) return HttpResponse.json({ error: 'blockchain request failed' }, { status: 500 })
      const ok = verified().map((n) => strip0x(n).toLowerCase())
      return HttpResponse.json({
        votes: nullifiers.map((n) => ({ nullifier: strip0x(n).toLowerCase(), verified: ok.includes(strip0x(n).toLowerCase()) })),
      })
    }),
  )
  return calls
}

function mockSignInfo(consumed: () => Array<{ questionId: string; nullifier: string }>) {
  server.use(
    http.post('http://localhost/processes/:processId/sign-info', () =>
      HttpResponse.json({ consumed: consumed().map((c) => ({ ...c, upstreamId: '', at: '2026-01-01T00:00:00Z' })) }),
    ),
  )
}

const nullifierOf = ({ upstreamId, address }: { upstreamId: string; address: string }) =>
  voteNullifier(address, upstreamId)

/** The current voter's stored nullifier for `upstreamId` (an anonymous census hides the signed address). */
const ownNullifier = (upstreamId: string) => listPendingVotes(upstreamId).find((e) => e.owner === OWNER)?.nullifier

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <TestProvider>
      <ElectionProvider id={mockProcess.id} voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}>
        {children}
      </ElectionProvider>
    </TestProvider>
  )
}

const useVoter = () => useElection()

async function connect(result: { current: ReturnType<typeof useVoter> }) {
  await waitFor(() => expect(result.current.election).not.toBeNull())
  await act(async () => {
    await result.current.auth0({ memberNumber: '5' })
  })
  await act(async () => {
    await result.current.auth1(['123456'])
  })
  await waitFor(() => expect(result.current.isInCensus).toBe(true))
}

beforeEach(() => sessionStorage.clear())

describe('ElectionProvider — verified vote status', () => {
  it('AC1+AC2: a job-failed envelope that only the CSP signed ends failed, then the next vote() re-sends its stored tx', async () => {
    useTwoQuestions()
    let relayed = 0
    let q1OnChain = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: relayed > 0, hasVoted: relayed > 0 }),
      q('q-1', UPSTREAM_B, { hasSigned: relayed > 0, hasVoted: q1OnChain }),
    ])
    // The job reports each relayed envelope's real nullifier: the first batch
    // is in signing order, so a tx's index there names its signed ballot.
    const nullifiersOf = (txs: string[]) => txs.map((tx) => strip0x(nullifierOf(signed[batches[0].indexOf(tx)])))
    const { signed, batches, signCalls } = mockSignAndRelay((txs) => {
      relayed++
      // First batch: the proxy 502s envelope 1. Second batch (the re-send) lands.
      if (batches.length === 1) return jobOf(['completed', 'failed'], nullifiersOf(txs))
      q1OnChain = true
      return jobOf(
        txs.map(() => 'completed'),
        nullifiersOf(txs),
      )
    })
    mockSignInfo(() => (relayed > 0 ? signed.map((b, i) => ({ questionId: `q-${i}`, nullifier: strip0x(nullifierOf(b)) })) : []))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.isAbleToVote).toBe(true))

    let thrown: unknown
    await act(async () => {
      thrown = await result.current.vote([[0], [1]]).catch((e) => e)
    })
    expect(thrown).toBeInstanceOf(PartialVoteError)
    expect((thrown as PartialVoteError).failed.map((f) => f.questionId)).toEqual(['q-1'])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'failed' })
    expect(result.current.voteIds['q-0']).toBe(strip0x(nullifierOf(signed[0])))
    expect(result.current.hasVoted).toBe(false)
    expect(result.current.pendingVotes).toEqual({ 'q-1': true })
    expect(result.current.isAbleToVote).toBe(true)
    const [stored] = listPendingVotes(UPSTREAM_B)
    expect(stored).toMatchObject({ owner: OWNER, txPayload: batches[0][1] })
    // The entry is keyed by the Go nullifier of the signed ephemeral address.
    expect(stored.nullifier).toBe(nullifierOf(signed[1]))
    expect(listPendingVotes(UPSTREAM_A)).toEqual([])

    // Retry: q-1 re-sends its stored tx — no new CSP signature, its ballot ignored.
    await act(async () => {
      await result.current.vote([[0], [0]])
    })
    expect(signCalls.count).toBe(1)
    expect(batches[1]).toEqual([batches[0][1]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
    // The backend's nullifier for the re-sent envelope is the one derived locally.
    expect(result.current.voteIds['q-1']).toBe(strip0x(nullifierOf(signed[1])))
    expect(result.current.hasVoted).toBe(true)
    expect(result.current.pendingVotes).toEqual({})
    expect(listPendingVotes(UPSTREAM_B)).toEqual([])
  })

  it('AC3: signed, not on chain, nothing stored → unconfirmed; no sign, no relay; vote() throws UnconfirmedVoteError', async () => {
    mockCheck(() => [q('q-0', mockProcess.questions[0].upstreamId, { hasSigned: true })])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: '99'.repeat(32) }])
    const { batches, signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus).toEqual({ 'q-0': 'unconfirmed' }))
    expect(result.current.isAbleToVote).toBe(false)
    expect(result.current.hasVoted).toBe(false)

    const err = await result.current.vote([[0]]).catch((e) => e)
    expect(err).toBeInstanceOf(UnconfirmedVoteError)
    expect(err.questions).toEqual([{ questionId: 'q-0', status: 'unconfirmed' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('AC4: a lost relay response is confirmed only on on-chain evidence', async () => {
    let relayReached = false
    mockCheck(() => [q('q-0', mockProcess.questions[0].upstreamId, { hasSigned: relayReached, hasVoted: relayReached })])
    const { signed } = mockSignAndRelay()
    server.use(
      http.post('http://localhost/votes', () => {
        relayReached = true
        return HttpResponse.error()
      }),
    )
    mockSignInfo(() => (relayReached ? [{ questionId: 'q-0', nullifier: strip0x(nullifierOf(signed[0])) }] : []))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    let voteId = ''
    await act(async () => {
      voteId = await result.current.vote([[0]])
    })
    expect(voteId).toBe(strip0x(nullifierOf(signed[0])))
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    expect(result.current.hasVoted).toBe(true)
  })

  it('AC4: a verification error after a failed envelope → failed / could not confirm, entry kept', async () => {
    let relayed = false
    mockCheck(
      () => [q('q-0', mockProcess.questions[0].upstreamId)],
      () => relayed,
    )
    mockSignAndRelay(() => {
      relayed = true
      return jobOf(['failed'])
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    let thrown: unknown
    await act(async () => {
      thrown = await result.current.vote([[0]]).catch((e) => e)
    })
    expect(thrown).toBeInstanceOf(PartialVoteError)
    expect(((thrown as PartialVoteError).failed[0].error as Error).message).toBe('could not confirm the vote on chain yet')
    expect(result.current.voteStatus).toEqual({ 'q-0': 'failed' })
    expect(result.current.hasVoted).toBe(false)
    expect(listPendingVotes(mockProcess.questions[0].upstreamId)).toHaveLength(1)
  })

  it('AC4: a job wait that times out is confirmed only once the chain shows the vote', async () => {
    let polls = 0
    mockCheck(() => {
      polls++
      // Mount + pre-flight see nothing; the vote shows up on the 2nd reconcile poll.
      const onChain = polls >= 4
      return [q('q-0', mockProcess.questions[0].upstreamId, { hasSigned: polls >= 3, hasVoted: onChain })]
    })
    const { signed } = mockSignAndRelay(() => 'pending')

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    let voteId = ''
    await act(async () => {
      voteId = await result.current.vote([[0]])
    })
    expect(voteId).toBe(strip0x(nullifierOf(signed[0])))
    expect(result.current.hasVoted).toBe(true)
  })

  it('AC5: anonymous census — on chain is decided by /votes/verify on the stored nullifier, never by hasSigned', async () => {
    useTwoQuestions(true)
    let relayed = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: relayed }),
      q('q-1', UPSTREAM_B, { hasSigned: relayed }),
    ])
    mockSignAndRelay(() => {
      relayed = true
      return jobOf(['failed', 'failed'])
    })
    // Only q-0's nullifier is on chain.
    const verifyCalls = mockVerify(() => [ownNullifier(UPSTREAM_A)!])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    let thrown: unknown
    await act(async () => {
      thrown = await result.current.vote([[0], [1]]).catch((e) => e)
    })
    const [nA, nB] = [ownNullifier(UPSTREAM_A)!, ownNullifier(UPSTREAM_B)!]
    expect(thrown).toBeInstanceOf(PartialVoteError)
    expect((thrown as PartialVoteError).succeeded).toEqual([{ questionId: 'q-0', voteId: strip0x(nA) }])
    expect((thrown as PartialVoteError).failed.map((f) => f.questionId)).toEqual(['q-1'])
    expect(verifyCalls).toEqual([[nA, nB]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'failed' })
    // Confirmed anonymous entry: the nullifier stays, the tx is dropped.
    const [a] = listPendingVotes(UPSTREAM_A)
    expect(a).toMatchObject({ owner: OWNER, nullifier: nA })
    expect(a.txPayload).toBeUndefined()
    expect(a.confirmedAt).toEqual(expect.any(Number))
    expect(listPendingVotes(UPSTREAM_B)[0].txPayload).toEqual(expect.any(String))
    expect(result.current.pendingVotes).toEqual({ 'q-1': true })
  })

  it('AC8: old backend (no hasSigned), anonymous census — hasVoted is trusted as today and /votes/verify is never called', async () => {
    useTwoQuestions(true)
    let relayed = false
    mockCheck(() => [
      { questionId: 'q-0', upstreamId: UPSTREAM_A, canVote: true, hasVoted: relayed },
      { questionId: 'q-1', upstreamId: UPSTREAM_B, canVote: true, hasVoted: relayed },
    ])
    mockSignAndRelay(() => {
      relayed = true
      return jobOf(['completed', 'failed'])
    })
    const verifyCalls = mockVerify(() => [])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
    expect(result.current.hasVoted).toBe(true)
    expect(verifyCalls).toHaveLength(0)
  })

  it.each([
    ['plain', false],
    ['anonymous', true],
  ])('AC11 (%s census): another voter’s entry in this tab is not relayed, verified or deleted', async (_name, anonymous) => {
    useTwoQuestions(anonymous)
    const theirs = { owner: 'someone-else', nullifier: '0x' + '77'.repeat(32), txPayload: 'deadbeef', savedAt: 1 }
    savePendingVote(UPSTREAM_A, theirs)
    let relayed = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: relayed, hasVoted: relayed && !anonymous }),
      q('q-1', UPSTREAM_B, { hasSigned: relayed, hasVoted: relayed && !anonymous }),
    ])
    const { signCalls, batches } = mockSignAndRelay(() => {
      relayed = true
      return jobOf(['completed', 'completed'])
    })
    const verifyCalls = mockVerify(() => [])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signCalls.count).toBe(1)
    expect(batches).toHaveLength(1)
    expect(batches[0]).toHaveLength(2)
    expect(batches[0]).not.toContain('deadbeef')
    expect(verifyCalls).toHaveLength(0)
    expect(result.current.hasVoted).toBe(true)
    expect(listPendingVotes(UPSTREAM_A)).toContainEqual(theirs)
  })

  it('re-identifying as another voter (2-step) drops the previous token: no check or re-send on the mixed session', async () => {
    useTwoQuestions(true)
    // Each participant gets its own token, so a check() names whose session it ran on.
    server.use(
      http.post('http://localhost/processes/:processId/auth/0', async ({ request }) => {
        const { memberNumber } = (await request.json()) as { memberNumber: string }
        return HttpResponse.json({ authToken: `t-${memberNumber}` })
      }),
    )
    const checkTokens: string[] = []
    server.use(
      http.post('http://localhost/processes/:processId/check', async ({ request }) => {
        checkTokens.push(((await request.json()) as { authToken: string }).authToken)
        return HttpResponse.json({
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B, { hasSigned: true })],
        })
      }),
    )
    // Voter B's tx, stored earlier in this tab. On A's check (anonymous: owner + hasSigned) it would read as B's own.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('{"memberNumber":"6"}'))
    const ownerB = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
    const nullifierB = '0x' + '6b'.repeat(32)
    savePendingVote(UPSTREAM_A, { owner: ownerB, nullifier: nullifierB, txPayload: 'b-tx', savedAt: 1 })
    const { batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    mockVerify(() => [])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(checkTokens.every((t) => t === 'confirmed-t-5')).toBe(true)
    checkTokens.length = 0

    await act(async () => {
      await result.current.auth0({ memberNumber: '6' })
    })
    await act(() => new Promise((r) => setTimeout(r, 50)))
    expect(result.current.connected).toBe(false)
    expect(result.current.isInCensus).toBe(false)
    expect(checkTokens).toEqual([])
    expect(batches).toEqual([])

    await act(async () => {
      await result.current.auth1(['123456'])
    })
    await waitFor(() => expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'signed' }))
    expect(checkTokens.length).toBeGreaterThan(0)
    expect(checkTokens.every((t) => t === 'confirmed-t-6')).toBe(true)
    expect(batches).toEqual([['b-tx']])
    expect(result.current.pendingVotes).toEqual({})
  })

  it('AC12: a check() failure inside vote() throws "could not verify" without signing or relaying', async () => {
    let down = false
    mockCheck(() => [q('q-0', mockProcess.questions[0].upstreamId)], () => down)
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.isAbleToVote).toBe(true))
    down = true
    const err = await result.current.vote([[0]]).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('Could not verify your voting status; try again')
    // The underlying check() failure is kept for the integrator to inspect.
    expect((err as Error).cause).toBeInstanceOf(Error)
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('a batch the backend refuses leaves every stored tx pending, so the form locks those questions', async () => {
    mockCheck(() => [q('q-0', mockProcess.questions[0].upstreamId)])
    mockSignAndRelay()
    server.use(http.post('http://localhost/votes', () => HttpResponse.json({ error: 'invalid vote' }, { status: 400 })))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    let thrown: unknown
    await act(async () => {
      thrown = await result.current.vote([[0]]).catch((e) => e)
    })
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).not.toBeInstanceOf(PartialVoteError)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'failed' })
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(listPendingVotes(mockProcess.questions[0].upstreamId)).toHaveLength(1)
  })

  it('clearVoter clears the vote state but keeps the tab’s stored txs', async () => {
    const upstreamId = mockProcess.questions[0].upstreamId
    let relayed = false
    mockCheck(() => [q('q-0', upstreamId, { hasSigned: relayed })])
    mockSignAndRelay(() => {
      relayed = true
      return jobOf(['failed'])
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0]]).catch(() => {})
    })
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })

    act(() => result.current.clearVoter())
    expect(result.current.pendingVotes).toEqual({})
    expect(listPendingVotes(upstreamId)).toHaveLength(1)
    expect(listPendingVotes(upstreamId)[0]).toMatchObject({ owner: OWNER, txPayload: expect.any(String) })
  })

  it('a signBatch throw keeps the pending stored tx for the next call', async () => {
    useTwoQuestions()
    let relayed = 0
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasVoted: relayed > 1, hasSigned: relayed > 1 }),
      q('q-1', UPSTREAM_B, { hasVoted: relayed > 1, hasSigned: relayed > 0 }),
    ])
    const { batches } = mockSignAndRelay((txs) => {
      relayed++
      return relayed === 1 ? jobOf(['failed']) : jobOf(txs.map(() => 'completed'))
    })
    // First call: the CSP refuses q-0 and signs q-1. Second: sign-batch is down. Third: signs everything.
    const signed: Array<{ upstreamId: string; address: string }> = []
    let signRound = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', async ({ request }) => {
        signRound++
        if (signRound === 2) return HttpResponse.json({ error: 'csp down' }, { status: 500 })
        const body = (await request.json()) as { ballots: Array<{ upstreamId: string; address: string }> }
        signed.push(...body.ballots)
        return HttpResponse.json({
          signatures: body.ballots.map((b) =>
            signRound === 1 && b.upstreamId === UPSTREAM_A
              ? { upstreamId: b.upstreamId, error: 'refused' }
              : { upstreamId: b.upstreamId, signature: MOCK_CSP_SIGNATURE, weight: MOCK_WEIGHT_HEX },
          ),
        })
      }),
    )
    mockSignInfo(() =>
      signed.filter((b) => b.upstreamId === UPSTREAM_B).map((b) => ({ questionId: 'q-1', nullifier: strip0x(nullifierOf(b)) })),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]]).catch(() => {})
    })
    expect(batches).toHaveLength(1)
    const storedTx = batches[0][0]
    expect(result.current.pendingVotes).toEqual({ 'q-1': true })

    let thrown: unknown
    await act(async () => {
      thrown = await result.current.vote([[0], [1]]).catch((e) => e)
    })
    expect(thrown).toBeInstanceOf(Error)
    expect(batches).toHaveLength(1)
    expect(listPendingVotes(UPSTREAM_B)).toEqual([expect.objectContaining({ owner: OWNER, txPayload: storedTx })])

    // The next call re-sends the stored tx alongside the freshly signed q-0.
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(batches[1]).toHaveLength(2)
    expect(batches[1][1]).toBe(storedTx)
    expect(result.current.hasVoted).toBe(true)
  })
})

// #111: the CSP refuses a whole batch if any question in it is not open.
describe('ElectionProvider — questions that are not open', () => {
  for (const anonymous of [false, true]) {
    it(`signs and relays only the open question (${anonymous ? 'anonymous' : 'plain'} census)`, async () => {
      useTwoQuestions(anonymous, ['READY', 'PAUSED'])
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
      const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      await waitFor(() => expect(result.current.isAbleToVote).toBe(true))

      await act(async () => {
        await result.current.vote([[0], [1]])
      })
      if (!anonymous) expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
      expect(batches).toEqual([[expect.any(String)]])
      expect(result.current.hasVoted).toBe(false)
      // The skipped question is not left at 'signing'.
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    })
  }

  it('throws NoOpenQuestionError and isAbleToVote is false when no unvoted question is open', async () => {
    useTwoQuestions(false, ['PAUSED', 'PAUSED'])
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { batches, signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.isAbleToVote).toBe(false)

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([
      { questionId: 'q-0', status: 'PAUSED' },
      { questionId: 'q-1', status: 'PAUSED' },
    ])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it("reports each waiting question's own status when the process status is mixed", async () => {
    // q-0 closed after its turn, q-1 waits for its own: the process reads PROCESS_UNKNOWN.
    useTwoQuestions(false, ['ENDED', 'PAUSED'])
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B)])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-1', status: 'PAUSED' }])
  })
})

// A question the voter is not eligible for (`canVote` false) is skipped, never signed.
describe('ElectionProvider — questions the voter is not eligible for', () => {
  const FUTURE_END = '2099-01-01T00:00:00Z'

  /** A one-question process that runs until 2099. */
  function useOneQuestion(over: Record<string, unknown> = {}) {
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          questions: [{ ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY', ...over }],
        }),
      ),
    )
  }

  for (const anonymous of [false, true]) {
    it(`skips the ineligible question and relays only the eligible one (${anonymous ? 'anonymous' : 'plain'} census)`, async () => {
      useTwoQuestions(anonymous, ['READY', 'READY'], FUTURE_END)
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false })])
      const { requested, batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
      expect(result.current.isAbleToVote).toBe(true)

      await act(async () => {
        await result.current.vote([[0], [1]])
      })
      expect(signCalls.count).toBe(1)
      // Only question A was ever sent to the CSP, in either flow (the anonymous
      // flow asks twice, once per round, for the same question).
      expect([...new Set(requested)]).toEqual([UPSTREAM_A])
      expect(batches).toEqual([[expect.any(String)]])
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'ineligible' })
    })
  }

  it('signs both questions when the voter is eligible for all of them', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})

    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    expect(batches).toEqual([[expect.any(String), expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
  })

  it('a single eligible question is signed as before', async () => {
    useOneQuestion()
    mockCheck(() => [q('q-0', UPSTREAM_A)])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
  })

  it('a single ineligible question: vote() throws NoEligibleQuestionError without signing', async () => {
    useOneQuestion()
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false })])
    const { batches, signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'ineligible' })

    const err = await result.current.vote([[0]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoEligibleQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-0' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('a question missing from the check is not ineligible: it is signed', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A)])
    const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
  })

  it('a question without a canVote field is not ineligible: it is signed', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: undefined })])
    const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
  })

  it('a failing check on connect leaves no ineligible state, and vote() throws "could not verify"', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false })], () => true)
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
    await act(() => sleep(50))
    expect(result.current.voteStatus).toEqual({})

    const err = await result.current.vote([[0], [1]]).catch((e: unknown) => e)
    expect((err as Error).message).toBe('Could not verify your voting status; try again')
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('every question ineligible (process running): NoEligibleQuestionError lists both, nothing signed or relayed', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false }), q('q-1', UPSTREAM_B, { canVote: false })])
    const { batches, signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'ineligible', 'q-1': 'ineligible' })
    expect(result.current.isAbleToVote).toBe(false)

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoEligibleQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-0' }, { questionId: 'q-1' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('a question already voted with canVote false reads confirmed, not ineligible', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false, hasVoted: true }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})

    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_B])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
    expect(result.current.hasVoted).toBe(true)
  })

  it('a question signed with canVote false reads unconfirmed, not ineligible', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false, hasSigned: true }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [])
    mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'unconfirmed' })
  })

  it('a confirmed question and an ineligible one: the voter is done, and vote() throws the already-voted error', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B, { canVote: false })])
    mockSignInfo(() => [])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.hasVoted).toBe(true)
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).not.toBeInstanceOf(NoEligibleQuestionError)
    expect(err).not.toBeInstanceOf(UnconfirmedVoteError)
    expect(err.message).toBe('Every question of this process has already been voted')
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('an eligible question cast and the other ineligible: hasVoted is true, and a second vote() throws the already-voted error', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    // The check reports q-0 on chain once its relay has landed.
    let landed = false
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: landed }), q('q-1', UPSTREAM_B, { canVote: false })])
    mockSignInfo(() => [])
    const { batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.hasVoted).toBe(false)
    await act(async () => {
      await result.current.vote([[0], []])
    })
    landed = true
    expect(result.current.hasVoted).toBe(true)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'ineligible' })

    const signedBefore = signCalls.count
    let err: unknown
    await act(async () => {
      err = await result.current.vote([[0], []]).catch((e) => e)
    })
    expect(err).not.toBeInstanceOf(NoEligibleQuestionError)
    expect((err as Error).message).toBe('Every question of this process has already been voted')
    expect(signCalls.count).toBe(signedBefore)
    expect(batches).toHaveLength(1)
  })

  it('on connect, a question on chain and one ineligible: hasVoted is true', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B, { canVote: false })])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.hasVoted).toBe(true)
    expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
  })

  it('on connect, every question ineligible: hasVoted is false and vote() throws NoEligibleQuestionError', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false }), q('q-1', UPSTREAM_B, { canVote: false })])
    const { signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.hasVoted).toBe(false)
    const err = await result.current.vote([[0], []]).catch((e) => e)
    expect(err).toBeInstanceOf(NoEligibleQuestionError)
    expect(signCalls.count).toBe(0)
  })

  it('two eligible questions, one on chain: hasVoted stays false', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.hasVoted).toBe(false)
  })

  it('a secret question this call signs without keys throws, but the fresh state is applied first', async () => {
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY', secretUntilTheEnd: true },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY' },
          ],
        }),
      ),
    )
    let q1Eligible = true
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
    const { requested, batches, signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})

    // The voter is removed from q-1's subset after connect: the secret check runs on the fresh state.
    q1Eligible = false
    let err: unknown
    await act(async () => {
      err = await result.current.vote([[0], [1]]).catch((e) => e)
    })
    expect((err as Error).message).toContain('encryption keys are not published yet')
    expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
    expect(signCalls.count).toBe(0)
    expect(requested).toEqual([])
    expect(batches).toHaveLength(0)
  })

  it('an ended process reads no ineligible state, and vote() throws NoOpenQuestionError as today', async () => {
    useTwoQuestions(false, ['ENDED', 'ENDED'])
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false }), q('q-1', UPSTREAM_B, { canVote: false })])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('a process past its end date with questions still live: canVote false reads open and is signed, as on main', async () => {
    // Default endDate is in the past, the questions are live on the wire: not "running" per the guard.
    useTwoQuestions(false, ['READY', 'READY'])
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false }), q('q-1', UPSTREAM_B, { canVote: false })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})

    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    expect(batches).toEqual([[expect.any(String), expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
  })

  it('the form shape (empty ballot and undefined memo for an ineligible question) signs only the eligible one', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false })])
    const { requested, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], []], [undefined, undefined])
    })
    expect(requested).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'ineligible' })
  })

  it('an ineligible question that turns eligible: an empty ballot is refused before anything is signed, then a real answer votes', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let q1Eligible = false
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
    const { signed, requested, batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })

    // The voter is added to q-1's subset after the form was shown.
    q1Eligible = true
    let err: unknown
    await act(async () => {
      err = await result.current.vote([[0], []]).catch((e) => e)
    })
    expect(err).toBeInstanceOf(EligibilityChangedError)
    expect((err as EligibilityChangedError).questions).toEqual([{ questionId: 'q-1' }])
    expect(signCalls.count).toBe(0)
    expect(requested).toEqual([])
    expect(batches).toHaveLength(0)
    // The fresh check is applied: q-1 is no longer shown as ineligible.
    expect(result.current.voteStatus).toEqual({})

    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    expect(batches).toEqual([[expect.any(String), expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
  })

  it('an ineligible question that turns eligible: a real answer is signed normally', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let q1Eligible = false
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    q1Eligible = true
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    expect(batches).toEqual([[expect.any(String), expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
  })

  it('an empty ballot for an ordinary open question is signed and relayed, as on main', async () => {
    // main never validates ballot contents: an empty choices list is encoded and relayed.
    useOneQuestion()
    mockCheck(() => [q('q-0', UPSTREAM_A)])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
  })

  it('an anonymous signed question that is also canVote false reads signed, not ineligible, as on main', async () => {
    useTwoQuestions(true, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false, hasSigned: true }), q('q-1', UPSTREAM_B)])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'signed' })
  })

  it.each([undefined, 'not_in_census'])('a voter outside the census reads no ineligible state (%s)', async (reason) => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    server.use(
      http.post('http://localhost/processes/:processId/check', () =>
        HttpResponse.json({
          belongsToProcess: false,
          weight: MOCK_WEIGHT_HEX,
          questions: [
            q('q-0', UPSTREAM_A, { canVote: false, reason }),
            q('q-1', UPSTREAM_B, { canVote: false, reason }),
          ],
        }),
      ),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
    await act(() => sleep(50))
    expect(result.current.isInCensus).toBe(false)
    expect(result.current.voteStatus).toEqual({})
  })

  it('q-0 paused and eligible, q-1 ongoing and ineligible: NoOpenQuestionError lists only q-0', async () => {
    useTwoQuestions(false, ['PAUSED', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false })])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-0', status: 'PAUSED' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('an ineligible open secret question without keys does not block the eligible question', async () => {
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY', secretUntilTheEnd: true },
          ],
        }),
      ),
    )
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'ineligible' })
  })

  describe('an empty ballot for a question that turned eligible', () => {
    afterEach(() => vi.useRealTimers())

    it('a process past its end date reads every question open, as on main: nothing is refused', async () => {
      // Fake Date only: the election is cached, so the end date stays put and the clock moves past it.
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-11-26T10:00:00Z'))
      useTwoQuestions(false, ['READY', 'READY'], '2026-11-26T10:30:00Z')
      let zeroed = false
      mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: zeroed ? false : true }), q('q-1', UPSTREAM_B, { canVote: false })])
      const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })

      // The end date has passed and the backend zeroes every canVote.
      vi.setSystemTime(new Date('2026-11-26T10:31:00Z'))
      zeroed = true
      let voteId: string | undefined
      await act(async () => {
        voteId = await result.current.vote([[0], []])
      })
      // What main does for this input: both questions are signed and relayed.
      expect(voteId).toEqual(expect.any(String))
      expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
    })

    it('a vote() captured before the connect check resolved still refuses the empty ballot', async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      // The first check (the connect one) waits until released; its answer is the one taken when it was asked.
      let q1Eligible = false
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      let checks = 0
      server.use(
        http.post('http://localhost/processes/:processId/check', async () => {
          const eligible = q1Eligible
          if (++checks === 1) await gate
          return HttpResponse.json({
            belongsToProcess: true,
            weight: MOCK_WEIGHT_HEX,
            questions: [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: eligible })],
          })
        }),
      )
      const { signed, signCalls, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await waitFor(() => expect(result.current.election).not.toBeNull())
      await act(async () => {
        await result.current.auth0({ memberNumber: '5' })
      })
      await act(async () => {
        await result.current.auth1(['123456'])
      })
      // Captured while the connect check is still pending: the form's status is still {}.
      const early = result.current.vote
      release()
      await waitFor(() => expect(result.current.isInCensus).toBe(true))
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })

      q1Eligible = true
      let err: unknown
      await act(async () => {
        err = await early([[0], []]).catch((e) => e)
      })
      expect(err).toBeInstanceOf(EligibilityChangedError)
      expect((err as EligibilityChangedError).questions).toEqual([{ questionId: 'q-1' }])
      expect(signCalls.count).toBe(0)
      expect(batches).toHaveLength(0)
      expect(signed).toEqual([])
    })

    it('vote keeps the same identity across the status ticks of one cast', async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
      mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      const before = result.current.vote
      await act(async () => {
        await result.current.vote([[0], [1]])
      })
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
      expect(result.current.vote).toBe(before)
    })

    it('after the guard fired once, the next empty ballot is not refused by the guard', async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      let q1Eligible = false
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
      const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      q1Eligible = true
      const first = await result.current.vote([[0], []]).catch((e) => e)
      expect(first).toBeInstanceOf(EligibilityChangedError)

      // The form has its fields now; an empty ballot is no longer the guard's business, as on main.
      let second: unknown
      await act(async () => {
        second = await result.current.vote([[0], []]).catch((e) => e)
      })
      expect(second).not.toBeInstanceOf(EligibilityChangedError)
      expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    })

    it('clearVoter forgets the questions shown ineligible: a reconnect with an empty ballot is not refused', async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      let q1Eligible = false
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
      const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
      act(() => result.current.clearVoter())

      q1Eligible = true
      await connect(result)
      let voteId: string | undefined
      await act(async () => {
        voteId = await result.current.vote([[0], []])
      })
      expect(voteId).toEqual(expect.any(String))
      expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    })

    it('re-identifying as another voter on an auth-only census keeps a shown ineligible question guarded until its check lands', async () => {
      // An auth-only census sets the new token in the same batch as the reset: the connect effect never sees a disconnect.
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      server.use(
        http.get('http://localhost/processes/:id', ({ params }) =>
          HttpResponse.json({
            ...mockProcess,
            id: params.id as string,
            endDate: FUTURE_END,
            census: { ...mockProcess.census, anonymous: false, twoFaFields: [] },
            questions: [
              { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY' },
              { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY' },
            ],
          }),
        ),
      )
      let q1Eligible = false
      // The connect check of the new voter is held back, so its state is not applied yet.
      let holdNext = false
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      server.use(
        http.post('http://localhost/processes/:processId/check', async () => {
          const eligible = q1Eligible
          if (holdNext) {
            holdNext = false
            await gate
          }
          return HttpResponse.json({
            belongsToProcess: true,
            weight: MOCK_WEIGHT_HEX,
            questions: [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: eligible })],
          })
        }),
      )
      const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await waitFor(() => expect(result.current.election).not.toBeNull())
      await act(async () => {
        await result.current.auth0({ memberNumber: '5' })
      })
      await waitFor(() => expect(result.current.isInCensus).toBe(true))
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })

      holdNext = true
      await act(async () => {
        await result.current.auth0({ memberNumber: '6' })
      })
      expect(result.current.connected).toBe(true)
      // Still the previous voter's status: nothing has been re-read for the new one yet.
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })

      q1Eligible = true
      let err: unknown
      await act(async () => {
        err = await result.current.vote([[0], []]).catch((e) => e)
      })
      release()
      expect(err).toBeInstanceOf(EligibilityChangedError)
      expect((err as EligibilityChangedError).questions).toEqual([{ questionId: 'q-1' }])
      expect(signed).toEqual([])
    })

    it('an anonymous census refuses the empty ballot before any blind point is requested or any vote stored', async () => {
      useTwoQuestions(true, ['READY', 'READY'], FUTURE_END)
      let q1Eligible = false
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
      const { requested, batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })

      q1Eligible = true
      let err: unknown
      await act(async () => {
        err = await result.current.vote([[0], []]).catch((e) => e)
      })
      expect(err).toBeInstanceOf(EligibilityChangedError)
      expect((err as EligibilityChangedError).questions).toEqual([{ questionId: 'q-1' }])
      expect(signCalls.count).toBe(0)
      expect(requested).toEqual([])
      expect(batches).toHaveLength(0)
      expect(listPendingVotes(UPSTREAM_A)).toEqual([])
      expect(listPendingVotes(UPSTREAM_B)).toEqual([])
    })
  })

  describe('an answered question that turned ineligible', () => {
    for (const anonymous of [false, true]) {
      const census = anonymous ? 'anonymous' : 'plain'

      it(`refuses the answer before anything is signed, then a retry with [] signs only the eligible one (${census} census)`, async () => {
        useTwoQuestions(anonymous, ['READY', 'READY'], FUTURE_END)
        let q1Eligible = true
        mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
        const { requested, batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

        const { result } = renderHook(useVoter, { wrapper })
        await connect(result)
        expect(result.current.voteStatus).toEqual({})

        // The voter leaves q-1's subset after the form showed it eligible.
        q1Eligible = false
        let err: unknown
        await act(async () => {
          err = await result.current.vote([[0], [1]]).catch((e) => e)
        })
        expect(err).toBeInstanceOf(EligibilityChangedError)
        expect((err as EligibilityChangedError).questions).toEqual([{ questionId: 'q-1' }])
        expect(signCalls.count).toBe(0)
        expect(requested).toEqual([])
        expect(batches).toHaveLength(0)
        // The fresh state is applied: the form re-renders q-1 locked.
        expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })

        await act(async () => {
          await result.current.vote([[0], []])
        })
        // Only question A reached the CSP, in either flow.
        expect([...new Set(requested)]).toEqual([UPSTREAM_A])
        expect(batches).toEqual([[expect.any(String)]])
        expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'ineligible' })
      })
    }

    it('a retry that sends the same answer again signs only the eligible question', async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      let q1Eligible = true
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
      const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      q1Eligible = false
      let err: unknown
      await act(async () => {
        err = await result.current.vote([[0], [1]]).catch((e) => e)
      })
      expect(err).toBeInstanceOf(EligibilityChangedError)

      await act(async () => {
        await result.current.vote([[0], [1]])
      })
      expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
      expect(batches).toEqual([[expect.any(String)]])
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'ineligible' })
    })

    it('the same flip with an empty ballot straight away: no error, only the eligible question is signed', async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      let q1Eligible = true
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
      const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      q1Eligible = false
      await act(async () => {
        await result.current.vote([[0], []])
      })
      expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
      expect(batches).toEqual([[expect.any(String)]])
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'ineligible' })
    })

    it('a question an empty ballot is sent for when it turns ineligible is not an error', async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      let q1Eligible = true
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
      mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      q1Eligible = false
      await act(async () => {
        await result.current.vote([[0], []])
      })
      expect(result.current.hasVoted).toBe(true)
    })

    it('both directions in one call: one EligibilityChangedError lists both questions, nothing is signed', async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      let flipped = false
      mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: flipped }), q('q-1', UPSTREAM_B, { canVote: !flipped })])
      const { requested, batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      expect(result.current.voteStatus).toEqual({ 'q-0': 'ineligible' })

      // q-0 becomes eligible (shown ineligible, sent []), q-1 becomes ineligible (shown eligible, sent an answer).
      flipped = true
      let err: unknown
      await act(async () => {
        err = await result.current.vote([[], [1]]).catch((e) => e)
      })
      expect(err).toBeInstanceOf(EligibilityChangedError)
      expect((err as EligibilityChangedError).questions).toEqual([{ questionId: 'q-0' }, { questionId: 'q-1' }])
      expect(signCalls.count).toBe(0)
      expect(requested).toEqual([])
      expect(batches).toHaveLength(0)
    })

    it('a placeholder for a question not yet checked is not refused while the first check is pending', async () => {
      // The app passes a placeholder for q-1, which the first check reads ineligible. Nothing was applied yet: no refusal.
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      let checks = 0
      server.use(
        http.post('http://localhost/processes/:processId/check', async () => {
          // The connect check is held back; the vote()'s own check answers at once.
          if (++checks === 1) await gate
          return HttpResponse.json({
            belongsToProcess: true,
            weight: MOCK_WEIGHT_HEX,
            questions: [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false })],
          })
        }),
      )
      const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await waitFor(() => expect(result.current.election).not.toBeNull())
      await act(async () => {
        await result.current.auth0({ memberNumber: '5' })
      })
      await act(async () => {
        await result.current.auth1(['123456'])
      })
      let err: unknown = null
      await act(async () => {
        err = await result.current.vote([[0], [1]]).then(
          () => null,
          (e: unknown) => e,
        )
      })
      release()
      expect(err).toBeNull()
      expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
      expect(batches).toEqual([[expect.any(String)]])
    })
  })

  describe('hasVoted once the process has ended', () => {
    // The process re-reads itself every few ms: a wire status change re-runs the connect effect.
    function RefreshingWrapper({ children }: { children: React.ReactNode }) {
      return (
        <TestProvider>
          <ElectionProvider
            id={mockProcess.id}
            queryOptions={{ refetchInterval: 20 }}
            voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}
          >
            {children}
          </ElectionProvider>
        </TestProvider>
      )
    }

    /** A running two-question process whose wire statuses and the check's canVote are read at call time. */
    function liveProcess(statuses: () => [string, string]) {
      server.use(
        http.get('http://localhost/processes/:id', ({ params }) => {
          const [s0, s1] = statuses()
          return HttpResponse.json({
            ...mockProcess,
            id: params.id as string,
            endDate: FUTURE_END,
            questions: [
              { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: s0 },
              { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: s1 },
            ],
          })
        }),
      )
    }

    it('a question on chain and one shown ineligible: hasVoted stays true after the process ends', async () => {
      let statuses: [string, string] = ['READY', 'READY']
      liveProcess(() => statuses)
      let ended = false
      mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true, canVote: !ended }), q('q-1', UPSTREAM_B, { canVote: false })])
      mockSignInfo(() => [])
      mockSignAndRelay()

      const { result } = renderHook(useVoter, { wrapper: RefreshingWrapper })
      await connect(result)
      expect(result.current.hasVoted).toBe(true)
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })

      // The process ends: its questions read ENDED and the backend zeroes every canVote.
      statuses = ['ENDED', 'ENDED']
      ended = true
      await waitFor(() => expect(result.current.status).toBe('ENDED'))
      await act(() => sleep(50))
      expect(result.current.voteStatus).toEqual({})
      expect(result.current.hasVoted).toBe(true)
    })

    it('a voter eligible for the question left, who did not vote it: hasVoted stays false after the process ends', async () => {
      let statuses: [string, string] = ['READY', 'READY']
      liveProcess(() => statuses)
      let ended = false
      mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true, canVote: !ended }), q('q-1', UPSTREAM_B, { canVote: !ended })])
      mockSignInfo(() => [])
      mockSignAndRelay()

      const { result } = renderHook(useVoter, { wrapper: RefreshingWrapper })
      await connect(result)
      expect(result.current.hasVoted).toBe(false)

      statuses = ['ENDED', 'ENDED']
      ended = true
      await waitFor(() => expect(result.current.status).toBe('ENDED'))
      await act(() => sleep(50))
      expect(result.current.hasVoted).toBe(false)
    })

    it('an ineligible question that later reads canVote true while running: hasVoted becomes false', async () => {
      let statuses: [string, string] = ['ONGOING', 'ONGOING']
      liveProcess(() => statuses)
      let q1Eligible = false
      mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
      mockSignInfo(() => [])
      mockSignAndRelay()

      const { result } = renderHook(useVoter, { wrapper: RefreshingWrapper })
      await connect(result)
      expect(result.current.hasVoted).toBe(true)

      // A status change re-runs the check: q-1 now reads canVote true while the process runs.
      statuses = ['ONGOING', 'PAUSED']
      q1Eligible = true
      await waitFor(() => expect(result.current.voteStatus).toEqual({}))
      expect(result.current.hasVoted).toBe(false)
    })
  })

  describe('a device clock near the end date', () => {
    it('within five minutes of the end date, a voter with no votable question reads none as ineligible', async () => {
      useTwoQuestions(false, ['READY', 'READY'], new Date(Date.now() + 2 * 60_000).toISOString())
      mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false }), q('q-1', UPSTREAM_B, { canVote: false })])

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      expect(result.current.voteStatus).toEqual({})
    })

    it('inside that margin, a question is still ineligible when another one is eligible', async () => {
      useTwoQuestions(false, ['READY', 'READY'], new Date(Date.now() + 2 * 60_000).toISOString())
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false })])

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
    })
  })
})

describe('ElectionProvider — questions not votable now (votableNow)', () => {
  const FUTURE_END = '2099-01-01T00:00:00Z'
  const NULLIFIER = '5a'.repeat(32)

  /**
   * Refuses the first `times` signing requests on `path` with a whole-batch
   * `status`, running `onRefuse` first. Later requests fall through to the
   * default mocks.
   */
  function refuseSigns(path: 'sign-batch' | 'blind-point', times: number, onRefuse: () => void = () => {}, status = 401) {
    const refusals = { count: 0 }
    server.use(
      http.post(`http://localhost/processes/:processId/${path}`, () => {
        if (refusals.count >= times) return undefined
        refusals.count++
        onRefuse()
        return HttpResponse.json({ error: 'batch refused' }, { status })
      }),
    )
    return refusals
  }

  /** vote() settled inside act, so the state it published has rendered when the test reads it. */
  async function voteOrError(result: { current: ReturnType<typeof useVoter> }, ballots: number[][]): Promise<any> {
    let err: any
    await act(async () => {
      err = await result.current.vote(ballots).catch((e) => e)
    })
    return err
  }

  for (const anonymous of [false, true]) {
    it(`skips a question not votable now, casts the rest and reports it (${anonymous ? 'anonymous' : 'plain'} census)`, async () => {
      useTwoQuestions(anonymous, ['READY', 'READY'], FUTURE_END)
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })])
      const { requested, batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      await act(async () => {
        await result.current.vote([[0], [1]])
      })
      expect(signCalls.count).toBe(1)
      // The anonymous flow asks twice (one per round) for the same question.
      expect([...new Set(requested)]).toEqual([UPSTREAM_A])
      expect(batches).toEqual([[expect.any(String)]])
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
      expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
    })
  }

  it('an absent votableNow signs every open question as before', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    expect(batches).toEqual([[expect.any(String), expect.any(String)]])
    expect(result.current.droppedQuestions).toEqual([])
  })

  it('votableNow true signs every open question as before', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { votableNow: true }), q('q-1', UPSTREAM_B, { votableNow: true })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    expect(batches).toEqual([[expect.any(String), expect.any(String)]])
    expect(result.current.droppedQuestions).toEqual([])
  })

  it('an empty ballot for a question not votable now is skipped and not reported', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], []])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.droppedQuestions).toEqual([])
  })

  it('every open question not votable now: NoOpenQuestionError carries reason and status, nothing is signed', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { votableNow: false, reason: 'paused' }),
    ])
    const { batches, signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([
      { questionId: 'q-0', status: 'ENDED', reason: 'closed' },
      { questionId: 'q-1', status: 'PAUSED', reason: 'paused' },
    ])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
    expect(result.current.droppedQuestions).toEqual([
      { questionId: 'q-0', reason: 'closed' },
      { questionId: 'q-1', reason: 'paused' },
    ])
  })

  it('an unknown reason is still skipped and reported verbatim', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'quota_reached' })])
    const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'quota_reached' }])
  })

  it('an unknown reason keeps the wire status in NoOpenQuestionError (a running question is not called upcoming)', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { votableNow: false, reason: 'quota_reached' }),
      q('q-1', UPSTREAM_B, { votableNow: false, reason: 'quota_reached' }),
    ])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([
      { questionId: 'q-0', status: 'ONGOING', reason: 'quota_reached' },
      { questionId: 'q-1', status: 'ONGOING', reason: 'quota_reached' },
    ])
  })

  for (const reason of ['zero_weight', 'constructor', undefined]) {
    it(`a running question not votable with ${reason ? `reason ${reason}` : 'no reason'} keeps its wire status in NoOpenQuestionError`, async () => {
      useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
      mockCheck(() => [q('q-0', UPSTREAM_A, { votableNow: false, reason }), q('q-1', UPSTREAM_B, { votableNow: false, reason })])
      mockSignAndRelay()

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      const err = await result.current.vote([[0], [1]]).catch((e) => e)
      expect(err).toBeInstanceOf(NoOpenQuestionError)
      expect(err.questions).toEqual([
        { questionId: 'q-0', status: 'ONGOING', ...(reason !== undefined && { reason }) },
        { questionId: 'q-1', status: 'ONGOING', ...(reason !== undefined && { reason }) },
      ])
    })
  }

  it('canVote false with votableNow false stays ineligible while the process runs', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [
      q('q-0', UPSTREAM_A),
      q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'not_eligible' }),
    ])
    const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'ineligible' })
    expect(result.current.droppedQuestions).toEqual([])
  })

  it('a pending stored tx is re-sent even when the check reads votableNow false, with no new signature', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    // The connect re-send fails, so the stored tx is still pending for vote().
    const { batches, signCalls } = mockSignAndRelay((txs) =>
      batches.length === 1 ? jobOf(txs.map(() => 'failed')) : jobOf(txs.map(() => 'completed'), [NULLIFIER]),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('failed'))
    await waitFor(() => expect(result.current.voting).toBe(false))
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(batches).toEqual([['cafebabe'], ['cafebabe']])
    expect(signCalls.count).toBe(0)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
  })

  it('a secret question not votable now, without keys, does not block the rest', async () => {
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY', secretUntilTheEnd: false },
            {
              ...mockProcess.questions[0],
              id: 'q-1',
              upstreamId: UPSTREAM_B,
              status: 'READY',
              secretUntilTheEnd: true,
              encryptionKeys: [],
            },
          ],
        }),
      ),
    )
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
  })

  it('votableNow does not change connect-time state', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})
    expect(result.current.isAbleToVote).toBe(true)
    expect(result.current.droppedQuestions).toEqual([])
    expect(result.current.voterQuestions).toEqual([
      expect.objectContaining({ questionId: 'q-0', canVote: true }),
      expect.objectContaining({ questionId: 'q-1', votableNow: false, reason: 'closed' }),
    ])
  })

  /** Two questions: q-0 is cast by the first vote(), q-1 stays closed. */
  async function castFirstOfTwo() {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let relayed = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: relayed, hasVoted: relayed }),
      q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' }),
    ])
    mockSignAndRelay((txs) => {
      relayed = true
      return jobOf(txs.map(() => 'completed'))
    })
    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
    return result
  }

  it('droppedQuestions is reset by the next vote()', async () => {
    const result = await castFirstOfTwo()
    // Nothing to sign now, and no ballot for the closed question: the next call drops nothing.
    const err = await voteOrError(result, [[0], []])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(result.current.droppedQuestions).toEqual([])
  })

  it('droppedQuestions is reset by clearVoter', async () => {
    const result = await castFirstOfTwo()
    act(() => result.current.clearVoter())
    expect(result.current.droppedQuestions).toEqual([])
  })

  for (const anonymous of [false, true]) {
    it(`a sign batch refused with 401 re-checks once and signs only the questions still votable (${anonymous ? 'anonymous' : 'plain'} census)`, async () => {
      useTwoQuestions(anonymous, ['READY', 'READY'], FUTURE_END)
      let closed = false
      mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, closed ? { votableNow: false, reason: 'closed' } : {})])
      const { requested, batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
      // The question closes while the CSP refuses the batch.
      const refusals = refuseSigns(anonymous ? 'blind-point' : 'sign-batch', 1, () => {
        closed = true
      })

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      await act(async () => {
        await result.current.vote([[0], [1]])
      })
      expect(refusals.count + signCalls.count).toBe(2)
      expect([...new Set(requested)]).toEqual([UPSTREAM_A])
      expect(batches).toEqual([[expect.any(String)]])
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
      expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
    })
  }

  it('a 401 whose re-check shows the same set rethrows the original error after one attempt', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { batches, signCalls } = mockSignAndRelay()
    const refusals = refuseSigns('sign-batch', 1)

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(refusals.count + signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
  })

  it('a 401 whose re-check fails rethrows the original error', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let failing = false
    mockCheck(
      () => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)],
      () => failing,
    )
    const { batches } = mockSignAndRelay()
    refuseSigns('sign-batch', 1, () => {
      failing = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(batches).toHaveLength(0)
  })

  it('a second 401 on the retry is thrown, after exactly two signing attempts', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let closed = false
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, closed ? { votableNow: false, reason: 'closed' } : {})])
    const { batches, signCalls } = mockSignAndRelay()
    const refusals = refuseSigns('sign-batch', 2, () => {
      closed = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(refusals.count + signCalls.count).toBe(2)
    expect(batches).toHaveLength(0)
  })

  it('a 500 from signing is not retried and runs no extra check', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    const checks = mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })])
    const { batches, signCalls } = mockSignAndRelay()
    const refusals = refuseSigns('sign-batch', 1, () => {}, 500)

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const checksBefore = checks.count
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(500)
    expect(refusals.count + signCalls.count).toBe(1)
    // Only vote()'s own fresh check: the refused batch triggers no re-check.
    expect(checks.count - checksBefore).toBe(1)
    expect(batches).toHaveLength(0)
  })

  it('a 401 whose re-check leaves nothing to sign throws NoOpenQuestionError without relaying', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let closed = false
    const notVotable = { votableNow: false, reason: 'closed' }
    mockCheck(() => [q('q-0', UPSTREAM_A, closed ? notVotable : {}), q('q-1', UPSTREAM_B, closed ? notVotable : {})])
    const { batches, signCalls } = mockSignAndRelay()
    refuseSigns('sign-batch', 1, () => {
      closed = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([
      { questionId: 'q-0', status: 'ENDED', reason: 'closed' },
      { questionId: 'q-1', status: 'ENDED', reason: 'closed' },
    ])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
    expect(result.current.droppedQuestions).toEqual([
      { questionId: 'q-0', reason: 'closed' },
      { questionId: 'q-1', reason: 'closed' },
    ])
  })

  it('a 401 on a question-by-question vote whose re-check moves on to the next question throws NoOpenQuestionError', async () => {
    useTwoQuestions(false, ['READY', 'PAUSED'], FUTURE_END)
    let moved = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A, moved ? { votableNow: false, reason: 'closed' } : {}),
      q('q-1', UPSTREAM_B, moved ? {} : { votableNow: false, reason: 'paused' }),
    ])
    const { batches, signCalls } = mockSignAndRelay()
    const refusals = refuseSigns('sign-batch', 1, () => {
      moved = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([
      { questionId: 'q-0', status: 'ENDED', reason: 'closed' },
      { questionId: 'q-1', status: 'PAUSED' },
    ])
    expect(refusals.count + signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-0', reason: 'closed' }])
  })

  it('a question not votable with no mapped reason reads UPCOMING in NoOpenQuestionError before the start date', async () => {
    const FUTURE_START = '2098-01-01T00:00:00Z'
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          startDate: FUTURE_START,
          endDate: FUTURE_END,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY' },
          ],
        }),
      ),
    )
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { votableNow: false, reason: 'zero_weight' }),
      q('q-1', UPSTREAM_B, { votableNow: false }),
    ])
    const { signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([
      { questionId: 'q-0', status: 'UPCOMING', reason: 'zero_weight' },
      { questionId: 'q-1', status: 'UPCOMING' },
    ])
    expect(signCalls.count).toBe(0)
  })

  it('a 401 whose re-check leaves only a pending stored tx relays it alone', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let closed = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: true }),
      q('q-1', UPSTREAM_B, closed ? { votableNow: false, reason: 'closed' } : {}),
    ])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    // The connect re-send fails, so the stored tx is still pending for vote().
    const { batches, signCalls } = mockSignAndRelay((txs) =>
      batches.length === 1 ? jobOf(txs.map(() => 'failed')) : jobOf(txs.map(() => 'completed'), [NULLIFIER]),
    )
    const refusals = refuseSigns('sign-batch', 1, () => {
      closed = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('failed'))
    await waitFor(() => expect(result.current.voting).toBe(false))
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(refusals.count).toBe(1)
    expect(signCalls.count).toBe(0)
    expect(batches).toEqual([['cafebabe'], ['cafebabe']])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
  })

  it('a 401 whose re-check turns a question ineligible rethrows the original error', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let ineligible = false
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, ineligible ? { canVote: false } : {})])
    const { batches, signCalls } = mockSignAndRelay()
    const refusals = refuseSigns('sign-batch', 1, () => {
      ineligible = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(refusals.count + signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
  })

  it('a 401 whose re-check moves a stored tx from pending to confirmed rethrows the original error and relays nothing', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let reCheckChanged = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: true, hasVoted: reCheckChanged }),
      q('q-1', UPSTREAM_B, reCheckChanged ? { votableNow: false, reason: 'closed' } : {}),
    ])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    // The connect re-send fails, so the stored tx is still pending for vote().
    const { batches, signCalls } = mockSignAndRelay((txs) =>
      batches.length === 1 ? jobOf(txs.map(() => 'failed')) : jobOf(txs.map(() => 'completed'), [NULLIFIER]),
    )
    const refusals = refuseSigns('sign-batch', 1, () => {
      reCheckChanged = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('failed'))
    await waitFor(() => expect(result.current.voting).toBe(false))
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(refusals.count + signCalls.count).toBe(1)
    // Only connect's re-send went out: this call relays nothing and adopts no state.
    expect(batches).toEqual([['cafebabe']])
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(result.current.hasVoted).toBe(false)
  })

  it('a 401 whose re-check also turns an answered question ineligible rethrows the original error after one attempt', async () => {
    const UPSTREAM_C = 'cc'.repeat(32)
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY' },
            { ...mockProcess.questions[0], id: 'q-2', upstreamId: UPSTREAM_C, status: 'READY' },
          ],
        }),
      ),
    )
    let changed = false
    // q-0 is paused now and answered: the first check skips it. The re-check reads it ineligible.
    mockCheck(() => [
      q('q-0', UPSTREAM_A, changed ? { canVote: false } : { votableNow: false, reason: 'paused' }),
      q('q-1', UPSTREAM_B),
      q('q-2', UPSTREAM_C, changed ? { votableNow: false, reason: 'closed' } : {}),
    ])
    const { batches, signCalls } = mockSignAndRelay()
    const refusals = refuseSigns('sign-batch', 1, () => {
      changed = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await result.current.vote([[0], [1], [2]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(refusals.count + signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
  })

  it('a session that goes stale during the refused batch rethrows the original 401 and signs nothing more', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { batches, signCalls } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    // The voter clears the session while the CSP refuses the batch.
    let attempts = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', async () => {
        attempts++
        if (attempts > 1) return undefined
        await act(async () => {
          result.current.clearVoter()
        })
        return HttpResponse.json({ error: 'batch refused' }, { status: 401 })
      }),
    )
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(attempts).toBe(1)
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('a re-check that cannot verify the signed questions rethrows the original 401 after one attempt', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    // q-0 is signed but not on chain: its state needs sign-info, which fails once the batch is refused.
    let signInfoDown = false
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    server.use(
      http.post('http://localhost/processes/:processId/sign-info', () =>
        signInfoDown
          ? HttpResponse.json({ error: 'sign-info down' }, { status: 500 })
          : HttpResponse.json({ consumed: [] }),
      ),
    )
    const { batches, signCalls } = mockSignAndRelay()
    const refusals = refuseSigns('sign-batch', 1, () => {
      signInfoDown = true
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(refusals.count + signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
  })
})

/** Refuses the first `times` requests on `path` with `data`; later ones fall through to the default mocks. */
function refuseWith(
  path: 'sign-batch' | 'blind-point' | 'blind-sign',
  data: unknown,
  times = 1,
  { status = 401, code = 40001, onRefuse = () => {} }: { status?: number; code?: number; onRefuse?: () => void } = {},
) {
  const refusals = { count: 0 }
  server.use(
    http.post(`http://localhost/processes/:processId/${path}`, () => {
      if (refusals.count >= times) return undefined
      refusals.count++
      onRefuse()
      return HttpResponse.json({ error: 'refused', code, ...(data !== undefined && { data }) }, { status })
    }),
  )
  return refusals
}

describe('ElectionProvider — a sign refusal that names its reasons (data)', () => {
  const FUTURE_END = '2099-01-01T00:00:00Z'
  const NULLIFIER = '5a'.repeat(32)

  async function voteOrError(result: { current: ReturnType<typeof useVoter> }, ballots: number[][]): Promise<any> {
    let err: any
    await act(async () => {
      err = await result.current.vote(ballots).catch((e) => e)
    })
    return err
  }

  /** Two open questions, both votable per the check; returns the check counter and the sign/relay records. */
  function twoOpen(anonymous = false) {
    useTwoQuestions(anonymous, ['READY', 'READY'], FUTURE_END)
    const checks = mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    return { checks, ...mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed'))) }
  }

  for (const anonymous of [false, true]) {
    it(`drops the refused question and signs the other once, with no re-check (${anonymous ? 'anonymous' : 'plain'} census)`, async () => {
      const { checks, requested, batches, signCalls } = twoOpen(anonymous)
      const refusals = refuseWith(anonymous ? 'blind-point' : 'sign-batch', {
        ballots: [{ index: 1, upstreamId: UPSTREAM_B, reason: 'closed' }],
      })

      const { result } = renderHook(useVoter, { wrapper })
      await connect(result)
      const checksBefore = checks.count
      await act(async () => {
        await result.current.vote([[0], [1]])
      })
      expect(refusals.count).toBe(1)
      expect(signCalls.count).toBe(1)
      expect([...new Set(requested)]).toEqual([UPSTREAM_A])
      expect(batches).toEqual([[expect.any(String)]])
      // Only vote()'s own fresh check: the refusal said why, so nothing is re-checked.
      expect(checks.count - checksBefore).toBe(1)
      expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
      expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
    })
  }

  it('maps a blind-sign refusal by upstreamId, not by its index in round 2', async () => {
    const { checks, batches, signCalls } = twoOpen(true)
    // Index 0 of round 2 is q-0; the id says q-1, and the id wins.
    refuseWith('blind-sign', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'paused' }] })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const checksBefore = checks.count
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signCalls.count).toBe(2)
    expect(batches).toEqual([[expect.any(String)]])
    expect(checks.count - checksBefore).toBe(1)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'paused' }])
  })

  it('rethrows a blind-sign refusal with no upstreamId: its index counts only the ballots given a point', async () => {
    const { batches, signCalls } = twoOpen(true)
    const data = { ballots: [{ index: 0, upstreamId: '', reason: 'paused' }] }
    const refusals = refuseWith('blind-sign', data)

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.data).toEqual(data)
    expect(refusals.count).toBe(1)
    // The one blind-point of the refused attempt: nothing more is signed.
    expect(signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
    expect(result.current.droppedQuestions).toEqual([])
  })

  it('matches a 0x-prefixed, uppercase upstreamId', async () => {
    const { signed } = twoOpen()
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: '0x' + UPSTREAM_A.toUpperCase(), reason: 'paused' }] })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_B])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-0', reason: 'paused' }])
  })

  it('falls back to the index within the batch when the refusal has no upstreamId', async () => {
    const { signed } = twoOpen()
    refuseWith('sign-batch', { ballots: [{ index: 1, upstreamId: '', reason: 'not_eligible' }] })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'not_eligible' }])
  })

  it.each([
    ['missing', { index: 1, reason: 'closed' }],
    ['null', { index: 1, upstreamId: null, reason: 'closed' }],
  ])('maps a ballot with a %s upstreamId by its index', async (_case, ballot) => {
    const { signed } = twoOpen()
    refuseWith('sign-batch', { ballots: [ballot] })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
  })

  it.each([
    ['only malformed ballots', { ballots: [{ index: 'x', upstreamId: UPSTREAM_A }] }],
    ['an empty ballots list', { ballots: [] }],
  ])('a refusal with %s takes the re-check of an older backend', async (_case, data) => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let closed = false
    const checks = mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, closed ? { votableNow: false, reason: 'closed' } : {})])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    refuseWith('sign-batch', data, 1, { onRefuse: () => (closed = true) })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const checksBefore = checks.count
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(checks.count - checksBefore).toBe(2)
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
  })

  it('does not list a refused question given an empty ballot', async () => {
    const { signed } = twoOpen()
    refuseWith('sign-batch', { ballots: [{ index: 1, upstreamId: UPSTREAM_B, reason: 'closed' }] })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], []])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(result.current.droppedQuestions).toEqual([])
  })

  it.each([
    ['names a question not in the batch', { ballots: [{ index: 0, upstreamId: 'cc'.repeat(32), reason: 'unknown_election' }] }],
    ['names one refused ballot and one not in the batch', {
      ballots: [
        { index: 0, upstreamId: UPSTREAM_A, reason: 'closed' },
        { index: 2, upstreamId: '', reason: 'unknown_election' },
      ],
    }],
    ['is a whole-request not_in_census', { reason: 'not_in_census' }],
    ['carries both a whole-request reason and ballots', {
      reason: 'not_in_census',
      ballots: [{ index: 1, upstreamId: UPSTREAM_B, reason: 'closed' }],
    }],
  ])('a refusal that %s is rethrown after one attempt, with no re-check', async (_case, data) => {
    const { checks, batches, signCalls } = twoOpen()
    const refusals = refuseWith('sign-batch', data)

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const checksBefore = checks.count
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(err.data).toEqual(data)
    expect(refusals.count + signCalls.count).toBe(1)
    expect(checks.count - checksBefore).toBe(1)
    expect(batches).toHaveLength(0)
    expect(result.current.droppedQuestions).toEqual([])
  })

  it.each([
    ['zero_weight', 401, 40801],
    ['not_in_census', 404, 40018],
    ['unavailable', 400, 40037],
  ])('a whole-request %s (%i %i) is rethrown keeping its data', async (reason, status, code) => {
    const { batches, signCalls } = twoOpen(code === 40037)
    const refusals = refuseWith(code === 40037 ? 'blind-point' : 'sign-batch', { reason }, 1, { status, code })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.code).toBe(code)
    expect(err.data).toEqual({ reason })
    expect(refusals.count + signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
  })

  it('a second refusal is rethrown after exactly two signing attempts', async () => {
    const { batches, signCalls } = twoOpen()
    // The retry, for q-0 alone, is refused too. Registered first: msw runs the last handler first.
    const second = refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_A, reason: 'paused' }] }, 1)
    const refusals = refuseWith('sign-batch', { ballots: [{ index: 1, upstreamId: UPSTREAM_B, reason: 'closed' }] }, 1)

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.data).toEqual({ ballots: [{ index: 0, upstreamId: UPSTREAM_A, reason: 'paused' }] })
    expect(second.count + refusals.count + signCalls.count).toBe(2)
    expect(batches).toHaveLength(0)
  })

  it('every question refused as not open, with no stored tx: NoOpenQuestionError with the reasons, nothing relayed', async () => {
    const { batches, signCalls } = twoOpen()
    const refusals = refuseWith('sign-batch', {
      ballots: [
        { index: 0, upstreamId: UPSTREAM_A, reason: 'closed' },
        { index: 1, upstreamId: UPSTREAM_B, reason: 'paused' },
      ],
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([
      { questionId: 'q-0', status: 'ENDED', reason: 'closed' },
      { questionId: 'q-1', status: 'PAUSED', reason: 'paused' },
    ])
    expect(refusals.count + signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
    expect(result.current.voteStatus).toEqual({})
    expect(result.current.droppedQuestions).toEqual([
      { questionId: 'q-0', reason: 'closed' },
      { questionId: 'q-1', reason: 'paused' },
    ])
  })

  it('every question refused, one for a reason that is not a status, with no stored tx: the refusal is rethrown', async () => {
    const { batches, signCalls } = twoOpen()
    const data = {
      ballots: [
        { index: 0, upstreamId: UPSTREAM_A, reason: 'closed' },
        { index: 1, upstreamId: UPSTREAM_B, reason: 'not_eligible' },
      ],
    }
    const refusals = refuseWith('sign-batch', data)

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]])
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.data).toEqual(data)
    expect(refusals.count + signCalls.count).toBe(1)
    expect(batches).toHaveLength(0)
    expect(result.current.droppedQuestions).toEqual([])
  })

  it('every fresh question refused but a stored tx pending: the stored tx is relayed alone', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    // The connect re-send fails, so the stored tx is still pending for vote().
    const { batches, signCalls } = mockSignAndRelay((txs) =>
      batches.length === 1 ? jobOf(txs.map(() => 'failed')) : jobOf(txs.map(() => 'completed'), [NULLIFIER]),
    )
    const refusals = refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'closed' }] })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('failed'))
    await waitFor(() => expect(result.current.voting).toBe(false))
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(refusals.count).toBe(1)
    expect(signCalls.count).toBe(0)
    expect(batches).toEqual([['cafebabe'], ['cafebabe']])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
  })

  it('a refusal without data still re-checks, as on an older backend', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let closed = false
    const checks = mockCheck(() => [
      q('q-0', UPSTREAM_A),
      q('q-1', UPSTREAM_B, closed ? { votableNow: false, reason: 'closed' } : {}),
    ])
    const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    refuseWith('sign-batch', undefined, 1, { onRefuse: () => (closed = true) })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const checksBefore = checks.count
    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(checks.count - checksBefore).toBe(2)
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
  })

  it('a session that goes stale during the refused batch rethrows it and signs nothing more', async () => {
    const { batches, signCalls } = twoOpen()
    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    let attempts = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', async () => {
        attempts++
        if (attempts > 1) return undefined
        await act(async () => {
          result.current.clearVoter()
        })
        return HttpResponse.json(
          { error: 'refused', code: 40001, data: { ballots: [{ index: 1, upstreamId: UPSTREAM_B, reason: 'closed' }] } },
          { status: 401 },
        )
      }),
    )
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(attempts).toBe(1)
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })
})

describe('ElectionProvider — a question opens or closes while a stored tx is re-sent', () => {
  it('still publishes what the in-flight re-send confirmed', async () => {
    const NULLIFIER = '5a'.repeat(32)
    let statuses = ['ONGOING', 'PAUSED']
    let landed = false
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: statuses[0] },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: statuses[1] },
          ],
        }),
      ),
      http.post('http://localhost/votes', async () => {
        // The organizer pauses q-0 and opens q-1 while the relay is in flight.
        statuses = ['PAUSED', 'ONGOING']
        await new Promise((r) => setTimeout(r, 300))
        landed = true
        return HttpResponse.json({ jobId: 'job-0' }, { status: 202 })
      }),
      http.get('http://localhost/jobs/:jobId', () =>
        HttpResponse.json({
          jobId: 'job-0',
          status: 'completed',
          type: 'relay_votes',
          result: { votes: [{ processId: 'p', nullifier: NULLIFIER, status: 'completed', voteID: NULLIFIER }] },
        }),
      ),
    )
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true, hasVoted: landed }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })

    const { result } = renderHook(useVoter, {
      wrapper: ({ children }) => (
        <TestProvider>
          <ElectionProvider
            id={mockProcess.id}
            queryOptions={{ refetchInterval: 20 }}
            voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}
          >
            {children}
          </ElectionProvider>
        </TestProvider>
      ),
    })
    await connect(result)
    await waitFor(() => expect(result.current.election?.questions[0].status).toBe('PAUSED'))
    await waitFor(() => expect(landed).toBe(true))
    await waitFor(() => expect(result.current.voting).toBe(false))

    expect(result.current.pendingVotes).toEqual({})
    expect(result.current.voteStatus['q-0']).toBe('confirmed')
    expect(result.current.voteIds['q-0']).toBe(NULLIFIER)
    expect(result.current.voterQuestions.find((v) => v.questionId === 'q-0')?.hasVoted).toBe(true)
  })
})

describe('ElectionProvider — a question opens while vote() is relaying', () => {
  it('keeps the vote result when a voter-state snapshot taken before the relay landed arrives late', async () => {
    const NULLIFIER = '6b'.repeat(32)
    let statuses = ['ONGOING', 'PAUSED']
    let relaying = false
    let lateCheckDone = false
    mockSignAndRelay(() => jobOf(['completed'], [NULLIFIER]))
    mockSignInfo(() => [])
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: statuses[0] },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: statuses[1] },
          ],
        }),
      ),
      http.post('http://localhost/processes/:processId/check', async () => {
        if (!relaying) {
          return HttpResponse.json({
            belongsToProcess: true,
            weight: MOCK_WEIGHT_HEX,
            questions: [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)],
          })
        }
        // The connect effect's check, sent during the relay: it answers late,
        // with the snapshot from before the relay landed.
        await new Promise((r) => setTimeout(r, 600))
        lateCheckDone = true
        return HttpResponse.json({
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)],
        })
      }),
      http.post('http://localhost/votes', async () => {
        // q-1 opens while the relay is in flight, so the connect effect re-runs.
        statuses = ['ONGOING', 'ONGOING']
        relaying = true
        await new Promise((r) => setTimeout(r, 300))
        relaying = false
        return HttpResponse.json({ jobId: 'job-0' }, { status: 202 })
      }),
    )

    const { result } = renderHook(useVoter, {
      wrapper: ({ children }) => (
        <TestProvider>
          <ElectionProvider
            id={mockProcess.id}
            queryOptions={{ refetchInterval: 20 }}
            voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}
          >
            {children}
          </ElectionProvider>
        </TestProvider>
      ),
    })
    await connect(result)

    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    await waitFor(() => expect(lateCheckDone).toBe(true))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })

    expect(result.current.voteStatus['q-0']).toBe('confirmed')
    expect(result.current.voteIds['q-0']).toBe(NULLIFIER)
    expect(result.current.voterQuestions.find((v) => v.questionId === 'q-0')?.hasVoted).toBe(true)
  })
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * q-0 opens and is relayed by vote(); q-1 opens mid-relay and has a stored tx from
 * an earlier session. The connect effect's /check answers `checkDelayMs` after it
 * was sent, with the pre-relay snapshot, so it may land during or after the relay.
 */
async function resendsStoredTxOpenedMidVote(checkDelayMs: number) {
  const NULLIFIER_0 = '5a'.repeat(32)
  const NULLIFIER_1 = '6b'.repeat(32)
  let statuses = ['ONGOING', 'PAUSED']
  let relaying = false
  const relayed: string[][] = []
  mockSignAndRelay(() => ({}))
  mockSignInfo(() => [{ questionId: 'q-1', nullifier: NULLIFIER_1 }])
  savePendingVote(UPSTREAM_B, { owner: OWNER, nullifier: '0x' + NULLIFIER_1, txPayload: 'cafebabe', savedAt: 1 })
  server.use(
    http.get('http://localhost/processes/:id', ({ params }) =>
      HttpResponse.json({
        ...mockProcess,
        id: params.id as string,
        questions: [
          { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: statuses[0] },
          { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: statuses[1] },
        ],
      }),
    ),
    http.post('http://localhost/processes/:processId/check', async () => {
      if (relaying) await sleep(checkDelayMs)
      return HttpResponse.json({
        belongsToProcess: true,
        weight: MOCK_WEIGHT_HEX,
        questions: [q('q-0', UPSTREAM_A, { hasSigned: relaying }), q('q-1', UPSTREAM_B, { hasSigned: true })],
      })
    }),
    http.post('http://localhost/votes', async ({ request }) => {
      const body = (await request.json()) as { votes: Array<{ txPayload: string }> }
      relayed.push(body.votes.map((v) => v.txPayload))
      if (relayed.length === 1) {
        statuses = ['ONGOING', 'ONGOING']
        relaying = true
        await sleep(300)
        relaying = false
      }
      return HttpResponse.json({ jobId: `job-${relayed.length - 1}` }, { status: 202 })
    }),
    http.get('http://localhost/jobs/:jobId', ({ params }) => {
      const nullifier = params.jobId === 'job-0' ? NULLIFIER_0 : NULLIFIER_1
      return HttpResponse.json({
        jobId: params.jobId,
        type: 'relay_votes',
        status: 'completed',
        result: { votes: [{ processId: 'p', nullifier, status: 'completed', voteID: nullifier }] },
      })
    }),
  )

  const { result } = renderHook(useVoter, {
    wrapper: ({ children }) => (
      <TestProvider>
        <ElectionProvider
          id={mockProcess.id}
          queryOptions={{ refetchInterval: 20 }}
          voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}
        >
          {children}
        </ElectionProvider>
      </TestProvider>
    ),
  })
  await connect(result)
  await act(async () => {
    await result.current.vote([[0], [1]])
  })

  // The stored tx of q-1 is posted once it is open, with no new signature.
  await waitFor(() => expect(relayed).toHaveLength(2))
  await waitFor(() => expect(result.current.voting).toBe(false))
  expect(relayed[1]).toEqual(['cafebabe'])
  await waitFor(() => expect(result.current.pendingVotes).toEqual({}))
  expect(result.current.voteStatus['q-0']).toBe('confirmed')
  expect(result.current.voteStatus['q-1']).toBe('confirmed')
}

describe('ElectionProvider — voter state around a vote()', () => {
  it('re-sends a stored tx of a question that opens mid-vote, when the check lands after vote() settles', async () => {
    await resendsStoredTxOpenedMidVote(600)
  })

  it('re-sends a stored tx of a question that opens mid-vote, when the check lands while the relay is in flight', async () => {
    await resendsStoredTxOpenedMidVote(100)
  })

  it('does not write voter A\'s settled vote into voter B\'s session', async () => {
    const NULLIFIER = '6b'.repeat(32)
    let statuses = ['ONGOING', 'PAUSED']
    let release: () => void = () => {}
    const held = new Promise<void>((r) => (release = r))
    let holding = false
    mockSignAndRelay(() => jobOf(['completed'], [NULLIFIER]))
    mockSignInfo(() => [])
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: statuses[0] },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: statuses[1] },
          ],
        }),
      ),
      http.post('http://localhost/votes', async () => {
        holding = true
        await held
        return HttpResponse.json({ jobId: 'job-0' }, { status: 202 })
      }),
    )

    const { result } = renderHook(useVoter, {
      wrapper: ({ children }) => (
        <TestProvider>
          <ElectionProvider
            id={mockProcess.id}
            queryOptions={{ refetchInterval: 20 }}
            voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}
          >
            {children}
          </ElectionProvider>
        </TestProvider>
      ),
    })
    await connect(result)

    let voting: Promise<string> = Promise.resolve('')
    await act(async () => {
      voting = result.current.vote([[0], [1]])
      await waitFor(() => expect(holding).toBe(true))
    })
    // Voter B identifies while A's relay is still open.
    await act(async () => {
      await result.current.auth0({ memberNumber: '6' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
    await waitFor(() => expect(result.current.isInCensus).toBe(true))

    release()
    await act(async () => {
      await voting
    })
    // q-1 opens: B's connect effect re-runs and applies a fresh snapshot.
    statuses = ['ONGOING', 'ONGOING']
    await act(() => sleep(150))

    expect(result.current.voteStatus['q-0']).not.toBe('confirmed')
    expect(result.current.voterQuestions.find((v) => v.questionId === 'q-0')?.hasVoted).toBe(false)
    expect(result.current.hasVoted).toBe(false)
  })

  it('does not leave voter B a \'submitting\' status from voter A\'s vote() signing', async () => {
    const NULLIFIER = '6b'.repeat(32)
    let statuses = ['ONGOING', 'PAUSED']
    let release: () => void = () => {}
    const held = new Promise<void>((r) => (release = r))
    let holding = false
    mockSignAndRelay(() => jobOf(['completed'], [NULLIFIER]))
    mockSignInfo(() => [])
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: statuses[0] },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: statuses[1] },
          ],
        }),
      ),
      http.post('http://localhost/processes/:processId/sign-batch', async ({ request }) => {
        const body = (await request.json()) as { ballots: Array<{ upstreamId: string }> }
        holding = true
        await held
        return HttpResponse.json({
          signatures: body.ballots.map((b) => ({ upstreamId: b.upstreamId, signature: MOCK_CSP_SIGNATURE, weight: MOCK_WEIGHT_HEX })),
        })
      }),
    )

    const { result } = renderHook(useVoter, {
      wrapper: ({ children }) => (
        <TestProvider>
          <ElectionProvider
            id={mockProcess.id}
            queryOptions={{ refetchInterval: 20 }}
            voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}
          >
            {children}
          </ElectionProvider>
        </TestProvider>
      ),
    })
    await connect(result)

    let voting: Promise<string> = Promise.resolve('')
    await act(async () => {
      voting = result.current.vote([[0], [1]])
      await waitFor(() => expect(holding).toBe(true))
    })
    // Voter B identifies while A's relay is still open.
    await act(async () => {
      await result.current.auth0({ memberNumber: '6' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
    await waitFor(() => expect(result.current.isInCensus).toBe(true))

    release()
    await act(async () => {
      await voting
    })
    // q-1 opens: B's connect effect re-runs and applies a fresh snapshot.
    statuses = ['ONGOING', 'ONGOING']
    await act(() => sleep(150))

    expect(result.current.voteStatus['q-0']).not.toBe('submitting')
  })

  it.each([
    ['A voted q-0', ['q-0']],
    ['A voted every question', ['q-0', 'q-1']],
  ])('does not write voter A\'s vote() starting state into voter B\'s session (%s)', async (_name, votedByA) => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'])
    let voter: 'A' | 'B' = 'A'
    let armed = false
    let holding = false
    let release: () => void = () => {}
    const held = new Promise<void>((r) => (release = r))
    mockSignAndRelay(() => jobOf(['completed'], ['6b'.repeat(32)]))
    mockSignInfo(() => [])
    server.use(
      http.post('http://localhost/processes/:processId/check', async () => {
        const body = {
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [
            q('q-0', UPSTREAM_A, { hasVoted: voter === 'A' && votedByA.includes('q-0') }),
            q('q-1', UPSTREAM_B, { hasVoted: voter === 'A' && votedByA.includes('q-1') }),
          ],
        }
        if (armed) {
          armed = false
          holding = true
          await held
        }
        return HttpResponse.json(body)
      }),
    )

    const { result } = renderHook(useVoter, {
      wrapper: ({ children }) => (
        <TestProvider>
          <ElectionProvider id={mockProcess.id} voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}>
            {children}
          </ElectionProvider>
        </TestProvider>
      ),
    })
    await connect(result)

    let voting: Promise<string> = Promise.resolve('')
    await act(async () => {
      armed = true
      voting = result.current.vote([[0], [1]]).catch(() => '')
      await waitFor(() => expect(holding).toBe(true))
    })
    // Voter B identifies while A's /check is still in flight.
    voter = 'B'
    await act(async () => {
      await result.current.auth0({ memberNumber: '6' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
    await waitFor(() => expect(result.current.isInCensus).toBe(true))

    release()
    await act(async () => {
      await voting
    })
    await act(() => sleep(100))

    const values = Object.values(result.current.voteStatus)
    expect(values).not.toContain('confirmed')
    expect(values).not.toContain('signing')
    expect(result.current.hasVoted).toBe(false)
  })

  it('keeps the connect snapshot when vote() throws before it applies state', async () => {
    useTwoQuestions()
    let checks = 0
    server.use(
      http.post('http://localhost/processes/:processId/check', async () => {
        // The connect check is still pending while the integrator calls vote().
        if (++checks === 1) await sleep(300)
        return HttpResponse.json({ belongsToProcess: true, weight: MOCK_WEIGHT_HEX, questions: [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)] })
      }),
    )
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
    // A wrong ballot count throws before any state is applied.
    const err = await result.current.vote([[0]]).catch((e) => e)
    expect(err).toBeInstanceOf(Error)

    await waitFor(() => expect(result.current.isInCensus).toBe(true))
    expect(result.current.voterQuestions).toHaveLength(2)
  })
})

describe('ElectionProvider — vote() with `only`', () => {
  const FUTURE_END = '2099-01-01T00:00:00Z'
  const NULLIFIER = '5a'.repeat(32)
  const UPSTREAM_C = 'cc'.repeat(32)

  /** Three open questions, q-0..q-2, running until 2099. */
  function useThreeQuestions() {
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY' },
            { ...mockProcess.questions[0], id: 'q-2', upstreamId: UPSTREAM_C, status: 'READY' },
          ],
        }),
      ),
    )
  }

  /** Records the upstream ids of every sign-batch request, refused ones too; registered last, it falls through. */
  function recordSignBatches() {
    const asked: string[][] = []
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', async ({ request }) => {
        const body = (await request.clone().json()) as { ballots: Array<{ upstreamId: string }> }
        asked.push(body.ballots.map((b) => b.upstreamId))
      }),
    )
    return asked
  }

  async function voteOrError(
    result: { current: ReturnType<typeof useVoter> },
    ballots: number[][],
    only: unknown,
    memos?: (string | undefined)[],
  ): Promise<any> {
    let err: any
    await act(async () => {
      err = await result.current.vote(ballots, memos, { only: only as string[] }).catch((e) => e)
    })
    return err
  }

  it('AC1: signs and relays only the named question; the other stays answerable for a later call', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let relayed = 0
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: relayed >= 1 }), q('q-1', UPSTREAM_B, { hasVoted: relayed >= 2 })])
    mockSignInfo(() => [])
    const { signed, batches, signCalls } = mockSignAndRelay((txs) => {
      relayed++
      return jobOf(txs.map(() => 'completed'))
    })

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], []], undefined, { only: ['q-0'] })
    })
    expect(signCalls.count).toBe(1)
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    expect(result.current.pendingVotes).toEqual({})
    expect(result.current.droppedQuestions).toEqual([])
    expect(result.current.hasVoted).toBe(false)
    expect(result.current.isAbleToVote).toBe(true)

    await act(async () => {
      await result.current.vote([[], [1]], undefined, { only: ['q-1'] })
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A, UPSTREAM_B])
    expect(batches).toEqual([[expect.any(String)], [expect.any(String)]])
    expect(result.current.hasVoted).toBe(true)
  })

  it('AC2: an empty, unknown or non-array `only` throws before any check or signature', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    const checks = mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const checksBefore = checks.count
    for (const only of [[], ['nope'], 'q-0']) {
      const err = await voteOrError(result, [[0], [1]], only)
      expect(err).toBeInstanceOf(Error)
      expect(err.message).toBe("`only` must be a non-empty array of this process's question ids")
    }
    expect(checks.count).toBe(checksBefore)
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('AC3: a question outside `only` is not reported dropped, and its memo is not checked', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1]], [undefined, 'x'.repeat(300)], { only: ['q-0'] })
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.droppedQuestions).toEqual([])
  })

  it('AC6: `only` naming a question already on chain throws the already-voted error, signing nothing', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]], ['q-0'])
    expect(err).toBeInstanceOf(QuestionsAlreadyVotedError)
    expect(err.name).toBe('QuestionsAlreadyVotedError')
    expect(err.questions).toEqual([{ questionId: 'q-0' }])
    expect(err.message).toBe('Every question named in `only` has already been voted')
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
    expect(result.current.hasVoted).toBe(false)
  })

  it('AC6: `only` with every question of the process on chain throws the already-voted error for the named ones', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B, { hasVoted: true })])
    mockSignInfo(() => [])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]], ['q-0'])
    expect(err).toBeInstanceOf(QuestionsAlreadyVotedError)
    expect(err.questions).toEqual([{ questionId: 'q-0' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
    expect(result.current.hasVoted).toBe(true)
  })

  it('AC6: without `only`, a process fully on chain still throws the plain already-voted error', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B, { hasVoted: true })])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1]], undefined)
    expect(err).not.toBeInstanceOf(QuestionsAlreadyVotedError)
    expect(err.message).toBe('Every question of this process has already been voted')
  })

  it('AC6: `only` naming an ineligible question throws NoEligibleQuestionError for it alone', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false }), q('q-1', UPSTREAM_B)])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[], [1]], ['q-0'])
    expect(err).toBeInstanceOf(NoEligibleQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-0' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('AC7: a 401 without data re-checks and signs only what is left of `only`; q-2 is never signed', async () => {
    useThreeQuestions()
    let closed = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A),
      q('q-1', UPSTREAM_B, closed ? { votableNow: false, reason: 'closed' } : {}),
      q('q-2', UPSTREAM_C),
    ])
    const { batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    const refusals = refuseWith('sign-batch', undefined, 1, {
      onRefuse: () => {
        closed = true
      },
    })
    const asked = recordSignBatches()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1], [2]], undefined, { only: ['q-0', 'q-1'] })
    })
    expect(refusals.count).toBe(1)
    expect(asked).toEqual([[UPSTREAM_A, UPSTREAM_B], [UPSTREAM_A]])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
  })

  it('AC8: a 401 naming a question drops it and signs only the rest of `only`; q-2 is never signed', async () => {
    useThreeQuestions()
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B), q('q-2', UPSTREAM_C)])
    const { batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    const refusals = refuseWith('sign-batch', { ballots: [{ index: 1, upstreamId: UPSTREAM_B, reason: 'closed' }] })
    const asked = recordSignBatches()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await act(async () => {
      await result.current.vote([[0], [1], [2]], undefined, { only: ['q-0', 'q-1'] })
    })
    expect(refusals.count).toBe(1)
    expect(asked).toEqual([[UPSTREAM_A, UPSTREAM_B], [UPSTREAM_A]])
    expect(batches).toEqual([[expect.any(String)]])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-1', reason: 'closed' }])
  })

  it('AC8: a 401 naming the one question of `only` as paused throws NoOpenQuestionError for it alone', async () => {
    useThreeQuestions()
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B), q('q-2', UPSTREAM_C)])
    const { batches } = mockSignAndRelay()
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'paused' }] })
    const asked = recordSignBatches()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1], [2]], ['q-1'])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-1', status: 'PAUSED', reason: 'paused' }])
    expect(asked).toEqual([[UPSTREAM_B]])
    expect(batches).toHaveLength(0)
  })

  it('AC9: a pending question outside `only` is re-sent with the named one, which alone is signed', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    // The connect re-send fails, so the stored tx is still pending for vote().
    const { signed, batches } = mockSignAndRelay((txs) =>
      batches.length === 1
        ? jobOf(txs.map(() => 'failed'))
        : jobOf(
            txs.map(() => 'completed'),
            [NULLIFIER, strip0x(nullifierOf(signed[0]))],
          ),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('failed'))
    await waitFor(() => expect(result.current.voting).toBe(false))
    await act(async () => {
      await result.current.vote([[], [1]], undefined, { only: ['q-1'] })
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_B])
    expect(batches).toEqual([['cafebabe'], ['cafebabe', expect.any(String)]])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
  })

  it('AC10: an answered question outside `only` that turned ineligible does not block the named one', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let q1Eligible = true
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    q1Eligible = false
    await act(async () => {
      await result.current.vote([[0], [1]], undefined, { only: ['q-0'] })
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
  })

  it('AC10: a question outside `only` shown ineligible that turned eligible does not block the named one, and is not signed', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let q1Eligible = false
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: q1Eligible })])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
    q1Eligible = true
    await act(async () => {
      await result.current.vote([[0], []], undefined, { only: ['q-0'] })
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
  })

  it('AC6: questions outside `only` that are unconfirmed or ineligible do not change the already-voted error', async () => {
    useThreeQuestions()
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasVoted: true }),
      q('q-1', UPSTREAM_B, { hasSigned: true }),
      q('q-2', UPSTREAM_C, { canVote: false }),
    ])
    mockSignInfo(() => [])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1], []], ['q-0'])
    expect(err).toBeInstanceOf(QuestionsAlreadyVotedError)
    expect(err.name).toBe('QuestionsAlreadyVotedError')
    expect(err.questions).toEqual([{ questionId: 'q-0' }])
    expect(err.message).toBe('Every question named in `only` has already been voted')
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('AC6: `only` naming only confirmed questions throws the already-voted error even when an unrelated question is pending', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B, { hasSigned: true })])
    mockSignInfo(() => [{ questionId: 'q-1', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_B, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    // The connect re-send fails, so q-1's stored tx is still pending for vote().
    const { batches, signCalls } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'failed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voting).toBe(false))
    const relayed = batches.length
    const err = await voteOrError(result, [[0], [1]], ['q-0'])
    expect(err).toBeInstanceOf(QuestionsAlreadyVotedError)
    expect(err.name).toBe('QuestionsAlreadyVotedError')
    expect(err.message).toBe('Every question named in `only` has already been voted')
    expect(batches).toHaveLength(relayed)
    expect(signCalls.count).toBe(0)
  })

  it('AC7: a 401 without data whose re-check closes the one question of `only` throws NoOpenQuestionError for it alone', async () => {
    useThreeQuestions()
    let closed = false
    mockCheck(() => [
      q('q-0', UPSTREAM_A),
      q('q-1', UPSTREAM_B, closed ? { votableNow: false, reason: 'paused' } : {}),
      q('q-2', UPSTREAM_C),
    ])
    const { batches } = mockSignAndRelay()
    refuseWith('sign-batch', undefined, 1, {
      onRefuse: () => {
        closed = true
      },
    })
    const asked = recordSignBatches()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const err = await voteOrError(result, [[0], [1], [2]], ['q-1'])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-1', status: 'PAUSED', reason: 'paused' }])
    expect(asked).toEqual([[UPSTREAM_B]])
    expect(batches).toHaveLength(0)
  })

  it('works on a copy of `only`: an id pushed after the call is not signed', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { signed, batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const only = ['q-0']
    await act(async () => {
      const cast = result.current.vote([[0], [1]], undefined, { only })
      only.push('q-1')
      await cast
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(batches).toEqual([[expect.any(String)]])
  })

  /**
   * q-0 pending outside `only` (its connect re-send failed) and q-1 as `q1()` says. `later` answers
   * the relays after the connect one; by default they fail.
   */
  async function pendingOutsideOnly(
    q1: () => Partial<Q>,
    {
      anonymous = false,
      statuses = ['READY', 'READY'],
      later = (txs) => jobOf(txs.map(() => 'failed')),
    }: {
      anonymous?: boolean
      statuses?: [string, string]
      later?: (txs: string[], signed: Array<{ upstreamId: string; address: string }>) => object
    } = {},
  ) {
    useTwoQuestions(anonymous, statuses, FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B, q1())])
    if (anonymous) mockVerify(() => [])
    else mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    const records = mockSignAndRelay((txs) =>
      records.batches.length === 1 ? jobOf(txs.map(() => 'failed')) : later(txs, records.signed),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('failed'))
    await waitFor(() => expect(result.current.voting).toBe(false))
    expect(records.batches).toEqual([['cafebabe']])
    return { result, ...records }
  }

  it('a named question that is unconfirmed throws UnconfirmedVoteError and does not re-send the pending one outside `only`', async () => {
    const { result, batches, signCalls } = await pendingOutsideOnly(() => ({ hasSigned: true }))
    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).toBeInstanceOf(UnconfirmedVoteError)
    expect(err.questions).toEqual([{ questionId: 'q-1', status: 'unconfirmed' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toEqual([['cafebabe']])
    expect(result.current.voteStatus['q-0']).toBe('failed')
  })

  it('a named question that is signed (anonymous census) throws UnconfirmedVoteError and does not re-send the pending one outside `only`', async () => {
    const { result, batches, signCalls } = await pendingOutsideOnly(() => ({ hasSigned: true }), { anonymous: true })
    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).toBeInstanceOf(UnconfirmedVoteError)
    expect(err.questions).toEqual([{ questionId: 'q-1', status: 'signed' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toEqual([['cafebabe']])
  })

  it('a named question that is ineligible throws NoEligibleQuestionError and does not re-send the pending one outside `only`', async () => {
    const { result, batches, signCalls } = await pendingOutsideOnly(() => ({ canVote: false }))
    const err = await voteOrError(result, [[], []], ['q-1'])
    expect(err).toBeInstanceOf(NoEligibleQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-1' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toEqual([['cafebabe']])
  })

  it('a named question that is not open throws NoOpenQuestionError and does not re-send the pending one outside `only`', async () => {
    const { result, batches, signCalls } = await pendingOutsideOnly(() => ({}), { statuses: ['READY', 'PAUSED'] })
    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-1', status: 'PAUSED' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toEqual([['cafebabe']])
  })

  it('a 401 naming the one question of `only` as paused does not re-send the pending one outside `only`', async () => {
    const { result, batches } = await pendingOutsideOnly(() => ({}))
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'paused' }] })
    const asked = recordSignBatches()

    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-1', status: 'PAUSED', reason: 'paused' }])
    expect(asked).toEqual([[UPSTREAM_B]])
    expect(batches).toEqual([['cafebabe']])
    expect(result.current.voteStatus['q-0']).toBe('failed')
  })

  it('a 401 naming the one question of `only` with a reason that is no status throws it and does not re-send the pending one', async () => {
    const { result, batches } = await pendingOutsideOnly(() => ({}))
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'zero_weight' }] })

    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect(err.status).toBe(401)
    expect(batches).toEqual([['cafebabe']])
    expect(result.current.voteStatus['q-0']).toBe('failed')
  })

  it('a 401 without data whose re-check pauses the one question of `only` does not re-send the pending one outside `only`', async () => {
    let paused = false
    const { result, batches } = await pendingOutsideOnly(() => (paused ? { votableNow: false, reason: 'paused' } : {}))
    refuseWith('sign-batch', undefined, 1, {
      onRefuse: () => {
        paused = true
      },
    })
    const asked = recordSignBatches()

    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err.questions).toEqual([{ questionId: 'q-1', status: 'PAUSED', reason: 'paused' }])
    expect(asked).toEqual([[UPSTREAM_B]])
    expect(batches).toEqual([['cafebabe']])
    expect(result.current.voteStatus['q-0']).toBe('failed')
  })

  it('every named question on chain throws QuestionsAlreadyVotedError and does not re-send the pending one outside `only`', async () => {
    const { result, batches, signCalls } = await pendingOutsideOnly(() => ({ hasVoted: true }))
    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).toBeInstanceOf(QuestionsAlreadyVotedError)
    expect(err.name).toBe('QuestionsAlreadyVotedError')
    expect(err.questions).toEqual([{ questionId: 'q-1' }])
    expect(signCalls.count).toBe(0)
    expect(batches).toEqual([['cafebabe']])
  })

  it('returns the named question’s vote id when a pending question outside `only` is re-sent with it', async () => {
    const { result, batches, signed } = await pendingOutsideOnly(() => ({}), {
      later: (txs, signed) =>
        jobOf(
          txs.map(() => 'completed'),
          [NULLIFIER, strip0x(nullifierOf(signed[0]))],
        ),
    })
    // Holds the relay's answer, so q-0's status can be read while the batch is out.
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    server.use(http.post('http://localhost/votes', () => gate.then(() => undefined)))
    let voteId: string | undefined
    // A readonly tuple type-checks as `only` (inline, `as const` passes even against `string[]`).
    const only = ['q-1'] as const
    // Type-level only (never called): the relay-tuning options are not per-call options.
    const neverCalled = () =>
      // @ts-expect-error jobTimeoutMs is not a VoteCallOptions key
      result.current.vote([[], [1]], undefined, { jobTimeoutMs: 1 })
    void neverCalled
    let call: Promise<string | undefined> = Promise.resolve(undefined)
    act(() => {
      call = result.current.vote([[], [1]], undefined, { only })
    })
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('submitting'))
    release()
    await act(async () => {
      voteId = await call
    })
    const q1Id = strip0x(nullifierOf(signed[0]))
    expect(batches).toEqual([['cafebabe'], ['cafebabe', expect.any(String)]])
    expect(voteId).toBe(q1Id)
    expect(result.current.voteId).toBe(q1Id)
    expect(result.current.voteIds).toEqual({ 'q-0': NULLIFIER, 'q-1': q1Id })
  })

  it('a CSP that signs none of `only` throws its error and does not re-send the pending one outside `only`', async () => {
    const { result, batches } = await pendingOutsideOnly(() => ({}))
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', async ({ request }) => {
        const body = (await request.json()) as { ballots: Array<{ upstreamId: string }> }
        return HttpResponse.json({
          signatures: body.ballots.map((b) => ({ upstreamId: b.upstreamId, code: 'sign_failed', error: 'csp down' })),
        })
      }),
    )

    // q-0's status from its failed connect re-send: this call does not send it, so it stays.
    const before = result.current.voteStatus['q-0']
    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).not.toBeInstanceOf(PartialVoteError)
    expect(err.message).toMatch(/did not sign question 1/)
    expect(batches).toEqual([['cafebabe']])
    expect(result.current.voteStatus['q-0']).toBe(before)
  })

  it('a partial failure keeps `voteId` off a question outside `only`', async () => {
    const { result } = await pendingOutsideOnly(() => ({}), {
      later: () => jobOf(['completed', 'failed'], [NULLIFIER, 'ff'.repeat(32)]),
    })
    const err = await voteOrError(result, [[], [1]], ['q-1'])
    expect(err).toBeInstanceOf(PartialVoteError)
    expect(err.succeeded).toEqual([{ questionId: 'q-0', voteId: NULLIFIER }])
    expect(err.failed.map((f: { questionId: string }) => f.questionId)).toEqual(['q-1'])
    expect(result.current.voteId).toBeNull()
    expect(result.current.voteIds).toEqual({ 'q-0': NULLIFIER })
  })
})

describe('ElectionProvider — voter check reasons, server end, zero weight and lifecycle', () => {
  const FUTURE_END = '2099-01-01T00:00:00Z'
  const NULLIFIER = '5a'.repeat(32)

  // The process re-reads itself every few ms, so a changed end date reaches the provider.
  function RefetchingWrapper({ children }: { children: React.ReactNode }) {
    return (
      <TestProvider>
        <ElectionProvider id={mockProcess.id} queryOptions={{ refetchInterval: 20 }} voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}>
          {children}
        </ElectionProvider>
      </TestProvider>
    )
  }

  /** Signs in without waiting for membership: for a check that fails. */
  async function signIn(result: { current: ReturnType<typeof useVoter> }) {
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
  }

  /** The process is past its end by the server's clock: every question blocked as closed. */
  const closedAll = () => [
    q('q-0', UPSTREAM_A, { canVote: false, votableNow: false, reason: 'closed' }),
    q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'closed' }),
  ]

  it('a running process the server reads as closed: no voteStatus, endedByServer, status ENDED, and vote() throws NoOpenQuestionError', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(closedAll)
    mockSignInfo(() => [])
    const { signCalls, batches } = mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    expect(result.current.voteStatus).toEqual({})
    expect(result.current.status).toBe('ENDED')

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect(err).not.toBeInstanceOf(NoEligibleQuestionError)
    expect(signCalls.count).toBe(0)
    expect(batches).toHaveLength(0)
  })

  it('closed on q-0 and not_eligible on q-1: only q-1 is ineligible', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { canVote: false, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'not_eligible' }),
    ])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
  })

  it('the end date in the past, q-0 canVote true and q-1 not_eligible: q-1 is ineligible and the process is not ended', async () => {
    useTwoQuestions(false, ['READY', 'READY'])
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false, reason: 'not_eligible' })])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
    expect(result.current.endedByServer).toBe(false)
    expect(result.current.status).toBe('ONGOING')
  })

  it('not_eligible on every question, end two minutes ahead: every question is ineligible', async () => {
    useTwoQuestions(false, ['READY', 'READY'], new Date(Date.now() + 2 * 60_000).toISOString())
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false, reason: 'not_eligible' }), q('q-1', UPSTREAM_B, { canVote: false, reason: 'not_eligible' })])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-0': 'ineligible', 'q-1': 'ineligible' })
  })

  it('an unknown reason with canVote false follows the legacy rule: not ineligible after the end date, ineligible while running', async () => {
    useTwoQuestions(false, ['READY', 'READY'])
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false, reason: 'some_future_reason' }), q('q-1', UPSTREAM_B, { canVote: false, reason: 'some_future_reason' })])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({})
  })

  it('an unknown reason with canVote false while running: ineligible when another question reads canVote true', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { canVote: false, reason: 'some_future_reason' })])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voteStatus).toEqual({ 'q-1': 'ineligible' })
  })

  it('after the server ended the process, clearVoter keeps endedByServer and status', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(closedAll)
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))

    act(() => result.current.clearVoter())
    expect(result.current.endedByServer).toBe(true)
    expect(result.current.status).toBe('ENDED')
  })

  it('after the server ended the process, a check that reads canVote true and refreshVoter() release it', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    let ended = true
    mockCheck(() => (ended ? closedAll() : [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)]))
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))

    ended = false
    act(() => result.current.refreshVoter())
    await waitFor(() => expect(result.current.endedByServer).toBe(false))
    expect(result.current.status).toBe('ONGOING')
  })

  it('after the server ended the process, a new end date drops endedByServer', async () => {
    let endDate = FUTURE_END
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY' },
          ],
        }),
      ),
    )
    mockSignInfo(() => [])
    mockSignAndRelay()
    let ended = true
    mockCheck(() => (ended ? closedAll() : [q('q-0', UPSTREAM_A, { canVote: false, reason: 'not_eligible' }), q('q-1', UPSTREAM_B, { canVote: false, reason: 'not_eligible' })]))

    const { result } = renderHook(useVoter, { wrapper: RefetchingWrapper })
    await connect(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))

    ended = false
    endDate = '2099-06-01T00:00:00Z'
    await waitFor(() => expect(result.current.endedByServer).toBe(false))
  })

  it('canVote false with no reason, past the end date: not ended by the server', async () => {
    useTwoQuestions(false, ['READY', 'READY'])
    mockCheck(() => [q('q-0', UPSTREAM_A, { canVote: false }), q('q-1', UPSTREAM_B, { canVote: false })])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.endedByServer).toBe(false)
    expect(result.current.status).toBe('ONGOING')
  })

  it('zero_weight with canVote true: zeroWeight is true with no voteStatus, and false after clearVoter', async () => {
    useTwoQuestions(false, ['READY', 'READY'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { reason: 'zero_weight' }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.zeroWeight).toBe(true)
    expect(result.current.voteStatus).toEqual({})

    act(() => result.current.clearVoter())
    expect(result.current.zeroWeight).toBe(false)
  })

  it('voterLoaded is false until the check on connect is applied, and voterError is null', async () => {
    useTwoQuestions(false, ['READY', 'READY'])
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])

    const { result } = renderHook(useVoter, { wrapper })
    expect(result.current.voterLoaded).toBe(false)
    await connect(result)
    expect(result.current.voterLoaded).toBe(true)
    expect(result.current.voterError).toBeNull()
  })

  it('a failing check on connect sets voterError with its status; refreshVoter() clears it once the check works', async () => {
    useTwoQuestions(false, ['READY', 'READY'])
    let fail = true
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)], () => fail)

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    expect(result.current.voterError).toBeInstanceOf(VocdoniApiError)
    expect((result.current.voterError as VocdoniApiError).status).toBe(500)
    expect(result.current.voterLoaded).toBe(false)

    fail = false
    act(() => result.current.refreshVoter())
    await waitFor(() => expect(result.current.voterError).toBeNull())
    expect(result.current.voterLoaded).toBe(true)
    expect(result.current.isInCensus).toBe(true)
  })

  it('a failed refresh after a success keeps voterQuestions and sets voterError', async () => {
    useTwoQuestions(false, ['READY', 'READY'])
    let fail = false
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)], () => fail)

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    const questions = result.current.voterQuestions
    expect(questions).toHaveLength(2)

    fail = true
    act(() => result.current.refreshVoter())
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    expect(result.current.voterQuestions).toBe(questions)
    expect(result.current.voterLoaded).toBe(true)
  })

  it('a session opened after the end with q-0 on chain and q-1 not_eligible: hasVoted is true', async () => {
    useTwoQuestions(false, ['ENDED', 'ENDED'])
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { canVote: false, hasVoted: true, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'not_eligible' }),
    ])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.hasVoted).toBe(true)
  })

  it('with the server end and a stored pending tx for the voter, the tx stays in the store and is not re-sent', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { canVote: false, hasSigned: true, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'closed' }),
    ])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    const { batches } = mockSignAndRelay(() => 'pending')

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    await act(() => sleep(50))
    expect(listPendingVotes(UPSTREAM_A)).toHaveLength(1)
    expect(batches).toEqual([])
    expect(result.current.voteStatus['q-0']).not.toBe('submitting')
    expect(result.current.voteStatus['q-0']).not.toBe('confirming')
  })

  it('a question change that re-runs the connect check during a re-send: the server end does not strand the question', async () => {
    // A pending job must stay in flight past the test's waits; the default 300 ms would fail it first.
    // The refetch picks up the question change; the wire status stays the same.
    let q1Status = 'PAUSED'
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'ONGOING' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: q1Status },
          ],
        }),
      ),
    )
    const LongJobWrapper = ({ children }: { children: React.ReactNode }) => (
      <TestProvider>
        <ElectionProvider
          id={mockProcess.id}
          queryOptions={{ refetchInterval: 20 }}
          voteOptions={{ jobTimeoutMs: 60_000, reconcile: { attempts: 3, intervalMs: 20 } }}
        >
          {children}
        </ElectionProvider>
      </TestProvider>
    )
    let ended = false
    mockCheck(() => (ended ? closedAll() : [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)]))
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let settle = false
    const { batches } = mockSignAndRelay(() => (settle ? jobOf(['failed']) : 'pending'))

    const { result } = renderHook(useVoter, { wrapper: LongJobWrapper })
    await connect(result)
    await waitFor(() => expect(['submitting', 'confirming']).toContain(result.current.voteStatus['q-0']))
    expect(batches).toHaveLength(1)

    ended = true
    q1Status = 'READY'
    await waitFor(() => expect(result.current.endedByServer).toBe(true))

    settle = true
    await waitFor(() => expect(result.current.voting).toBe(false))
    expect(result.current.voteStatus['q-0']).not.toBe('submitting')
    expect(result.current.voteStatus['q-0']).not.toBe('confirming')
  })

  it('refreshVoter() during a pending relay makes no check and applies nothing; once the relay settles, a read runs and sees the server end', async () => {
    retryDelay.ms = 20
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    const LongJobWrapper = ({ children }: { children: React.ReactNode }) => (
      <TestProvider>
        <ElectionProvider id={mockProcess.id} voteOptions={{ jobTimeoutMs: 60_000, reconcile: { attempts: 3, intervalMs: 20 } }}>
          {children}
        </ElectionProvider>
      </TestProvider>
    )
    let ended = false
    const calls = mockCheck(() => (ended ? closedAll() : [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)]))
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let settle = false
    const { batches } = mockSignAndRelay(() => (settle ? jobOf(['failed']) : 'pending'))

    const { result } = renderHook(useVoter, { wrapper: LongJobWrapper })
    await connect(result)
    await waitFor(() => expect(['submitting', 'confirming']).toContain(result.current.voteStatus['q-0']))
    expect(batches).toHaveLength(1)

    const before = calls.count
    ended = true
    act(() => result.current.refreshVoter())
    await act(() => sleep(100))
    expect(calls.count).toBe(before)
    expect(result.current.endedByServer).toBe(false)

    settle = true
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    expect(calls.count).toBeGreaterThan(before)
    expect(batches).toHaveLength(1)
  })

  it('a check applied inside vote() sets the server end, and the latch flip settles', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [])
    mockSignAndRelay()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.endedByServer).toBe(false)

    // The process closes between the connect check and the cast's own check.
    const calls = mockCheck(closedAll)
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    expect(result.current.status).toBe('ENDED')

    await act(() => sleep(50))
    const settled = calls.count
    await act(() => sleep(100))
    expect(calls.count).toBe(settled)
  })

  /** q-0 stored signed with its connect re-send failed, and the process still reads ONGOING. */
  async function storedSignedRelayFailed(
    anonymous: boolean,
    later: (txs: string[]) => object = (txs) => jobOf(txs.map(() => 'failed')),
    extra: Array<{ id: string; upstreamId: string }> = [],
  ) {
    useTwoQuestions(anonymous, ['ONGOING', 'ONGOING'], FUTURE_END, extra)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: true }),
      q('q-1', UPSTREAM_B),
      ...extra.map((e) => q(e.id, e.upstreamId)),
    ])
    if (anonymous) mockVerify(() => [])
    else mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    const records = mockSignAndRelay((txs) => (records.batches.length === 1 ? jobOf(txs.map(() => 'failed')) : later(txs)))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('failed'))
    await waitFor(() => expect(result.current.voting).toBe(false))
    expect(records.batches).toEqual([['cafebabe']])
    return { result, ...records }
  }

  it.each([
    ['a plain', false],
    ['an anonymous', true],
  ])('%s census: the vote() whose check first reads the end sends nothing and throws NoOpenQuestionError', async (_, anonymous) => {
    const { result, batches, signCalls } = await storedSignedRelayFailed(anonymous)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: true, canVote: false, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'closed' }),
    ])

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect((err as NoOpenQuestionError).questions.map((e) => [e.questionId, e.status])).toEqual([
      ['q-0', 'ENDED'],
      ['q-1', 'ENDED'],
    ])
    expect(batches).toHaveLength(1)
    expect(signCalls.count).toBe(0)
    expect(listPendingVotes(UPSTREAM_A)).toHaveLength(1)
    await waitFor(() => expect(result.current.voting).toBe(false))
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
  })

  it('a 401 without data whose re-check reads the end sends none of the stored txs and throws NoOpenQuestionError', async () => {
    const { result, batches } = await storedSignedRelayFailed(false)
    let closed = false
    mockCheck(() =>
      closed
        ? [
            q('q-0', UPSTREAM_A, { hasSigned: true, canVote: false, votableNow: false, reason: 'closed' }),
            q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'closed' }),
          ]
        : [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)],
    )
    refuseWith('sign-batch', undefined, 1, { onRefuse: () => (closed = true) })

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect((err as NoOpenQuestionError).questions.map((e) => [e.questionId, e.status])).toEqual([
      ['q-0', 'ENDED'],
      ['q-1', 'ENDED'],
    ])
    expect(batches).toHaveLength(1)
    expect(listPendingVotes(UPSTREAM_A)).toHaveLength(1)
    await waitFor(() => expect(result.current.voting).toBe(false))
  })

  it('a check that reads neither end nor open after connect read the end sends nothing: the latch keeps the stored tx unsent', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    mockCheck(closedAll)
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    const { batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'failed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    expect(batches).toHaveLength(0)

    // Neither a closed nor an open reason on any question: only the latch says the process ended.
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true, canVote: false }), q('q-1', UPSTREAM_B, { canVote: false })])
    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect((err as NoOpenQuestionError).questions.find((e) => e.questionId === 'q-0')?.status).toBe('ENDED')
    expect(batches).toHaveLength(0)
    await waitFor(() => expect(result.current.voting).toBe(false))
  })

  it.each([
    ['a plain', false],
    ['an anonymous', true],
  ])('%s census: a closing check that also reports the stored vote as cast keeps it recognised and sends nothing', async (_, anonymous) => {
    const { result, batches } = await storedSignedRelayFailed(anonymous)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasVoted: true, hasSigned: true, canVote: false, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'closed' }),
    ])

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect((err as NoOpenQuestionError).questions.map((e) => e.questionId)).toEqual(['q-1'])
    expect(batches).toHaveLength(1)
    await waitFor(() => expect(result.current.pendingVotes).toEqual({}))
    expect(result.current.voterQuestions.find((v) => v.questionId === 'q-0')?.hasVoted).toBe(true)
    expect(result.current.voteIds['q-0']).toBe(NULLIFIER)
    // An anonymous census keeps the nullifier of a confirmed vote, without its tx.
    expect(listPendingVotes(UPSTREAM_A).filter((e) => e.txPayload)).toEqual([])
  })

  it('a closing check that reports the stored vote as cast and q-1 not_eligible: every question is done', async () => {
    const { result, batches } = await storedSignedRelayFailed(false)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasVoted: true, hasSigned: true, canVote: false, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'not_eligible' }),
    ])

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toBe('Every question of this process has already been voted')
    await waitFor(() => expect(result.current.hasVoted).toBe(true))
    expect(batches).toHaveLength(1)
  })

  it('a stored question the check reads as closed early is not re-sent: with the other one over too, vote() throws NoOpenQuestionError', async () => {
    const { result, batches } = await storedSignedRelayFailed(false)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: true, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' }),
    ])

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect((err as NoOpenQuestionError).questions.map((e) => [e.questionId, e.status])).toEqual([
      ['q-0', 'ENDED'],
      ['q-1', 'ENDED'],
    ])
    expect(batches).toHaveLength(1)
    expect(listPendingVotes(UPSTREAM_A)).toHaveLength(1)
    expect(['submitting', 'confirming']).not.toContain(result.current.voteStatus['q-0'])
    await waitFor(() => expect(result.current.voting).toBe(false))
  })

  it('only the stored question the check reads as closed early is left out: the open one is signed and relayed alone', async () => {
    const { result, batches, signed } = await storedSignedRelayFailed(false, (txs) => jobOf(txs.map(() => 'completed')))
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true, votableNow: false, reason: 'closed' }), q('q-1', UPSTREAM_B)])

    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_B])
    expect(batches).toHaveLength(2)
    expect(batches[1]).toHaveLength(1)
    expect(batches[1]).not.toEqual(['cafebabe'])
    expect(listPendingVotes(UPSTREAM_A).map((e) => e.txPayload)).toEqual(['cafebabe'])
    expect(['submitting', 'confirming']).not.toContain(result.current.voteStatus['q-0'])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-0', reason: 'closed' }])
    await waitFor(() => expect(result.current.voting).toBe(false))
  })

  it('a stored question closed early and outside `only` is reported as dropped too, whatever its ballot', async () => {
    const { result, batches } = await storedSignedRelayFailed(false, (txs) => jobOf(txs.map(() => 'completed')))
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true, votableNow: false, reason: 'canceled' }), q('q-1', UPSTREAM_B)])

    await act(async () => {
      await result.current.vote([[], [1]], undefined, { only: ['q-1'] })
    })
    expect(batches[1]).toHaveLength(1)
    expect(batches[1]).not.toEqual(['cafebabe'])
    expect(result.current.droppedQuestions).toEqual([{ questionId: 'q-0', reason: 'canceled' }])
  })

  it('a stored question the check still reads as open is re-sent when the other one is closed early', async () => {
    const { result, batches } = await storedSignedRelayFailed(false, (txs) => jobOf(txs.map(() => 'completed')))
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })])

    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(batches).toHaveLength(2)
    expect(batches[1]).toEqual(['cafebabe'])
    await waitFor(() => expect(result.current.voting).toBe(false))
  })

  it('a refused "closed" with a stored tx pending: a re-check that reads the end sends no stored tx and throws NoOpenQuestionError', async () => {
    const { result, batches } = await storedSignedRelayFailed(false)
    let closed = false
    mockCheck(() =>
      closed
        ? [
            q('q-0', UPSTREAM_A, { hasSigned: true, canVote: false, votableNow: false, reason: 'closed' }),
            q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'closed' }),
          ]
        : [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)],
    )
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'closed' }] }, 1, {
      onRefuse: () => (closed = true),
    })

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect((err as NoOpenQuestionError).questions.map((e) => [e.questionId, e.status])).toEqual([
      ['q-0', 'ENDED'],
      ['q-1', 'ENDED'],
    ])
    expect(batches).toHaveLength(1)
    await waitFor(() => expect(result.current.voting).toBe(false))
  })

  it('a refused "canceled" with a stored tx pending: a re-check that reads the cancel sends no stored tx', async () => {
    const { result, batches } = await storedSignedRelayFailed(false)
    let over = {}
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true, ...over }), q('q-1', UPSTREAM_B, over)])
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'canceled' }] }, 1, {
      onRefuse: () => (over = { votableNow: false, reason: 'canceled' }),
    })

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(NoOpenQuestionError)
    expect((err as NoOpenQuestionError).questions.map((e) => [e.questionId, e.status])).toEqual([
      ['q-0', 'CANCELED'],
      ['q-1', 'CANCELED'],
    ])
    expect(batches).toHaveLength(1)
  })

  it.each([false, true])('connect re-sends only the stored vote whose question is still open (anonymous: %s)', async (anonymous) => {
    const OTHER = '5b'.repeat(32)
    useTwoQuestions(anonymous, ['ONGOING', 'ONGOING'], FUTURE_END)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: true, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { hasSigned: true }),
    ])
    if (anonymous) mockVerify(() => [])
    else
      mockSignInfo(() => [
        { questionId: 'q-0', nullifier: NULLIFIER },
        { questionId: 'q-1', nullifier: OTHER },
      ])
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    savePendingVote(UPSTREAM_B, { owner: OWNER, nullifier: '0x' + OTHER, txPayload: 'deadbeef', savedAt: 1 })
    const { batches } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voteStatus).toEqual({ 'q-1': 'confirmed' }))
    expect(batches).toEqual([['deadbeef']])
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(listPendingVotes(UPSTREAM_A).map((e) => e.txPayload)).toEqual(['cafebabe'])
  })

  it('a refused "closed" with a stored tx pending: a re-check that still reads the stored question open re-sends it', async () => {
    const { result, batches } = await storedSignedRelayFailed(false, (txs) => jobOf(txs.map(() => 'completed')))
    let closed = false
    mockCheck(() =>
      closed
        ? [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B, { votableNow: false, reason: 'closed' })]
        : [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)],
    )
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'closed' }] }, 1, {
      onRefuse: () => (closed = true),
    })

    await act(async () => {
      await result.current.vote([[0], [1]])
    })
    expect(batches).toHaveLength(2)
    expect(batches[1]).toEqual(['cafebabe'])
    await waitFor(() => expect(result.current.voting).toBe(false))
  })

  it('a refused "closed" with a stored tx pending: when the re-check fails, the original 401 is thrown and nothing is re-sent', async () => {
    const { result, batches } = await storedSignedRelayFailed(false)
    let closed = false
    mockCheck(
      () => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)],
      () => closed,
    )
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'closed' }] }, 1, {
      onRefuse: () => (closed = true),
    })

    const err = await result.current.vote([[0], [1]]).catch((e) => e)
    expect(err).toBeInstanceOf(VocdoniApiError)
    expect((err as VocdoniApiError).status).toBe(401)
    expect(batches).toHaveLength(1)
    await waitFor(() => expect(result.current.voting).toBe(false))
  })

  it('a refused "closed" whose re-check also closes a question left to sign: that one is not stuck at signing', async () => {
    const UPSTREAM_C = 'cc'.repeat(32)
    const { result, batches, signCalls } = await storedSignedRelayFailed(false, (txs) => jobOf(txs.map(() => 'completed')), [
      { id: 'q-2', upstreamId: UPSTREAM_C },
    ])
    let closed = false
    const over = () => (closed ? { votableNow: false, reason: 'closed' } : {})
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: true }),
      q('q-1', UPSTREAM_B, over()),
      q('q-2', UPSTREAM_C, over()),
    ])
    refuseWith('sign-batch', { ballots: [{ index: 0, upstreamId: UPSTREAM_B, reason: 'closed' }] }, 1, {
      onRefuse: () => (closed = true),
    })

    await act(async () => {
      await result.current.vote([[0], [1], [1]])
    })
    expect(signCalls.count).toBe(0)
    expect(batches).toEqual([['cafebabe'], ['cafebabe']])
    expect(result.current.voteStatus).toEqual({ 'q-0': 'confirmed' })
    expect(result.current.droppedQuestions).toEqual([
      { questionId: 'q-1', reason: 'closed' },
      { questionId: 'q-2', reason: 'closed' },
    ])
  })

  it('re-identifying on an auth-only census starts from no voter state: a 401 check after a zero-weight one reads not loaded', async () => {
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          census: { ...mockProcess.census, twoFaFields: [] },
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'ONGOING' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'ONGOING' },
          ],
        }),
      ),
    )
    let tokens = 0
    server.use(
      http.post('http://localhost/processes/:processId/auth/0', () => HttpResponse.json({ authToken: `tok-${++tokens}` })),
    )
    // tok-1: zero weight; tok-2: refused; tok-3: held until released.
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let hold = false
    server.use(
      http.post('http://localhost/processes/:processId/check', async ({ request }) => {
        const { authToken } = (await request.json()) as { authToken: string }
        if (authToken === 'tok-2') return HttpResponse.json({ error: 'refused' }, { status: 401 })
        if (authToken === 'tok-3' && hold) await held
        return HttpResponse.json({
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A, { reason: 'zero_weight' }), q('q-1', UPSTREAM_B)],
        })
      }),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await waitFor(() => expect(result.current.zeroWeight).toBe(true))
    expect(result.current.voterLoaded).toBe(true)

    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    expect((result.current.voterError as VocdoniApiError).status).toBe(401)
    expect(result.current.voterLoaded).toBe(false)
    expect(result.current.zeroWeight).toBe(false)

    hold = true
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await act(() => sleep(50))
    expect(result.current.voterError).toBeNull()
    expect(result.current.voterLoaded).toBe(false)
    expect(result.current.zeroWeight).toBe(false)

    release()
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    expect(result.current.zeroWeight).toBe(true)
  })
})

describe('ElectionProvider — refreshVoter() and the check are read-only', () => {
  const FUTURE_END = '2099-01-01T00:00:00Z'
  const NULLIFIER = '5a'.repeat(32)

  // A pending job must stay in flight past the test's waits.
  const LongJobWrapper = ({ children }: { children: React.ReactNode }) => (
    <TestProvider>
      <ElectionProvider id={mockProcess.id} voteOptions={{ jobTimeoutMs: 60_000, reconcile: { attempts: 3, intervalMs: 20 } }}>
        {children}
      </ElectionProvider>
    </TestProvider>
  )

  /** Signs in without waiting for membership: for a check that fails or is held. */
  async function signIn(result: { current: ReturnType<typeof useVoter> }) {
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
  }

  /** Every POST /votes answers 503 from now on; counts the attempts. */
  function relayUnavailable() {
    const posts = { count: 0 }
    server.use(
      http.post('http://localhost/votes', () => {
        posts.count++
        return HttpResponse.json({ error: 'unavailable' }, { status: 503 })
      }),
    )
    return posts
  }

  /** A focus change and an online toggle, each with a real transition, so both listeners fire. */
  function focusAndReconnect() {
    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    act(() => {
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
    })
  }

  afterEach(() => {
    retryDelay.ms = undefined
    focusManager.setFocused(undefined)
    onlineManager.setOnline(true)
  })

  it('refreshVoter() and a focus or reconnect never re-send a stored vote whose relay failed', async () => {
    useTwoQuestions(false, ['ONGOING', 'PAUSED'], FUTURE_END)
    let signed = false
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: signed }), q('q-1', UPSTREAM_B, { canVote: false, reason: 'paused' })])
    mockSignInfo(() => (signed ? [{ questionId: 'q-0', nullifier: strip0x(ownNullifier(UPSTREAM_A) ?? '') }] : []))
    mockSignAndRelay()
    const posts = relayUnavailable()

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    await expect(result.current.vote([[0], [1]], undefined, { only: ['q-0'] })).rejects.toThrow()
    expect(posts.count).toBe(1)

    signed = true
    await act(async () => result.current.refreshVoter())
    focusAndReconnect()
    await act(() => sleep(100))
    expect(posts.count).toBe(1)
    expect(result.current.pendingVotes['q-0']).toBe(true)

    // The stored vote is still there for the voter's next vote().
    await expect(result.current.vote([[0], [1]], undefined, { only: ['q-0'] })).rejects.toThrow()
    expect(posts.count).toBe(2)
  })

  it('a refresh and a focus during the connect check make one read and no extra relay', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let hold = true
    let checks = 0
    server.use(
      http.post('http://localhost/processes/:processId/check', async () => {
        checks++
        if (hold) await held
        return HttpResponse.json({
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)],
        })
      }),
    )
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    const { batches } = mockSignAndRelay(() => jobOf(['completed']))

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await act(async () => result.current.refreshVoter())
    focusAndReconnect()

    hold = false
    release()
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    await act(() => sleep(100))
    expect(batches).toHaveLength(1)
    expect(checks).toBe(2)
  })

  it('a failed connect check is retried by itself; the retry does not re-send, and the next vote() sends the stored vote', async () => {
    retryDelay.ms = 20
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let checks = 0
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)], () => ++checks === 1)
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    const { batches } = mockSignAndRelay(() => jobOf(['completed']))

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    expect(result.current.voterError).toBeNull()
    expect(result.current.pendingVotes['q-0']).toBe(true)
    expect(batches).toHaveLength(0)

    await act(async () => {
      await result.current.vote([[0], [1]], undefined, { only: ['q-0'] })
    })
    expect(batches).toHaveLength(1)
  })

  it('a 401 check arms no retry; a focus checks again', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    let checks = 0
    server.use(
      http.post('http://localhost/processes/:processId/check', () => {
        checks++
        return HttpResponse.json({ error: 'refused' }, { status: 401 })
      }),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    expect((result.current.voterError as VocdoniApiError).status).toBe(401)
    const before = checks
    await act(() => sleep(150))
    expect(checks).toBe(before)

    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    await waitFor(() => expect(checks).toBe(before + 1))
  })

  it('zeroWeight is false when a question is voted, even if another reads zero_weight', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasVoted: true }), q('q-1', UPSTREAM_B, { canVote: false, reason: 'zero_weight' })])
    mockSignInfo(() => [])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    expect(result.current.voterLoaded).toBe(true)
    expect(result.current.zeroWeight).toBe(false)
  })

  it('a refresh during a relay neither re-sends nor downgrades the question; the settled job confirms it', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    let settle = false
    const { batches } = mockSignAndRelay(() => (settle ? jobOf(['completed']) : 'pending'))

    const { result } = renderHook(useVoter, { wrapper: LongJobWrapper })
    await connect(result)
    await waitFor(() => expect(['submitting', 'confirming']).toContain(result.current.voteStatus['q-0']))
    expect(batches).toHaveLength(1)

    await act(async () => result.current.refreshVoter())
    await act(() => sleep(100))
    expect(batches).toHaveLength(1)
    expect(['submitting', 'confirming']).toContain(result.current.voteStatus['q-0'])

    settle = true
    await waitFor(() => expect(result.current.voting).toBe(false))
    expect(result.current.voteStatus['q-0']).toBe('confirmed')
    expect(result.current.pendingVotes['q-0']).toBeUndefined()
    await act(() => sleep(100))
    expect(batches).toHaveLength(1)
  })

  it('clearVoter() after a failed check: no retry reads the check again', async () => {
    retryDelay.ms = 20
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    const calls = mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)], () => true)

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    act(() => result.current.clearVoter())
    const after = calls.count
    await act(() => sleep(100))
    expect(calls.count).toBe(after)
  })

  it('unmounting after a failed check: no retry reads the check again', async () => {
    retryDelay.ms = 20
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    const calls = mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)], () => true)

    const { result, unmount } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    unmount()
    const after = calls.count
    await act(() => sleep(100))
    expect(calls.count).toBe(after)
  })

  it('a refresh read held across clearVoter() applies nothing once released', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let hold = false
    server.use(
      http.post('http://localhost/processes/:processId/check', async () => {
        if (hold) await held
        return HttpResponse.json({
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)],
        })
      }),
    )
    mockSignInfo(() => [])

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    hold = true
    await act(async () => result.current.refreshVoter())
    act(() => result.current.clearVoter())

    release()
    await act(() => sleep(50))
    expect(result.current.voterLoaded).toBe(false)
    expect(result.current.voterQuestions).toHaveLength(0)
  })

  it('a check answered before vote() does not blank the stored vote when it lands after the relay failed', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    let signed = false
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let holdNext = false
    server.use(
      http.post('http://localhost/processes/:processId/check', async () => {
        // The answer is read now and delivered late, as a slow response would be.
        const answer = {
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A, { hasSigned: signed }), q('q-1', UPSTREAM_B)],
        }
        if (holdNext) {
          holdNext = false
          await held
        }
        return HttpResponse.json(answer)
      }),
    )
    mockSignInfo(() => (signed ? [{ questionId: 'q-0', nullifier: strip0x(ownNullifier(UPSTREAM_A) ?? '') }] : []))
    mockSignAndRelay()
    const posts = relayUnavailable()
    // Marks the question signed, then falls through to the signing handler.
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () => {
        signed = true
      }),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await connect(result)
    holdNext = true
    act(() => result.current.refreshVoter())
    await waitFor(() => expect(holdNext).toBe(false))
    await expect(result.current.vote([[0], [1]], undefined, { only: ['q-0'] })).rejects.toThrow()
    await waitFor(() => expect(result.current.pendingVotes['q-0']).toBe(true))
    expect(result.current.voteStatus['q-0']).toBe('failed')

    release()
    await act(() => sleep(100))
    expect(listPendingVotes(UPSTREAM_A)).toHaveLength(1)
    expect(result.current.pendingVotes['q-0']).toBe(true)
    expect(result.current.voteStatus['q-0']).toBe('failed')
    expect(posts.count).toBe(1)
  })

  it('a voter check that ends while a relay is in flight applies nothing', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    let checks = 0
    let holdCall = 0
    let release = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.post('http://localhost/processes/:processId/check', async () => {
        const n = ++checks
        const body = {
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)],
        }
        if (n === holdCall) await held
        return HttpResponse.json(body)
      }),
    )
    mockSignInfo(() => [])
    let settle = false
    const { batches } = mockSignAndRelay(() => (settle ? jobOf(['completed']) : 'pending'))

    const { result } = renderHook(useVoter, { wrapper: LongJobWrapper })
    await connect(result)
    holdCall = checks + 1
    act(() => result.current.refreshVoter())
    await waitFor(() => expect(checks).toBe(2))

    const cast = result.current.vote([[0], [1]], undefined, { only: ['q-0'] })
    await waitFor(() => expect(batches).toHaveLength(1))
    const status = result.current.voteStatus['q-0']
    const pending = result.current.pendingVotes

    release()
    await act(() => sleep(100))
    expect(result.current.voteStatus['q-0']).toBe(status)
    expect(result.current.pendingVotes).toEqual(pending)

    settle = true
    await cast
    expect(batches).toHaveLength(1)
  })

  it('no voter check is requested while a cast is in flight', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    const calls = mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    mockSignInfo(() => [])
    let settle = false
    const { batches } = mockSignAndRelay(() => (settle ? jobOf(['completed']) : 'pending'))

    const { result } = renderHook(useVoter, { wrapper: LongJobWrapper })
    await connect(result)
    const cast = result.current.vote([[0], [1]], undefined, { only: ['q-0'] })
    await waitFor(() => expect(batches).toHaveLength(1))

    const before = calls.count
    act(() => result.current.refreshVoter())
    focusAndReconnect()
    await act(() => sleep(100))
    expect(calls.count).toBe(before)

    settle = true
    await cast
  })

  const NULLIFIER_B = '6b'.repeat(32)
  const VERIFY_FAILED = 'Could not verify your voting status; try again'
  const closedBoth = (q0Signed: boolean) => [
    q('q-0', UPSTREAM_A, { hasSigned: q0Signed, canVote: false, votableNow: false, reason: 'closed' }),
    q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'closed' }),
  ]

  it('refreshVoter() after a latched end whose next check reads open re-sends nothing; vote() sends the stored vote', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let ended = true
    mockCheck(() => (ended ? closedBoth(true) : [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)]))
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    const { batches } = mockSignAndRelay(() => jobOf(['completed']))

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    await act(() => sleep(50))
    expect(batches).toHaveLength(0)

    ended = false
    await act(async () => result.current.refreshVoter())
    focusAndReconnect()
    await waitFor(() => expect(result.current.endedByServer).toBe(false))
    await act(() => sleep(100))
    expect(batches).toHaveLength(0)
    expect(result.current.pendingVotes['q-0']).toBe(true)

    await act(async () => {
      await result.current.vote([[0], [1]], undefined, { only: ['q-0'] })
    })
    expect(batches).toHaveLength(1)
  })

  it('signing in again while the end is latched re-sends once when the check reads open', async () => {
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let ended = true
    mockCheck(() => (ended ? closedBoth(true) : [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)]))
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    const { batches } = mockSignAndRelay(() => jobOf(['completed']))

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    act(() => result.current.clearVoter())

    ended = false
    await signIn(result)
    await waitFor(() => expect(batches).toHaveLength(1))
    await act(() => sleep(100))
    expect(batches).toHaveLength(1)
  })

  it('an end date moved on the process read re-sends once when the check reads open', async () => {
    let endDate = FUTURE_END
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'ONGOING' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'ONGOING' },
          ],
        }),
      ),
    )
    const RefetchingWrapper = ({ children }: { children: React.ReactNode }) => (
      <TestProvider>
        <ElectionProvider id={mockProcess.id} queryOptions={{ refetchInterval: 20 }} voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}>
          {children}
        </ElectionProvider>
      </TestProvider>
    )
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let ended = true
    mockCheck(() => (ended ? closedBoth(true) : [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)]))
    mockSignInfo(() => [{ questionId: 'q-0', nullifier: NULLIFIER }])
    const { batches } = mockSignAndRelay(() => jobOf(['completed']))

    const { result } = renderHook(useVoter, { wrapper: RefetchingWrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    await act(() => sleep(50))
    expect(batches).toHaveLength(0)

    ended = false
    endDate = '2099-06-01T00:00:00Z'
    await waitFor(() => expect(batches).toHaveLength(1))
    await act(() => sleep(100))
    expect(batches).toHaveLength(1)
  })

  it('a focus whose vote verification fails keeps the applied votes, sets voterError, and clears it on the retry', async () => {
    retryDelay.ms = 20
    useTwoQuestions(true, ['ONGOING', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    savePendingVote(UPSTREAM_B, { owner: OWNER, nullifier: '0x' + NULLIFIER_B, txPayload: 'cafebabe', savedAt: 1 })
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B, { hasSigned: true })])
    let failVerify = false
    mockVerify(() => [NULLIFIER, NULLIFIER_B], () => failVerify)

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    await waitFor(() => expect(result.current.voterQuestions.map((q) => q.hasVoted)).toEqual([true, true]))

    failVerify = true
    focusAndReconnect()
    await waitFor(() => expect(result.current.voterError?.message).toBe(VERIFY_FAILED))
    expect(result.current.voterQuestions.map((q) => q.hasVoted)).toEqual([true, true])

    failVerify = false
    await waitFor(() => expect(result.current.voterError).toBeNull())
    expect(result.current.voterQuestions.map((q) => q.hasVoted)).toEqual([true, true])
  })

  it('a focus whose sign-info fails keeps a pending vote pending, and sets voterError until the retry', async () => {
    retryDelay.ms = 20
    useTwoQuestions(false, ['PAUSED', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true, canVote: false, reason: 'paused' }), q('q-1', UPSTREAM_B)])
    let failInfo = false
    server.use(
      http.post('http://localhost/processes/:processId/sign-info', () =>
        failInfo
          ? HttpResponse.json({ error: 'unavailable' }, { status: 503 })
          : HttpResponse.json({
              consumed: [{ questionId: 'q-0', nullifier: NULLIFIER, upstreamId: '', at: '2026-01-01T00:00:00Z' }],
            }),
      ),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    expect(result.current.pendingVotes['q-0']).toBe(true)

    failInfo = true
    focusAndReconnect()
    await waitFor(() => expect(result.current.voterError?.message).toBe(VERIFY_FAILED))
    expect(result.current.pendingVotes['q-0']).toBe(true)
    expect(result.current.voteStatus['q-0']).not.toBe('unconfirmed')

    failInfo = false
    await waitFor(() => expect(result.current.voterError).toBeNull())
    expect(result.current.pendingVotes['q-0']).toBe(true)
  })

  it('a focus whose sign-info fails still takes in the server end, and keeps the pending vote', async () => {
    useTwoQuestions(false, ['PAUSED', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let ended = false
    const closed = { canVote: false, votableNow: false, reason: 'closed' }
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { hasSigned: true, ...(ended ? closed : {}) }),
      q('q-1', UPSTREAM_B, ended ? closed : {}),
    ])
    server.use(
      http.post('http://localhost/processes/:processId/sign-info', () =>
        ended
          ? HttpResponse.json({ error: 'unavailable' }, { status: 503 })
          : HttpResponse.json({
              consumed: [{ questionId: 'q-0', nullifier: NULLIFIER, upstreamId: '', at: '2026-01-01T00:00:00Z' }],
            }),
      ),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.pendingVotes['q-0']).toBe(true))
    expect(result.current.endedByServer).toBe(false)

    ended = true
    focusAndReconnect()
    await waitFor(() => expect(result.current.voterError?.message).toBe(VERIFY_FAILED))
    expect(result.current.endedByServer).toBe(true)
    expect(result.current.status).toBe('ENDED')
    expect(result.current.pendingVotes['q-0']).toBe(true)
  })

  it('a connect check whose sign-info fails sets voterError, and its retry reads without re-sending', async () => {
    retryDelay.ms = 20
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    const { batches } = mockSignAndRelay()
    let failInfo = true
    server.use(
      http.post('http://localhost/processes/:processId/sign-info', () =>
        failInfo
          ? HttpResponse.json({ error: 'unavailable' }, { status: 503 })
          : HttpResponse.json({
              consumed: [{ questionId: 'q-0', nullifier: NULLIFIER, upstreamId: '', at: '2026-01-01T00:00:00Z' }],
            }),
      ),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    await waitFor(() => expect(result.current.voterError?.message).toBe(VERIFY_FAILED))

    failInfo = false
    await waitFor(() => expect(result.current.voterError).toBeNull())
    expect(result.current.pendingVotes['q-0']).toBe(true)
    await act(() => sleep(100))
    expect(batches).toHaveLength(0)
  })

  it('a question change whose sign-info fails keeps a pending vote pending, and retries', async () => {
    retryDelay.ms = 20
    let q1Status = 'PAUSED'
    let failInfo = false
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE_END,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'PAUSED' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: q1Status },
          ],
        }),
      ),
      http.post('http://localhost/processes/:processId/sign-info', () =>
        failInfo
          ? HttpResponse.json({ error: 'unavailable' }, { status: 503 })
          : HttpResponse.json({
              consumed: [{ questionId: 'q-0', nullifier: NULLIFIER, upstreamId: '', at: '2026-01-01T00:00:00Z' }],
            }),
      ),
    )
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    const RefetchingWrapper = ({ children }: { children: React.ReactNode }) => (
      <TestProvider>
        <ElectionProvider id={mockProcess.id} queryOptions={{ refetchInterval: 20 }}>
          {children}
        </ElectionProvider>
      </TestProvider>
    )

    const { result } = renderHook(useVoter, { wrapper: RefetchingWrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.pendingVotes['q-0']).toBe(true))

    failInfo = true
    q1Status = 'ONGOING'
    await waitFor(() => expect(result.current.voterError?.message).toBe(VERIFY_FAILED))
    expect(result.current.pendingVotes['q-0']).toBe(true)

    failInfo = false
    await waitFor(() => expect(result.current.voterError).toBeNull())
    expect(result.current.pendingVotes['q-0']).toBe(true)
  })

  it('a retry that reads the first state while its sign-info fails applies it, and says so', async () => {
    retryDelay.ms = 20
    useTwoQuestions(false, ['ONGOING', 'ONGOING'], FUTURE_END)
    savePendingVote(UPSTREAM_A, { owner: OWNER, nullifier: '0x' + NULLIFIER, txPayload: 'cafebabe', savedAt: 1 })
    let checks = 0
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)], () => ++checks === 1)
    let failInfo = true
    server.use(
      http.post('http://localhost/processes/:processId/sign-info', () =>
        failInfo
          ? HttpResponse.json({ error: 'unavailable' }, { status: 503 })
          : HttpResponse.json({
              consumed: [{ questionId: 'q-0', nullifier: NULLIFIER, upstreamId: '', at: '2026-01-01T00:00:00Z' }],
            }),
      ),
    )

    const { result } = renderHook(useVoter, { wrapper })
    await signIn(result)
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    expect(result.current.voterError?.message).toBe(VERIFY_FAILED)

    failInfo = false
    await waitFor(() => expect(result.current.voterError).toBeNull())
  })
})
