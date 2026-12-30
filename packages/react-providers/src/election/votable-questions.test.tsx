import { act, renderHook, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import type { VotingProcessQuestion, VotingProcessResponse } from '@vocdoni/api-types'
import { useQueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it } from 'vitest'
import { strip0x, voteNullifier } from '@vocdoni/api-voting'
import { MOCK_CSP_SIGNATURE, MOCK_WEIGHT_HEX, mockProcess } from '../../../../mocks/handlers'
import { server } from '../../../../mocks/server'
import { TestProvider } from '../test-utils'
import { ElectionProvider, electionQueryKeys, useElection, type ElectionContextValue } from './ElectionProvider'
import { savePendingVote } from './pending-votes'
import {
  awaitingKeysQuestionIds,
  resendableQuestionIds,
  useAwaitingKeysQuestionIds,
  useResendableQuestionIds,
  useVotableQuestionIds,
  votableQuestionIds,
  type VotableQuestionsInput,
} from './votable-questions'

const NOW = new Date('2026-06-01T12:00:00Z')
const PAST = '2024-01-01T00:00:00Z'
const FUTURE = '2999-01-01T00:00:00Z'

const UPSTREAM_A = 'aa'.repeat(32)
const UPSTREAM_B = 'bb'.repeat(32)

/** A voter who is loaded and in the census, with `questions` of a process that is ONGOING now. */
function voter(
  questions: Array<Partial<VotingProcessQuestion> & { id: string }>,
  over: Partial<VotableQuestionsInput> & { endDate?: string } = {},
): VotableQuestionsInput {
  const { endDate = FUTURE, ...rest } = over
  const election = {
    ...mockProcess,
    startDate: PAST,
    endDate,
    questions: questions.map((q) => ({ ...mockProcess.questions[0], status: 'ONGOING', ...q })),
  } as unknown as VotingProcessResponse
  return {
    election,
    status: 'ONGOING',
    voterLoaded: true,
    isInCensus: true,
    zeroWeight: false,
    voterQuestions: [],
    voteStatus: {},
    pendingVotes: {},
    voting: false,
    ...rest,
  }
}

describe('resendableQuestionIds', () => {
  it('lists the open questions whose stored vote failed, in process order, and no votable one', () => {
    const input = voter([{ id: 'q-2' }, { id: 'q-0' }, { id: 'q-1' }], {
      pendingVotes: { 'q-2': true, 'q-0': true },
      voteStatus: { 'q-2': 'failed', 'q-0': 'failed' },
    })
    expect(resendableQuestionIds(input, NOW)).toEqual(['q-2', 'q-0'])
    expect(votableQuestionIds(input, NOW)).toEqual(['q-1'])
  })

  it.each<[string, Partial<VotableQuestionsInput>]>([
    ['no status yet', {}],
    ['a status of submitting', { voteStatus: { 'q-1': 'submitting' } }],
    ['a status of confirming', { voteStatus: { 'q-1': 'confirming' } }],
    ['a status of failed', { voteStatus: { 'q-1': 'failed' } }],
  ])('lists a stored vote with %s, when nothing is being sent', (_, over) => {
    const input = voter([{ id: 'q-0' }, { id: 'q-1' }], { ...over, pendingVotes: { 'q-1': true } })
    expect(resendableQuestionIds(input, NOW)).toEqual(['q-1'])
  })

  it('leaves out every stored vote while a vote is being relayed', () => {
    const input = voter([{ id: 'q-0' }], { voting: true, pendingVotes: { 'q-0': true }, voteStatus: { 'q-0': 'failed' } })
    expect(resendableQuestionIds(input, NOW)).toEqual([])
  })

  it.each<[string, Partial<VotableQuestionsInput>, Partial<VotingProcessQuestion> & { id: string }]>([
    ['a failed vote with no stored tx', { voteStatus: { 'q-1': 'failed' } }, { id: 'q-1' }],
    ['a stored vote on a paused question', { pendingVotes: { 'q-1': true }, voteStatus: { 'q-1': 'failed' } }, { id: 'q-1', status: 'PAUSED' }],
    ['a stored vote on a closed question', { pendingVotes: { 'q-1': true }, voteStatus: { 'q-1': 'failed' } }, { id: 'q-1', status: 'ENDED' }],
    ['a stored vote already on chain', { pendingVotes: { 'q-1': true }, voteStatus: { 'q-1': 'failed' }, voterQuestions: [{ questionId: 'q-1', canVote: true, hasVoted: true }] }, { id: 'q-1' }],
  ])('leaves out %s', (_, over, question) => {
    const input = voter([{ id: 'q-0' }, question], over)
    expect(resendableQuestionIds(input, NOW)).toEqual([])
  })

  it('keeps a stored vote whatever the zero weight, eligibility or encryption keys now say', () => {
    const input = voter([{ id: 'q-0', secretUntilTheEnd: true }], {
      zeroWeight: true,
      pendingVotes: { 'q-0': true },
      voteStatus: { 'q-0': 'failed' },
      voterQuestions: [{ questionId: 'q-0', canVote: false, hasVoted: false }],
    })
    expect(resendableQuestionIds(input, NOW)).toEqual(['q-0'])
  })

  it('leaves out every stored vote once the process is closed by the schedule', () => {
    const input = voter([{ id: 'q-0' }], { endDate: PAST, pendingVotes: { 'q-0': true }, voteStatus: { 'q-0': 'failed' } })
    expect(resendableQuestionIds(input, NOW)).toEqual([])
  })
})

describe('a question the check reads as over while the process read still has it open', () => {
  const read = (reason: string, pending: boolean) =>
    voter([{ id: 'q-0' }, { id: 'q-1' }], {
      pendingVotes: pending ? { 'q-0': true, 'q-1': true } : {},
      voterQuestions: [{ questionId: 'q-1', canVote: true, hasVoted: false, votableNow: false, reason }],
    })

  it.each(['closed', 'canceled'])('is in neither list when the reason is %s', (reason) => {
    expect(votableQuestionIds(read(reason, false), NOW)).toEqual(['q-0'])
    expect(resendableQuestionIds(read(reason, true), NOW)).toEqual(['q-0'])
  })

  it('stays listed for a reason that may have changed since the check', () => {
    expect(votableQuestionIds(read('paused', false), NOW)).toEqual(['q-0', 'q-1'])
    expect(resendableQuestionIds(read('paused', true), NOW)).toEqual(['q-0', 'q-1'])
  })
})

describe('awaitingKeysQuestionIds', () => {
  it('lists the open secret questions without keys, and keeps them out of the votable list', () => {
    const input = voter([
      { id: 'q-0' },
      { id: 'q-1', secretUntilTheEnd: true },
      { id: 'q-2', secretUntilTheEnd: true, encryptionKeys: [{ index: 0, key: 'aa' }] },
    ])
    expect(awaitingKeysQuestionIds(input, NOW)).toEqual(['q-1'])
    expect(votableQuestionIds(input, NOW)).toEqual(['q-0', 'q-2'])
  })

  it.each<[string, Partial<VotableQuestionsInput>, Partial<VotingProcessQuestion> & { id: string }]>([
    ['a paused question', {}, { id: 'q-1', status: 'PAUSED' }],
    ['an ineligible question', { voteStatus: { 'q-1': 'ineligible' } }, { id: 'q-1' }],
    ['a question on chain', { voterQuestions: [{ questionId: 'q-1', canVote: true, hasVoted: true }] }, { id: 'q-1' }],
    ['a stored vote', { pendingVotes: { 'q-1': true } }, { id: 'q-1' }],
    ['a zero weight', { zeroWeight: true }, { id: 'q-1' }],
    ['a voter check not loaded', { voterLoaded: false }, { id: 'q-1' }],
  ])('leaves out %s', (_, over, question) => {
    const input = voter([{ id: 'q-0' }, { ...question, secretUntilTheEnd: true }], over)
    expect(awaitingKeysQuestionIds(input, NOW)).toEqual([])
  })
})

describe('votableQuestionIds', () => {
  it('returns the open, eligible, unvoted questions in process order', () => {
    const input = voter([{ id: 'q-2' }, { id: 'q-0' }, { id: 'q-1' }])
    expect(votableQuestionIds(input, NOW)).toEqual(['q-2', 'q-0', 'q-1'])
  })

  it.each<[string, Partial<VotableQuestionsInput>, Partial<VotingProcessQuestion> & { id: string }]>([
    ['a paused question beside an open one', {}, { id: 'q-1', status: 'PAUSED' }],
    ['a canceled question', {}, { id: 'q-1', status: 'CANCELED' }],
    ['a question ended by the stored status', {}, { id: 'q-1', status: 'ENDED' }],
    ['a question with an end time already past', {}, { id: 'q-1', endedAt: '2026-01-01T00:00:00Z' }],
    ['a question the voter is not eligible for', { voteStatus: { 'q-1': 'ineligible' } }, { id: 'q-1' }],
    ['a question with a vote on chain', { voterQuestions: [{ questionId: 'q-1', canVote: true, hasVoted: true }] }, { id: 'q-1' }],
    ['a question confirmed in this session', { voteStatus: { 'q-1': 'confirmed' } }, { id: 'q-1' }],
    ['a question signed for but not verifiable from this tab', { voteStatus: { 'q-1': 'signed' } }, { id: 'q-1' }],
    ['a question left unconfirmed', { voteStatus: { 'q-1': 'unconfirmed' } }, { id: 'q-1' }],
    ['a question being submitted', { voteStatus: { 'q-1': 'submitting' } }, { id: 'q-1' }],
    ['a question being confirmed', { voteStatus: { 'q-1': 'confirming' } }, { id: 'q-1' }],
    ['a question its voter entry marks as not eligible', { voterQuestions: [{ questionId: 'q-1', canVote: false, hasVoted: false }] }, { id: 'q-1' }],
    ['a secret question whose keys are not published', {}, { id: 'q-1', secretUntilTheEnd: true }],
    ['a question with a stored tx to re-send', { pendingVotes: { 'q-1': true }, voteStatus: { 'q-1': 'failed' } }, { id: 'q-1' }],
  ])('leaves out %s', (_, over, question) => {
    const input = voter([{ id: 'q-0' }, question], over)
    expect(votableQuestionIds(input, NOW)).toEqual(['q-0'])
  })

  it('keeps a question whose last vote failed and has no stored tx', () => {
    const input = voter([{ id: 'q-0' }], { voteStatus: { 'q-0': 'failed' } })
    expect(votableQuestionIds(input, NOW)).toEqual(['q-0'])
  })

  it('keeps a secret question once its keys are published', () => {
    const input = voter([{ id: 'q-0', secretUntilTheEnd: true, encryptionKeys: [{ index: 0, key: 'aa' }] }])
    expect(votableQuestionIds(input, NOW)).toEqual(['q-0'])
  })

  it('keeps a question whose sign batch was refused', () => {
    const input = voter([{ id: 'q-0' }], { voteStatus: { 'q-0': 'signing' } })
    expect(votableQuestionIds(input, NOW)).toEqual(['q-0'])
  })

  it('leaves out every question once the process is closed by the schedule, even if its stored status is ONGOING', () => {
    const input = voter([{ id: 'q-0' }, { id: 'q-1' }], { endDate: PAST })
    expect(votableQuestionIds(input, NOW)).toEqual([])
  })

  it.each<[string, Partial<VotableQuestionsInput>]>([
    ['the process is UPCOMING', { status: 'UPCOMING' }],
    ['the process reads ENDED', { status: 'ENDED' }],
    ['the voter check has not run', { voterLoaded: false }],
    ['the voter is not in the census', { isInCensus: false }],
    ['the census weight is zero', { zeroWeight: true }],
    ['there is no election', { election: null }],
  ])('returns nothing when %s', (_, over) => {
    expect(votableQuestionIds(voter([{ id: 'q-0' }], over), NOW)).toEqual([])
  })
})

// Hook tests run through the real provider, against the mocked API.

const q = (questionId: string, upstreamId: string, over: Record<string, unknown> = {}) => ({
  questionId,
  upstreamId,
  canVote: true,
  hasVoted: false,
  hasSigned: false,
  ...over,
})

function mockCheck(questions: () => object[]) {
  server.use(
    http.post('http://localhost/processes/:processId/check', () =>
      HttpResponse.json({ belongsToProcess: true, weight: MOCK_WEIGHT_HEX, questions: questions() }),
    ),
  )
}

/** Records the batch-signed ballots and the relayed batches; the relay job answers `job(batch)`. */
function mockSignAndRelay(
  job: (txs: string[]) => object,
  refuse: (ballotUpstreamId: string) => boolean = () => false,
) {
  const signed: Array<{ upstreamId: string; address: string }> = []
  const batches: string[][] = []
  server.use(
    http.post('http://localhost/processes/:processId/sign-batch', async ({ request }) => {
      const body = (await request.json()) as { ballots: Array<{ upstreamId: string; address: string }> }
      signed.push(...body.ballots)
      return HttpResponse.json({
        signatures: body.ballots.map((b) =>
          refuse(b.upstreamId)
            ? { upstreamId: b.upstreamId, error: 'refused' }
            : { upstreamId: b.upstreamId, signature: MOCK_CSP_SIGNATURE, weight: MOCK_WEIGHT_HEX },
        ),
      })
    }),
    http.post('http://localhost/votes', async ({ request }) => {
      const body = (await request.json()) as { votes: Array<{ txPayload: string }> }
      batches.push(body.votes.map((v) => v.txPayload))
      return HttpResponse.json({ jobId: `job-${batches.length - 1}` }, { status: 202 })
    }),
    http.get('http://localhost/jobs/:jobId', ({ params }) => {
      const batch = batches[Number(String(params.jobId).slice(4))]
      return HttpResponse.json({ jobId: params.jobId, type: 'relay_votes', ...job(batch) })
    }),
  )
  return { signed, batches }
}

/** A relay_votes job body; with `nullifiers`, each envelope carries its real nullifier. */
const jobOf = (statuses: Array<'completed' | 'failed'>, nullifiers?: string[]) => ({
  status: statuses.every((s) => s === 'completed') ? 'completed' : 'failed',
  result: {
    votes: statuses.map((status, i) => {
      const nullifier = nullifiers?.[i] ?? `n-${i}`
      return status === 'completed'
        ? { processId: 'p', nullifier, status, voteID: nullifiers ? nullifier : `vote-${i}` }
        : { processId: 'p', nullifier, status, error: 'could not submit signed tx: API error: 502 ()' }
    }),
  },
})

/** sha256('{"memberNumber":"5"}') — the owner of the voter `connect()` identifies. */
const OWNER = '8167d5dc4919186f999eb3dd105c40ebf7f29ff46ba329a0232a7fbcdabd1549'
const OWN_ADDRESS = '0x' + '22'.repeat(20)

/** Stores the voter's own signed tx for `upstreamId`, and has sign-info report its signature consumed. */
function storeOwnVote(upstreamId: string, questionId: string, txPayload: string) {
  const nullifier = voteNullifier(OWN_ADDRESS, upstreamId)
  savePendingVote(upstreamId, { owner: OWNER, nullifier, txPayload, savedAt: Date.now() })
  server.use(
    http.post('http://localhost/processes/:processId/sign-info', () =>
      HttpResponse.json({
        consumed: [{ questionId, nullifier: strip0x(nullifier), upstreamId: '', at: '2026-01-01T00:00:00Z' }],
      }),
    ),
  )
  return nullifier
}

/** A two-question process whose statuses the test mutates; the provider re-reads it on `invalidate`. */
function useLiveProcess(statuses: [string, string], census = mockProcess.census) {
  server.use(
    http.get('http://localhost/processes/:id', ({ params }) =>
      HttpResponse.json({
        ...mockProcess,
        id: params.id as string,
        endDate: FUTURE,
        census,
        questions: [
          { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: statuses[0] },
          { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: statuses[1] },
        ],
      }),
    ),
  )
  return statuses
}

const invalidateProcess = (queryClient: ReturnType<typeof useQueryClient>) =>
  queryClient.invalidateQueries({ queryKey: electionQueryKeys.election(mockProcess.id) })

function useElectionAndIds() {
  return {
    ...useElection(),
    ids: useVotableQuestionIds(),
    resendable: useResendableQuestionIds(),
    awaiting: useAwaitingKeysQuestionIds(),
    queryClient: useQueryClient(),
  }
}

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <TestProvider>
      <ElectionProvider id={mockProcess.id} voteOptions={{ jobTimeoutMs: 300, reconcile: { attempts: 3, intervalMs: 20 } }}>
        {children}
      </ElectionProvider>
    </TestProvider>
  )
}

