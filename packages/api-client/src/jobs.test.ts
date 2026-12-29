import type { QuestionJobResult } from '@vocdoni/api-types'
import { http, HttpResponse } from 'msw'
import { server } from '../../../mocks/server'
import { VocdoniApiClient } from './client'
import { JobFailedError } from './jobs'

const BASE_URL = 'http://localhost'
const ORG = '0xorg'

describe('jobs.list', () => {
  let client: VocdoniApiClient

  beforeEach(() => {
    client = new VocdoniApiClient({ apiUrl: BASE_URL })
  })

  it('GETs /jobs with orgAddress, type, page and limit as query params', async () => {
    let search: URLSearchParams | undefined
    server.use(
      http.get(`${BASE_URL}/jobs`, ({ request }) => {
        search = new URL(request.url).searchParams
        return HttpResponse.json({
          jobs: [{ jobId: 'j1', type: 'org_members', status: 'completed' }],
        })
      }),
    )

    const res = await client.jobs.list({ orgAddress: ORG, type: 'org_members', page: 2, limit: 5 })
    expect(res.jobs).toHaveLength(1)
    expect(res.jobs[0].jobId).toBe('j1')
    expect(search?.get('orgAddress')).toBe(ORG)
    expect(search?.get('type')).toBe('org_members')
    expect(search?.get('page')).toBe('2')
    expect(search?.get('limit')).toBe('5')
  })
})

describe('jobs.waitFor', () => {
  let client: VocdoniApiClient

  beforeEach(() => {
    client = new VocdoniApiClient({ apiUrl: BASE_URL })
  })

  it('resolves as before when expectType is not set, even if types differ', async () => {
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) =>
        HttpResponse.json({
          jobId: params.jobId as string,
          status: 'completed',
          type: 'set_process_status',
          result: {},
        }),
      ),
    )

    const job = await client.jobs.waitFor('job-1')
    expect(job.status).toBe('completed')
    expect(job.type).toBe('set_process_status')
  })

  it('rejects when a completed job has a type that does not match expectType', async () => {
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) =>
        HttpResponse.json({
          jobId: params.jobId as string,
          status: 'completed',
          type: 'set_process_status',
          result: {},
        }),
      ),
    )

    await expect(client.jobs.waitFor('job-1', { expectType: 'relay_vote' })).rejects.toThrow(
      'Job job-1 completed with unexpected type "set_process_status" (expected "relay_vote")',
    )
  })

  it('resolves when the completed job type matches expectType', async () => {
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) =>
        HttpResponse.json({
          jobId: params.jobId as string,
          status: 'completed',
          type: 'relay_vote',
          result: { voteID: 'nullifier-job-1' },
        }),
      ),
    )

    const job = await client.jobs.waitFor('job-1', { expectType: 'relay_vote' })
    expect(job.status).toBe('completed')
    expect(job.type).toBe('relay_vote')
  })

  it('throws JobFailedError with the joined errors when the job fails', async () => {
    server.use(
      http.get(`${BASE_URL}/jobs/failed-1`, () =>
        HttpResponse.json({
          jobId: 'failed-1',
          type: 'org_members',
          status: 'failed',
          errors: ['row 3: invalid email', 'row 7: duplicate memberNumber'],
        }),
      ),
    )

    await expect(client.jobs.waitFor('failed-1', { intervalMs: 1 })).rejects.toMatchObject({
      name: 'JobFailedError',
      message: 'row 3: invalid email; row 7: duplicate memberNumber',
    })
  })

  it('falls back to a generic message when the job has no errors', async () => {
    server.use(
      http.get(`${BASE_URL}/jobs/failed-2`, () =>
        HttpResponse.json({ jobId: 'failed-2', type: 'relay_vote', status: 'failed' }),
      ),
    )

    let caught: unknown
    try {
      await client.jobs.waitFor('failed-2', { intervalMs: 1 })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(JobFailedError)
    expect((caught as Error).message).toBe('Job failed-2 failed')
  })

  it('calls onPoll with every polled state, including the terminal one', async () => {
    let polls = 0
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) => {
        polls++
        // First poll pending (with a settling per-vote entry), then completed.
        return HttpResponse.json({
          jobId: params.jobId as string,
          status: polls === 1 ? 'pending' : 'completed',
          type: 'relay_votes',
          result: {
            votes: [
              { processId: 'aa', nullifier: 'n-0', status: polls === 1 ? 'pending' : 'completed' },
            ],
          },
        })
      }),
    )

    const seen: string[] = []
    const job = await client.jobs.waitFor('batch-1', {
      intervalMs: 5,
      onPoll: (j) => seen.push(`${j.status}:${j.result?.votes?.[0]?.status}`),
    })

    expect(job.status).toBe('completed')
    expect(seen).toEqual(['pending:pending', 'completed:completed'])
  })

  it('returns per-question census outcomes typed on result.questions', async () => {
    server.use(
      http.get(`${BASE_URL}/jobs/census-1`, () =>
        HttpResponse.json({
          jobId: 'census-1',
          status: 'completed',
          type: 'set_process_census',
          result: {
            questions: [
              { questionId: 'q-0', status: 'completed' },
              { questionId: 'q-1', noOp: true },
            ],
          },
        }),
      ),
    )

    const job = await client.jobs.waitFor('census-1', { intervalMs: 1 })
    const questions: QuestionJobResult[] = job.result?.questions ?? []
    expect(questions).toHaveLength(2)
    expect(questions[0]).toMatchObject({ questionId: 'q-0', status: 'completed' })
    expect(questions[1].noOp).toBe(true)
  })
})

