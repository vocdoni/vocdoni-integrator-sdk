import { http, HttpResponse } from 'msw'
import { server } from '../../../mocks/server'
import {
  mockAuthToken,
  mockOrganization,
  mockProcess,
} from '../../../mocks/handlers'
import { version } from '../package.json'
import { ElectionsClient, ProcessesCspClient } from './elections'
import { VocdoniApiClient } from './client'
import { VocdoniApiError } from './errors'

const BASE_URL = 'http://localhost'

describe('VocdoniApiClient', () => {
  let client: VocdoniApiClient

  beforeEach(() => {
    client = new VocdoniApiClient({ apiUrl: BASE_URL })
  })

  it('reads configuration properties defined on a class prototype', async () => {
    class ClientConfig {
      get apiUrl() { return BASE_URL }
      get authToken() { return 'prototype-token' }
      get lang() { return 'ca' }
    }

    const requests: Array<{ auth: string | null; lang: string | null }> = []
    server.use(
      http.get(`${BASE_URL}/processes/:id`, ({ request }) => {
        requests.push({
          auth: request.headers.get('Authorization'),
          lang: new URL(request.url).searchParams.get('lang'),
        })
        return HttpResponse.json(mockProcess)
      }),
    )

    const configuredClient = new VocdoniApiClient(new ClientConfig())
    await configuredClient.elections.get('abc123')

    expect(requests).toEqual([{ auth: 'Bearer prototype-token', lang: 'ca' }])
  })

  // jsdom has a document, so these run as a browser does.
  describe('X-Vocdoni-Client', () => {
    let sent: Array<string | null>

    beforeEach(() => {
      sent = []
      server.use(
        http.get(`${BASE_URL}/info`, ({ request }) => {
          sent.push(request.headers.get('X-Vocdoni-Client'))
          return HttpResponse.json({ chainId: 'c', version: '1', goVersion: 'go1' })
        }),
        http.post(`${BASE_URL}/votes/verify`, ({ request }) => {
          sent.push(request.headers.get('X-Vocdoni-Client'))
          return HttpResponse.json({ votes: [] })
        }),
      )
    })

    it('is left out of an unauthenticated GET, which would otherwise need a preflight', async () => {
      await client.info()
      expect(sent).toEqual([null])
    })

    it('goes with an Authorization header or a JSON body, which need the preflight anyway', async () => {
      await client.elections.verifyVotes(['aa'])
      client.setAuthToken('token')
      await client.info()
      expect(sent).toEqual([`api-client/${version}`, `api-client/${version}`])
    })

    it('is never sent with clientHeader: false', async () => {
      const silent = new VocdoniApiClient({ apiUrl: BASE_URL, authToken: 'token', clientHeader: false })
      await silent.info()
      await silent.elections.verifyVotes(['aa'])
      expect(sent).toEqual([null, null])
    })
  })

  describe('elections.get', () => {
    it('returns process data for the given id', async () => {
      const process = await client.elections.get('abc123')
      expect(process.id).toBe('abc123')
      expect(process.title).toEqual(mockProcess.title)
      expect(process.published).toBe(true)
      expect(process.questions).toHaveLength(mockProcess.questions.length)
    })

    it('returns orgAddress 0x-prefixed though the wire sends it unprefixed', async () => {
      expect(mockProcess.orgAddress).not.toMatch(/^0x/)
      const process = await client.elections.get('abc123')
      expect(process.orgAddress).toBe(`0x${mockProcess.orgAddress}`)
    })

    it('normalizes the wire READY question status to ONGOING', async () => {
      server.use(
        http.get(`${BASE_URL}/processes/:id`, ({ params }) =>
          HttpResponse.json({
            ...mockProcess,
            id: params.id as string,
            questions: [{ ...mockProcess.questions[0], status: 'READY' }],
          }),
        ),
      )
      const process = await client.elections.get('abc123')
      expect(process.questions[0].status).toBe('ONGOING')
    })
  })

  describe('elections.list', () => {
    it('returns each item orgAddress 0x-prefixed though the wire sends it unprefixed', async () => {
      server.use(
        http.get(`${BASE_URL}/processes`, () =>
          HttpResponse.json({ processes: [mockProcess], pagination: { total: 1 } }),
        ),
      )

      const res = await client.elections.list({ orgAddress: '0xabc' })
      expect(res.processes[0].orgAddress).toBe(`0x${mockProcess.orgAddress}`)
    })

    it('serializes the published drafts filter — false must survive as published=false', async () => {
      const queries: Array<URLSearchParams> = []
      server.use(
        http.get(`${BASE_URL}/processes`, ({ request }) => {
          queries.push(new URL(request.url).searchParams)
          return HttpResponse.json({ processes: [], pagination: { total: 0 } })
        }),
      )

      // `false` is the manager-only drafts view: it must reach the wire, not
      // be dropped as falsy by the param serialization.
      await client.elections.list({ orgAddress: '0xabc', published: false })
      expect(queries[0].get('published')).toBe('false')

      await client.elections.list({ orgAddress: '0xabc', published: true })
      expect(queries[1].get('published')).toBe('true')

      // Omitted → absent, so the backend applies the caller's default view.
      await client.elections.list({ orgAddress: '0xabc' })
      expect(queries[2].has('published')).toBe(false)
    })
  })

  describe('elections.getResults', () => {
    it('types the blank votes and census counters, absent when the backend omits them', async () => {
      server.use(
        http.get(`${BASE_URL}/processes/:id/results`, ({ params }) =>
          HttpResponse.json({
            id: params.id as string,
            voteCount: 3,
            totalCensus: 12,
            identifiedUsers: 4,
            questions: [
              {
                questionId: 'q1',
                voteCount: 3,
                maxVoters: 10,
                finalResults: true,
                blankVotes: '1',
                totalCensus: 10,
                identifiedUsers: 4,
              },
              { questionId: 'q2', voteCount: 3, maxVoters: 10, finalResults: true },
            ],
          }),
        ),
      )

      const { voteCount, totalCensus, identifiedUsers, questions } = await client.elections.getResults('abc123')
      expect([voteCount, totalCensus, identifiedUsers]).toEqual([3, 12, 4])
      expect(questions[0].blankVotes).toBe('1')
      expect(questions[0].totalCensus).toBe(10)
      expect(questions[0].identifiedUsers).toBe(4)
      expect(questions[1].blankVotes).toBeUndefined()
      expect(questions[1].totalCensus).toBeUndefined()
      expect(questions[1].identifiedUsers).toBeUndefined()
    })

    it('types the open-value voter memos, so reading them needs no cast', async () => {
      server.use(
        http.get(`${BASE_URL}/processes/:id/results`, ({ params }) =>
          HttpResponse.json({
            id: params.id as string,
            questions: [
              { questionId: 'q1', voteCount: 2, maxVoters: 10, finalResults: false, memos: ['first', 'second'] },
              { questionId: 'q2', voteCount: 2, maxVoters: 10, finalResults: false },
            ],
          }),
        ),
      )

      const { questions } = await client.elections.getResults('abc123')
      expect(questions[0].memos).toEqual(['first', 'second'])
      // omitempty: no memos means the field is absent, not an empty array.
      expect(questions[1].memos).toBeUndefined()
    })
  })

  describe('elections.voteBatch', () => {
    it('relays the batch to POST /votes and returns the covering job id', async () => {
      let received: Array<{ txPayload: string }> | undefined
      server.use(
        http.post(`${BASE_URL}/votes`, async ({ request }) => {
          const body = (await request.json()) as { votes: Array<{ txPayload: string }> }
          received = body.votes
          return HttpResponse.json({ jobId: 'batch-1' }, { status: 202 })
        }),
      )

      const res = await client.elections.voteBatch({
        votes: [{ txPayload: 'aa' }, { txPayload: 'bb' }],
      })
      expect(res.jobId).toBe('batch-1')
      expect(received).toEqual([{ txPayload: 'aa' }, { txPayload: 'bb' }])
    })
  })

  describe('elections.verifyVotes', () => {
    it('POSTs the nullifiers to /votes/verify and returns the per-nullifier outcomes', async () => {
      let received: unknown
      server.use(
        http.post(`${BASE_URL}/votes/verify`, async ({ request }) => {
          received = await request.json()
          return HttpResponse.json({
            votes: [
              { nullifier: 'aa', verified: true, processId: 'bb', blockHeight: 7, txHash: 'cc' },
              { nullifier: 'dd', verified: false },
            ],
          })
        }),
      )

      const res = await client.elections.verifyVotes(['0xaa', 'dd'])
      expect(received).toEqual({ nullifiers: ['0xaa', 'dd'] })
      expect(res.votes).toEqual([
        { nullifier: 'aa', verified: true, processId: 'bb', blockHeight: 7, txHash: 'cc' },
        { nullifier: 'dd', verified: false },
      ])
    })

    it('throws a VocdoniApiError when the chain cannot be reached', async () => {
      server.use(
        http.post(`${BASE_URL}/votes/verify`, () =>
          HttpResponse.json({ error: 'blockchain request failed', code: 50001 }, { status: 500 }),
        ),
      )
      await expect(client.elections.verifyVotes(['aa'])).rejects.toBeInstanceOf(VocdoniApiError)
    })
  })

  describe('elections.vote', () => {
    it('relays the tx to POST /vote and returns an async job id', async () => {
      const payload = { txPayload: 'encoded-tx-payload' }
      const result = await client.elections.vote(payload)
      expect(result.jobId).toMatch(/^job-/)
    })
  })

  describe('organizations.get', () => {
    it('returns organization data for the given address', async () => {
      const org = await client.organizations.get('0xdeadbeef')
      expect(org.address).toBe('0xdeadbeef')
      expect(org.name).toEqual(mockOrganization.name)
    })
  })

  describe('auth header injection', () => {
    it('injects a static token into the Authorization header', async () => {
      let capturedAuth: string | null = null

      server.use(
        http.get(`${BASE_URL}/processes/:id`, ({ request }) => {
          capturedAuth = request.headers.get('Authorization')
          return HttpResponse.json({ ...mockProcess, id: 'abc123' })
        }),
      )

      const authedClient = new VocdoniApiClient({
        apiUrl: BASE_URL,
        authToken: 'my-static-token',
      })
      await authedClient.elections.get('abc123')

      expect(capturedAuth).toBe('Bearer my-static-token')
    })

    it('injects a token from a sync getter function', async () => {
      let capturedAuth: string | null = null

      server.use(
        http.get(`${BASE_URL}/processes/:id`, ({ request }) => {
          capturedAuth = request.headers.get('Authorization')
          return HttpResponse.json({ ...mockProcess, id: 'abc123' })
        }),
      )

      const authedClient = new VocdoniApiClient({
        apiUrl: BASE_URL,
        authToken: () => 'sync-getter-token',
      })
      await authedClient.elections.get('abc123')

      expect(capturedAuth).toBe('Bearer sync-getter-token')
    })

    it('injects a token from an async getter function', async () => {
      let capturedAuth: string | null = null

      server.use(
        http.get(`${BASE_URL}/processes/:id`, ({ request }) => {
          capturedAuth = request.headers.get('Authorization')
          return HttpResponse.json({ ...mockProcess, id: 'abc123' })
        }),
      )

      const authedClient = new VocdoniApiClient({
        apiUrl: BASE_URL,
        authToken: async () => 'async-getter-token',
      })
      await authedClient.elections.get('abc123')

      expect(capturedAuth).toBe('Bearer async-getter-token')
    })

    it('sends no Authorization header when no token is configured', async () => {
      let capturedAuth: string | null = null

      server.use(
        http.get(`${BASE_URL}/processes/:id`, ({ request }) => {
          capturedAuth = request.headers.get('Authorization')
          return HttpResponse.json({ ...mockProcess, id: 'abc123' })
        }),
      )

      await client.elections.get('abc123')

      expect(capturedAuth).toBeNull()
    })
  })

  describe('setAuthToken', () => {
    const captureAuthHeaders = () => {
      const headers: Array<string | null> = []
      server.use(
        http.get(`${BASE_URL}/processes/:id`, ({ request }) => {
          headers.push(request.headers.get('Authorization'))
          return HttpResponse.json(mockProcess)
        }),
      )
      return headers
    }

    it('updates subsequent requests without mutating the caller config', async () => {
      const headers = captureAuthHeaders()
      const config = Object.freeze({ apiUrl: BASE_URL, authToken: 'old-token' })
      const authedClient = new VocdoniApiClient(config)
      await authedClient.elections.get('abc123')

      authedClient.setAuthToken('new-token')
      await authedClient.elections.get('abc123')

      expect(headers).toEqual(['Bearer old-token', 'Bearer new-token'])
      expect(config.authToken).toBe('old-token')
    })

    it.each(['sync', 'async'] as const)('resolves a replacement %s getter on every request', async (kind) => {
      const headers = captureAuthHeaders()
      let token = 'first-token'
      client.setAuthToken(kind === 'sync' ? () => token : async () => token)
      await client.elections.get('abc123')
      token = 'second-token'
      await client.elections.get('abc123')

      expect(headers).toEqual(['Bearer first-token', 'Bearer second-token'])
    })

    it.each(['omitted', 'undefined'] as const)('clears the header with an %s argument', async (kind) => {
      const headers = captureAuthHeaders()
      client.setAuthToken('token')
      await client.elections.get('abc123')
      if (kind === 'omitted') client.setAuthToken()
      else client.setAuthToken(undefined)
      await client.elections.get('abc123')

      expect(headers).toEqual(['Bearer token', null])
    })

    it('rejects the request when the replacement token getter throws', async () => {
      const headers = captureAuthHeaders()
      client.setAuthToken(() => { throw new Error('token unavailable') })

      await expect(client.elections.get('abc123')).rejects.toThrow('token unavailable')
      expect(headers).toEqual([])
    })
  })

  describe('lang query param', () => {
    // Auth step 0 triggers the OTP email/SMS.
    const captureAuth0Query = () => {
      const queries: Array<URLSearchParams> = []
      server.use(
        http.post(`${BASE_URL}/processes/:processId/auth/0`, ({ request }) => {
          queries.push(new URL(request.url).searchParams)
          return HttpResponse.json({ authToken: 'csp-token' })
        }),
      )
      return queries
    }

    it('sends a statically configured lang on the OTP-triggering auth step 0', async () => {
      const queries = captureAuth0Query()

      const langClient = new VocdoniApiClient({ apiUrl: BASE_URL, lang: 'ca' })
      await langClient.elections.authStep0('abc123', { email: 'voter@example.com' })

      expect(queries[0].get('lang')).toBe('ca')
    })

    it('sends no lang param at all when none is configured', async () => {
      const queries = captureAuth0Query()

      await client.elections.authStep0('abc123', { email: 'voter@example.com' })

      expect(queries[0].has('lang')).toBe(false)
      expect(queries[0].toString()).toBe('')
    })

    it('applies a lang set after construction to the next request', async () => {
      const queries = captureAuth0Query()

      const langClient = new VocdoniApiClient({ apiUrl: BASE_URL, lang: 'ca' })
      await langClient.elections.authStep0('abc123', { email: 'voter@example.com' })

      langClient.setLang('es')
      await langClient.elections.authStep0('abc123', { email: 'voter@example.com' })

      expect(queries[0].get('lang')).toBe('ca')
      expect(queries[1].get('lang')).toBe('es')
    })

    it('stops sending the param when lang is cleared with setLang(undefined)', async () => {
      const queries = captureAuth0Query()

      const langClient = new VocdoniApiClient({ apiUrl: BASE_URL, lang: 'ca' })
      langClient.setLang(undefined)
      await langClient.elections.authStep0('abc123', { email: 'voter@example.com' })

      expect(queries[0].has('lang')).toBe(false)
    })

    it('does not mutate the caller\'s config object when lang changes', async () => {
      const queries = captureAuth0Query()
      const config = { apiUrl: BASE_URL, lang: 'ca' }

      const langClient = new VocdoniApiClient(config)
      langClient.setLang('es')
      await langClient.elections.authStep0('abc123', { email: 'voter@example.com' })

      expect(queries[0].get('lang')).toBe('es')
      expect(config.lang).toBe('ca')
    })

    it('resolves a lang getter per request, sync and async alike', async () => {
      const queries: Array<URLSearchParams> = []
      server.use(
        http.get(`${BASE_URL}/processes/:id`, ({ request, params }) => {
          queries.push(new URL(request.url).searchParams)
          return HttpResponse.json({ ...mockProcess, id: params.id as string })
        }),
      )

      let locale = 'ca'
      const syncClient = new VocdoniApiClient({ apiUrl: BASE_URL, lang: () => locale })
      await syncClient.elections.get('abc123')
      locale = 'es'
      await syncClient.elections.get('abc123')

      const asyncClient = new VocdoniApiClient({
        apiUrl: BASE_URL,
        lang: async () => 'eu',
      })
      await asyncClient.elections.get('abc123')

      expect(queries[0].get('lang')).toBe('ca')
      expect(queries[1].get('lang')).toBe('es')
      expect(queries[2].get('lang')).toBe('eu')
    })

    it('survives a throwing lang getter instead of failing the request', async () => {
      const queries = captureAuth0Query()

      const langClient = new VocdoniApiClient({
        apiUrl: BASE_URL,
        lang: () => {
          throw new TypeError('i18n is not initialised yet')
        },
      })
      const res = await langClient.elections.authStep0('abc123', { email: 'voter@example.com' })

      expect(res.authToken).toBe('csp-token')
      expect(queries[0].has('lang')).toBe(false)
    })

    it('clears the lang with a bare setLang()', async () => {
      const queries = captureAuth0Query()

      const langClient = new VocdoniApiClient({ apiUrl: BASE_URL, lang: 'ca' })
      langClient.setLang()
      await langClient.elections.authStep0('abc123', { email: 'voter@example.com' })

      expect(queries[0].has('lang')).toBe(false)
    })

    it('rides alongside per-call params instead of clobbering them', async () => {
      const queries: Array<URLSearchParams> = []
      server.use(
        http.get(`${BASE_URL}/processes`, ({ request }) => {
          queries.push(new URL(request.url).searchParams)
          return HttpResponse.json({ processes: [], pagination: { total: 0 } })
        }),
      )

      const langClient = new VocdoniApiClient({ apiUrl: BASE_URL, lang: 'ca' })
      await langClient.elections.list({ orgAddress: '0xabc', published: false })

      expect(queries[0].get('lang')).toBe('ca')
      expect(queries[0].get('orgAddress')).toBe('0xabc')
      expect(queries[0].get('published')).toBe('false')
    })
  })

  describe('auth.login', () => {
    it('returns an AuthToken on successful email/password login', async () => {
      const token = await client.auth.login('user@example.com', 'secret')
      expect(token.token).toBe(mockAuthToken.token)
      expect(token.expirity).toBe(mockAuthToken.expirity)
    })
  })

  describe('deprecated `processes` alias', () => {
    it('is the very same instance as `elections`, so old call sites still work', async () => {
      expect(client.processes).toBe(client.elections)

      // Exercised through the alias, not just compared by identity.
      const process = await client.processes.get('abc123')
      expect(process.id).toBe('abc123')
    })

    it('exports ProcessesCspClient as an alias of ElectionsClient', () => {
      expect(ProcessesCspClient).toBe(ElectionsClient)
      expect(client.elections).toBeInstanceOf(ProcessesCspClient)
    })
  })

  describe('path parameter encoding', () => {
    it('encodes an id that tries to escape its segment', async () => {
      const urls: string[] = []
      server.use(
        http.get(`${BASE_URL}/processes/:id`, ({ request }) => {
          urls.push(request.url)
          return HttpResponse.json(mockProcess)
        }),
      )

      await client.elections.get('../x')
      expect(urls).toEqual([`${BASE_URL}/processes/..%2Fx`])
    })

    it('rejects a "." or ".." id without sending a request', async () => {
      let requests = 0
      server.use(
        http.all('*', () => {
          requests++
          return HttpResponse.json(mockProcess)
        }),
      )

      await expect(client.elections.get('..')).rejects.toThrow(TypeError)
      await expect(client.elections.getResults('.')).rejects.toThrow(TypeError)
      expect(requests).toBe(0)
    })
  })

  describe('info', () => {
    it('reads GET /info without an API key', async () => {
      let auth: string | null = 'unset'
      server.use(
        http.get(`${BASE_URL}/info`, ({ request }) => {
          auth = request.headers.get('Authorization')
          return HttpResponse.json({ chainId: 'vocdoni/DEV/36', version: '1.2.3', goVersion: 'go1.22' })
        }),
      )

      const info = await client.info()
      expect(info.chainId).toBe('vocdoni/DEV/36')
      expect(info.version).toBe('1.2.3')
      expect(info.goVersion).toBe('go1.22')
      expect(auth).toBeNull()
    })
  })

  describe('network', () => {
    it('derives the network from the service chain id', async () => {
      server.use(
        http.get(`${BASE_URL}/info`, () =>
          HttpResponse.json({ chainId: 'vocdoni/LTS/1.3', version: '1.2.3', goVersion: 'go1.22' }),
        ),
      )

      expect(await client.network()).toBe('prod')
    })

    it('returns undefined for a chain it does not know', async () => {
      server.use(
        http.get(`${BASE_URL}/info`, () =>
          HttpResponse.json({ chainId: 'vocdoni/TEST/1', version: '1.2.3', goVersion: 'go1.22' }),
        ),
      )

      expect(await client.network()).toBeUndefined()
    })
  })
})