/** A two-question process with a future end date, so the schedule does not close it. */
function useOpenProcess(census = mockProcess.census, endDate = FUTURE) {
  server.use(
    http.get('http://localhost/processes/:id', ({ params }) =>
      HttpResponse.json({
        ...mockProcess,
        id: params.id as string,
        endDate,
        census,
        questions: [
          { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY' },
          { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY' },
        ],
      }),
    ),
  )
}

async function connect(result: { current: ElectionContextValue }) {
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

describe('useVotableQuestionIds', () => {
  it('is empty before connect, then lists the open, eligible, unvoted questions', async () => {
    useOpenProcess()
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { result } = renderHook(useElectionAndIds, { wrapper })
    expect(result.current.ids).toEqual([])
    await connect(result)
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))
  })

  it('passed as `only`, signs exactly those questions, and drops them once cast', async () => {
    useOpenProcess()
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B, { hasVoted: true })])
    const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.ids).toEqual(['q-0']))

    await act(async () => {
      await result.current.vote([[0], [0]], undefined, { only: result.current.ids })
    })
    expect(signed.map((b) => b.upstreamId)).toEqual([UPSTREAM_A])
    expect(result.current.voteStatus['q-0']).toBe('confirmed')
    expect(result.current.ids).toEqual([])
  })

  it('keeps a question the CSP did not sign in the result, as failed', async () => {
    useOpenProcess()
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')), (upstreamId) => upstreamId === UPSTREAM_A)
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))

    await act(async () => {
      await result.current.vote([[0], [0]]).catch(() => {})
    })
    expect(result.current.voteStatus['q-0']).toBe('failed')
    expect(result.current.ids).toEqual(['q-0'])
  })

  it('a second voter on an auth-only census starts with no vote state of the first', async () => {
    useOpenProcess({ ...mockProcess.census, twoFaFields: [] })
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))
    await act(async () => {
      await result.current.vote([[0], [0]])
    })
    expect(result.current.ids).toEqual([])

    await act(async () => {
      await result.current.auth0({ memberNumber: '6' })
    })
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))
    expect(result.current.voteStatus).toEqual({})
    expect(result.current.voteIds).toEqual({})
  })

  it('empties at the scheduled end with no other render', async () => {
    useOpenProcess(mockProcess.census, new Date(Date.now() + 3000).toISOString())
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))
    await waitFor(() => expect(result.current.ids).toEqual([]), { timeout: 6000 })
  }, 15_000)

  it('after a 503 on relay, the failed stored votes are re-sent as stored, with no new signature', async () => {
    useOpenProcess()
    // Once the CSP has signed, the check says so, which makes the stored txs the voter's own.
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: signed.length > 0 }), q('q-1', UPSTREAM_B, { hasSigned: signed.length > 0 })])
    const { batches, signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    // The CSP consumed each signature, so the stored txs are the voter's own and are re-sent.
    server.use(
      http.post('http://localhost/processes/:processId/sign-info', () =>
        HttpResponse.json({
          consumed: signed.map((b, i) => ({
            questionId: `q-${i}`,
            nullifier: strip0x(voteNullifier(b.address, b.upstreamId)),
            upstreamId: '',
            at: '2026-01-01T00:00:00Z',
          })),
        }),
      ),
    )
    // The first relay is refused with 503; the next call falls through to the relay above.
    const refused: string[][] = []
    let refuse = true
    server.use(
      http.post('http://localhost/votes', async ({ request }) => {
        if (!refuse) return undefined
        refuse = false
        const body = (await request.json()) as { votes: Array<{ txPayload: string }> }
        refused.push(body.votes.map((v) => v.txPayload))
        return HttpResponse.json({ error: 'queue full' }, { status: 503 })
      }),
    )
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))

    await act(async () => {
      await result.current.vote([[0], [0]]).catch(() => {})
    })
    expect(result.current.voteStatus['q-0']).toBe('failed')
    expect(result.current.ids).toEqual([])
    expect(result.current.resendable).toEqual(['q-0', 'q-1'])

    const signedBefore = signed.length
    await act(async () => {
      await result.current.vote([[], []], undefined, { only: result.current.resendable })
    })
    expect(signed).toHaveLength(signedBefore)
    expect(batches).toEqual([refused[0]])
    expect(result.current.voteStatus).toMatchObject({ 'q-0': 'confirmed', 'q-1': 'confirmed' })
    expect(result.current.ids).toEqual([])
    expect(result.current.resendable).toEqual([])
  })

  it('a stored vote stays re-sendable when a later cast fails to sign another question', async () => {
    useOpenProcess()
    const { signed } = mockSignAndRelay((txs) => jobOf(txs.map(() => 'completed')))
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: signed.length > 0 }), q('q-1', UPSTREAM_B)])
    server.use(
      http.post('http://localhost/processes/:processId/sign-info', () =>
        HttpResponse.json({
          consumed: signed.map((b) => ({
            questionId: 'q-0',
            nullifier: strip0x(voteNullifier(b.address, b.upstreamId)),
            upstreamId: '',
            at: '2026-01-01T00:00:00Z',
          })),
        }),
      ),
      http.post('http://localhost/votes', () => HttpResponse.json({ error: 'queue full' }, { status: 503 }), { once: true }),
    )
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))
    await act(async () => {
      await result.current.vote([[0], []], undefined, { only: ['q-0'] }).catch(() => {})
    })
    expect(result.current.resendable).toEqual(['q-0'])

    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', () =>
        HttpResponse.json({ error: 'csp down' }, { status: 500 }),
      ),
    )
    await act(async () => {
      await expect(result.current.vote([[], [0]])).rejects.toThrow()
    })
    expect(result.current.resendable).toEqual(['q-0'])
    expect(result.current.ids).toEqual(['q-1'])
  })

  it('returns the same array while the ids do not change', async () => {
    useOpenProcess()
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { result, rerender } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))
    const before = result.current.ids
    rerender()
    expect(result.current.ids).toBe(before)
  })
})