describe('jobs.waitFor abort', () => {
  let client: VocdoniApiClient

  beforeEach(() => {
    client = new VocdoniApiClient({ apiUrl: BASE_URL })
  })

  it('rejects with AbortError when the signal is already aborted, without polling', async () => {
    let polls = 0
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) => {
        polls++
        return HttpResponse.json({ jobId: params.jobId as string, status: 'pending', type: 'relay_vote' })
      }),
    )
    const controller = new AbortController()
    controller.abort()

    await expect(
      client.jobs.waitFor('job-1', { signal: controller.signal, timeoutMs: Infinity, intervalMs: 1 }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(polls).toBe(0)
  })

  it('rejects with AbortError when aborted while a GET is in flight, and stops polling', async () => {
    let polls = 0
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, async ({ params }) => {
        polls++
        markStarted()
        await gate
        return HttpResponse.json({ jobId: params.jobId as string, status: 'pending', type: 'relay_vote' })
      }),
    )
    const controller = new AbortController()

    const pending = client.jobs.waitFor('job-1', {
      signal: controller.signal,
      timeoutMs: Infinity,
      intervalMs: 1,
    })
    await started
    controller.abort()
    release()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(polls).toBe(1)
  })
})

describe('jobs.waitFor backoff and transient failures', () => {
  let client: VocdoniApiClient

  beforeEach(() => {
    client = new VocdoniApiClient({ apiUrl: BASE_URL })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('grows the poll interval up to maxIntervalMs while the job is pending', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0) // no jitter
    const at: number[] = []
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) => {
        at.push(Date.now())
        return HttpResponse.json({
          jobId: params.jobId as string,
          type: 'relay_vote',
          status: at.length < 5 ? 'pending' : 'completed',
        })
      }),
    )

    await client.jobs.waitFor('job-1', { intervalMs: 40, maxIntervalMs: 80 })

    const gaps = at.slice(1).map((t, i) => t - at[i])
    // 40, 60, 80 (capped), 80; timers may fire a little late, never early
    expect(gaps).toHaveLength(4)
    ;[40, 60, 80, 80].forEach((want, i) => expect(gaps[i]).toBeGreaterThanOrEqual(want - 2))
    expect(gaps[3]).toBeLessThan(120)
  })

  it('keeps polling through 429, 503 and network failures', async () => {
    let polls = 0
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) => {
        polls++
        if (polls === 1) return HttpResponse.json({ error: 'busy' }, { status: 429 })
        if (polls === 2) return HttpResponse.json({ error: 'unavailable' }, { status: 503 })
        if (polls === 3) return HttpResponse.error()
        return HttpResponse.json({ jobId: params.jobId as string, type: 'relay_vote', status: 'completed' })
      }),
    )

    const job = await client.jobs.waitFor('job-1', { intervalMs: 1 })
    expect(job.status).toBe('completed')
    expect(polls).toBe(4)
  })

  it('fails at once on a poll error that is not transient', async () => {
    let polls = 0
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, () => {
        polls++
        return HttpResponse.json({ error: 'job not found', code: 40400 }, { status: 404 })
      }),
    )

    await expect(client.jobs.waitFor('job-1', { intervalMs: 1 })).rejects.toMatchObject({
      name: 'VocdoniApiError',
      status: 404,
    })
    expect(polls).toBe(1)
  })

  it('rethrows the last transient failure once the deadline passes', async () => {
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, () => HttpResponse.json({ error: 'unavailable' }, { status: 503 })),
    )

    await expect(client.jobs.waitFor('job-1', { intervalMs: 5, timeoutMs: 50 })).rejects.toMatchObject({
      name: 'VocdoniApiError',
      status: 503,
    })
  })

  it('gives up on a failing streak after maxFailingMs even without a deadline', async () => {
    let polls = 0
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) => {
        polls++
        if (polls === 1) return HttpResponse.json({ jobId: params.jobId as string, type: 'publish', status: 'pending' })
        return HttpResponse.json({ error: 'unavailable' }, { status: 503 })
      }),
    )

    const started = Date.now()
    await expect(
      client.jobs.waitFor('job-1', { intervalMs: 5, timeoutMs: Infinity, maxFailingMs: 60 }),
    ).rejects.toMatchObject({ name: 'VocdoniApiError', status: 503 })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(polls).toBeGreaterThan(2)
  })

  it('fails at once on a TypeError that is not a network failure', async () => {
    const broken = new VocdoniApiClient({ apiUrl: 'not a url' })

    await expect(broken.jobs.waitFor('job-1', { intervalMs: 1, timeoutMs: Infinity })).rejects.toBeInstanceOf(
      TypeError,
    )
  })

  it('waits at least the Retry-After of a rejected poll', async () => {
    const at: number[] = []
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) => {
        at.push(Date.now())
        if (at.length === 1) {
          return HttpResponse.json({ error: 'busy' }, { status: 429, headers: { 'Retry-After': '0.1' } })
        }
        return HttpResponse.json({ jobId: params.jobId as string, type: 'relay_vote', status: 'completed' })
      }),
    )

    await client.jobs.waitFor('job-1', { intervalMs: 1 })
    expect(at).toHaveLength(2)
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(98)
  })
})