describe('resendable questions through the provider', () => {
  it('a stored vote paused on connect is listed once its question reopens, though the check now fails', async () => {
    const statuses = useLiveProcess(['PAUSED', 'READY'])
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    storeOwnVote(UPSTREAM_A, 'q-0', 'tx-own')
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.pendingVotes).toEqual({ 'q-0': true }))
    expect(result.current.resendable).toEqual([])

    statuses[0] = 'ONGOING'
    server.use(http.post('http://localhost/processes/:processId/check', () => HttpResponse.json({ error: 'down' }, { status: 500 })))
    await act(async () => {
      await invalidateProcess(result.current.queryClient)
    })
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(result.current.voting).toBe(false)
    expect(result.current.resendable).toEqual(['q-0'])
  })

  it('a stored vote is listed again once an extended end date reopens the process, though the check now fails', async () => {
    useOpenProcess(mockProcess.census, PAST)
    mockCheck(() => [
      q('q-0', UPSTREAM_A, { canVote: false, hasSigned: true, votableNow: false, reason: 'closed' }),
      q('q-1', UPSTREAM_B, { canVote: false, votableNow: false, reason: 'closed' }),
    ])
    storeOwnVote(UPSTREAM_A, 'q-0', 'tx-own')
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.endedByServer).toBe(true))
    expect(result.current.resendable).toEqual([])

    useOpenProcess(mockProcess.census, FUTURE)
    server.use(http.post('http://localhost/processes/:processId/check', () => HttpResponse.json({ error: 'down' }, { status: 500 })))
    await act(async () => {
      await invalidateProcess(result.current.queryClient)
    })
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    expect(result.current.status).toBe('ONGOING')
    expect(result.current.resendable).toEqual(['q-0'])
  })

  it('a relay cancelled by a process change leaves no status in flight, and its failed stored vote is listed', async () => {
    const statuses = useLiveProcess(['ONGOING', 'ONGOING'])
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    const nullifier = storeOwnVote(UPSTREAM_A, 'q-0', 'tx-own')
    // The connect re-send relays the stored tx; the job stays pending until the test lets it fail.
    let finished = false
    mockSignAndRelay(() => (finished ? jobOf(['failed'], [strip0x(nullifier)]) : { status: 'pending' }))
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.voting).toBe(true))
    expect(result.current.resendable).toEqual([])

    statuses[0] = 'PAUSED'
    statuses[1] = 'PAUSED'
    await act(async () => {
      await invalidateProcess(result.current.queryClient)
    })
    await waitFor(() => expect(result.current.status).toBe('PAUSED'))
    finished = true
    await waitFor(() => expect(result.current.voting).toBe(false), { timeout: 4000 })

    statuses[0] = 'ONGOING'
    statuses[1] = 'ONGOING'
    server.use(http.post('http://localhost/processes/:processId/check', () => HttpResponse.json({ error: 'down' }, { status: 500 })))
    await act(async () => {
      await invalidateProcess(result.current.queryClient)
    })
    await waitFor(() => expect(result.current.voterError).not.toBeNull())
    expect(result.current.voteStatus['q-0']).not.toBe('confirming')
    expect(result.current.resendable).toEqual(['q-0'])
  })

  it('a cast that fails while building a later question lists the first stored vote as resendable, not votable', async () => {
    useLiveProcess(['READY', 'READY'])
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    mockSignAndRelay(() => ({ status: 'pending' }))
    // A malformed CSP signature for the second question: building its tx throws after the first is stored.
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', async ({ request }) => {
        const body = (await request.json()) as { ballots: Array<{ upstreamId: string; address: string }> }
        return HttpResponse.json({
          signatures: body.ballots.map((b) => ({
            upstreamId: b.upstreamId,
            signature: b.upstreamId === UPSTREAM_B ? 'zz' : MOCK_CSP_SIGNATURE,
            weight: MOCK_WEIGHT_HEX,
          })),
        })
      }),
    )
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.ids).toEqual(['q-0', 'q-1']))

    await act(async () => {
      await result.current.vote([[0], [0]]).catch(() => {})
    })
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(result.current.resendable).toEqual(['q-0'])
    expect(result.current.ids).toEqual(['q-1'])
  })

  it('lists a secret question waiting for its keys until they are published', async () => {
    const keys: Array<{ index: number; key: string }> = []
    server.use(
      http.get('http://localhost/processes/:id', ({ params }) =>
        HttpResponse.json({
          ...mockProcess,
          id: params.id as string,
          endDate: FUTURE,
          questions: [
            { ...mockProcess.questions[0], id: 'q-0', upstreamId: UPSTREAM_A, status: 'READY' },
            { ...mockProcess.questions[0], id: 'q-1', upstreamId: UPSTREAM_B, status: 'READY', secretUntilTheEnd: true, encryptionKeys: keys },
          ],
        }),
      ),
    )
    mockCheck(() => [q('q-0', UPSTREAM_A), q('q-1', UPSTREAM_B)])
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.awaiting).toEqual(['q-1']))
    expect(result.current.ids).toEqual(['q-0'])

    keys.push({ index: 0, key: 'aa' })
    await act(async () => {
      await invalidateProcess(result.current.queryClient)
    })
    await waitFor(() => expect(result.current.awaiting).toEqual([]))
    expect(result.current.ids).toEqual(['q-0', 'q-1'])
  })
  it('an unverified check keeps a stored vote pending and arms a retry, which clears the error once verified', async () => {
    const statuses = useLiveProcess(['PAUSED', 'READY'])
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: true }), q('q-1', UPSTREAM_B)])
    storeOwnVote(UPSTREAM_A, 'q-0', 'tx-own')
    let signInfoDown = false
    server.use(
      http.post('http://localhost/processes/:processId/sign-info', () =>
        signInfoDown ? HttpResponse.json({ error: 'down' }, { status: 500 }) : undefined,
      ),
    )
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)
    await waitFor(() => expect(result.current.pendingVotes).toEqual({ 'q-0': true }))

    signInfoDown = true
    statuses[0] = 'ONGOING'
    await act(async () => {
      await invalidateProcess(result.current.queryClient)
    })
    await waitFor(() => expect(result.current.voterError?.message).toBe('Could not verify your voting status; try again'))
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(result.current.resendable).toEqual(['q-0'])

    signInfoDown = false
    act(() => result.current.refreshVoter())
    await waitFor(() => expect(result.current.voterError).toBeNull())
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(result.current.resendable).toEqual(['q-0'])
  })

  it("a voter check that spans a cast does not overwrite the cast's stored vote", async () => {
    useLiveProcess(['ONGOING', 'ONGOING'])
    // The connect check is held until released, and answers from before the cast.
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve))
    let checks = 0
    server.use(
      http.post('http://localhost/processes/:processId/check', async () => {
        const first = ++checks === 1
        if (first) await firstHeld
        return HttpResponse.json({
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A, { hasSigned: !first && signed.length > 0 }), q('q-1', UPSTREAM_B)],
        })
      }),
      http.post('http://localhost/processes/:processId/sign-info', () =>
        HttpResponse.json({
          consumed: signed.map((b) => ({
            questionId: b.upstreamId === UPSTREAM_A ? 'q-0' : 'q-1',
            nullifier: strip0x(voteNullifier(b.address, b.upstreamId)),
            upstreamId: '',
            at: '2026-01-01T00:00:00Z',
          })),
        }),
      ),
    )
    const { signed } = mockSignAndRelay(() => ({ status: 'pending' }))
    // The relay is refused every time, so the stored vote stays pending.
    server.use(http.post('http://localhost/votes', () => HttpResponse.json({ error: 'queue full' }, { status: 503 })))
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await act(async () => {
      await result.current.auth1(['123456'])
    })
    await waitFor(() => expect(checks).toBe(1))

    await act(async () => {
      await result.current.vote([[0], [0]], undefined, { only: ['q-0'] }).catch(() => {})
    })
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(result.current.resendable).toEqual(['q-0'])

    releaseFirst()
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    await waitFor(() => expect(result.current.voting).toBe(false))
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })
    expect(result.current.resendable).toEqual(['q-0'])
    expect(result.current.ids).toEqual(['q-1'])
  })
  it("a cast that fails after another voter identified writes nothing into that voter's state", async () => {
    const statuses = useLiveProcess(['PAUSED', 'READY'], { ...mockProcess.census, twoFaFields: [] })
    let voterB = false
    mockCheck(() => [q('q-0', UPSTREAM_A, { hasSigned: !voterB }), q('q-1', UPSTREAM_B)])
    storeOwnVote(UPSTREAM_A, 'q-0', 'tx-own')
    server.use(http.post('http://localhost/votes', () => HttpResponse.json({ error: 'queue full' }, { status: 503 })))
    // A's signing is held until the test releases it, then the CSP refuses it.
    let releaseSign!: () => void
    const signHeld = new Promise<void>((resolve) => (releaseSign = resolve))
    let signRequests = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', async () => {
        signRequests++
        await signHeld
        return HttpResponse.json({ error: 'csp down' }, { status: 500 })
      }),
    )
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await waitFor(() => expect(result.current.election).not.toBeNull())
    await act(async () => {
      await result.current.auth0({ memberNumber: '5' })
    })
    await waitFor(() => expect(result.current.isInCensus).toBe(true))
    await waitFor(() => expect(result.current.pendingVotes).toEqual({ 'q-0': true }))

    statuses[0] = 'ONGOING'
    await act(async () => {
      await invalidateProcess(result.current.queryClient)
    })
    await waitFor(() => expect(result.current.voteStatus['q-0']).toBe('failed'))
    await waitFor(() => expect(result.current.voting).toBe(false))

    let cast!: Promise<unknown>
    act(() => {
      cast = result.current.vote([[0], [0]]).catch((e) => e)
    })
    await waitFor(() => expect(signRequests).toBe(1))

    voterB = true
    await act(async () => {
      await result.current.auth0({ memberNumber: '6' })
    })
    await waitFor(() => expect(result.current.voterLoaded).toBe(true))
    expect(result.current.ids).toEqual(['q-0', 'q-1'])

    releaseSign()
    await act(async () => {
      await cast
    })
    expect(result.current.pendingVotes).toEqual({})
    expect(result.current.ids).toEqual(['q-0', 'q-1'])
    expect(result.current.resendable).toEqual([])
  })
  it('a check that started during a cast, and answers after it failed, does not wipe the stored vote', async () => {
    const statuses = useLiveProcess(['READY', 'READY'])
    // The check that starts after q-1 changes is held; it answers from before the cast.
    let holdCheck = false
    let releaseCheck!: () => void
    const checkHeld = new Promise<void>((resolve) => (releaseCheck = resolve))
    let checkRequests = 0
    server.use(
      http.post('http://localhost/processes/:processId/check', async () => {
        const held = holdCheck
        if (held) {
          checkRequests++
          // Only the check that started during the cast is held; the re-run after it answers fresh.
          holdCheck = false
          await checkHeld
        }
        return HttpResponse.json({
          belongsToProcess: true,
          weight: MOCK_WEIGHT_HEX,
          questions: [q('q-0', UPSTREAM_A, { hasSigned: !held && signed.length > 0 }), q('q-1', UPSTREAM_B)],
        })
      }),
      http.post('http://localhost/processes/:processId/sign-info', () =>
        HttpResponse.json({
          consumed: signed.map((b) => ({
            questionId: 'q-0',
            nullifier: strip0x(voteNullifier(b.address, b.upstreamId)),
            upstreamId: '',
            at: '2026-01-01T00:00:00Z',
          })),
        }),
      ),
    )
    const { signed } = mockSignAndRelay(() => ({ status: 'pending' }))
    // The cast's signing is held, then goes through; its relay is refused.
    let releaseSign!: () => void
    const signHeld = new Promise<void>((resolve) => (releaseSign = resolve))
    let signRequests = 0
    server.use(
      http.post('http://localhost/processes/:processId/sign-batch', async () => {
        signRequests++
        await signHeld
        return undefined
      }),
      http.post('http://localhost/votes', () => HttpResponse.json({ error: 'queue full' }, { status: 503 })),
    )
    const { result } = renderHook(useElectionAndIds, { wrapper })
    await connect(result)

    let cast!: Promise<unknown>
    act(() => {
      cast = result.current.vote([[0], [0]], undefined, { only: ['q-0'] }).catch((e) => e)
    })
    await waitFor(() => expect(signRequests).toBe(1))

    holdCheck = true
    statuses[1] = 'PAUSED'
    await act(async () => {
      await invalidateProcess(result.current.queryClient)
    })
    await waitFor(() => expect(checkRequests).toBe(1))

    releaseSign()
    await act(async () => {
      await cast
    })
    expect(result.current.pendingVotes).toEqual({ 'q-0': true })

    releaseCheck()
    await waitFor(() => expect(result.current.voting).toBe(false))
    await waitFor(() => expect(result.current.pendingVotes).toEqual({ 'q-0': true }))
    expect(result.current.resendable).toEqual(['q-0'])
    expect(result.current.ids).toEqual([])
  })
})