describe('jobs.waitFor maintenance window', () => {
  let client: VocdoniApiClient

  beforeEach(() => {
    client = new VocdoniApiClient({ apiUrl: BASE_URL })
  })

  const header = (from: number, until: number) => ({
    'X-Maintenance-Window': `${new Date(from).toISOString()}/${new Date(until).toISOString()}`,
  })

  it('keeps waiting for a job held through a window longer than timeoutMs, past its end', async () => {
    const start = Date.now()
    const until = start + 150
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) =>
        HttpResponse.json(
          {
            jobId: params.jobId as string,
            type: 'relay_votes',
            // the backend runs held jobs once the window ends, so this settles after it
            status: Date.now() < until + 40 ? 'pending' : 'completed',
          },
          { headers: Date.now() < until ? header(start, until) : {} },
        ),
      ),
    )

    const job = await client.jobs.waitFor('job-1', { intervalMs: 10, maxIntervalMs: 10, timeoutMs: 50 })
    expect(job.status).toBe('completed')
    expect(Date.now()).toBeGreaterThanOrEqual(until + 40)
  })

  it('keeps retrying transient poll failures that announce the window past the original deadline', async () => {
    const start = Date.now()
    const until = start + 150
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) =>
        Date.now() < until
          ? HttpResponse.json({ error: 'unavailable' }, { status: 503, headers: header(start, until) })
          : HttpResponse.json({ jobId: params.jobId as string, type: 'relay_votes', status: 'completed' }),
      ),
    )

    const job = await client.jobs.waitFor('job-1', { intervalMs: 10, maxIntervalMs: 10, timeoutMs: 50 })
    expect(job.status).toBe('completed')
  })

  it('measures the window against the server clock from the Date header', async () => {
    // the server clock runs an hour ahead; the window started 2 s ago and ends 150 ms from now
    const skew = 3_600_000
    const start = Date.now()
    const until = start + 150
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) =>
        HttpResponse.json(
          {
            jobId: params.jobId as string,
            type: 'relay_votes',
            status: Date.now() < until + 40 ? 'pending' : 'completed',
          },
          {
            headers: {
              Date: new Date(Date.now() + skew).toUTCString(),
              ...(Date.now() < until ? header(start + skew - 2_000, until + skew) : {}),
            },
          },
        ),
      ),
    )

    const job = await client.jobs.waitFor('job-1', { intervalMs: 10, maxIntervalMs: 10, timeoutMs: 50 })
    expect(job.status).toBe('completed')
  })

  it('does not extend the deadline for a window that starts after it', async () => {
    const start = Date.now()
    server.use(
      http.get(`${BASE_URL}/jobs/:jobId`, ({ params }) =>
        HttpResponse.json(
          { jobId: params.jobId as string, type: 'relay_votes', status: 'pending' },
          { headers: header(start + 1_000, start + 2_000) },
        ),
      ),
    )

    await expect(
      client.jobs.waitFor('job-1', { intervalMs: 10, maxIntervalMs: 10, timeoutMs: 50 }),
    ).rejects.toThrow('Timed out waiting for job job-1')
    expect(Date.now() - start).toBeLessThan(500)
  })
})

