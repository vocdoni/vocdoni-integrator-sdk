import { ApiErrorCode } from '@vocdoni/api-types'
import { http, HttpResponse } from 'msw'
import { server } from '../../../mocks/server'
import { VocdoniApiClient } from './client'
import { isApiError, parseMaintenanceWindow, signRefusal, VocdoniApiError } from './errors'

const BASE_URL = 'http://localhost'
const ORG = '0xorg'
const PROCESS_ID = 'proc-1'

describe('typed backend error codes and data', () => {
  let client: VocdoniApiClient

  beforeEach(() => {
    client = new VocdoniApiClient({ apiUrl: BASE_URL })
  })

  it('keeps the numeric values of the CSP voter and census error codes', () => {
    expect(ApiErrorCode.CensusParticipantNotFound).toBe(40029)
    expect(ApiErrorCode.CspAuthFailed).toBe(40802)
    expect(ApiErrorCode.VerificationMaxAttempts).toBe(40017)
    expect(ApiErrorCode.AttemptCooldown).toBe(40103)
    expect(ApiErrorCode.ZeroWeightVoter).toBe(40801)
    expect(ApiErrorCode.NotSupported).toBe(40025)
    expect(ApiErrorCode.InvalidData).toBe(40037)
    expect(ApiErrorCode.QuestionChangePending).toBe(40905)
    expect(ApiErrorCode.VotersListAnonymous).toBe(40190)
    expect(ApiErrorCode.VotersListNotYetAvailable).toBe(40911)
  })

  it('narrows a census-validation 400 to CensusValidationErrorData', async () => {
    server.use(
      http.post(`${BASE_URL}/processes/census/validation`, () =>
        HttpResponse.json(
          {
            error: 'invalid census',
            code: ApiErrorCode.InvalidData,
            data: { memberIds: ['m-2'], duplicates: ['m-1'], missingData: null, notFound: null },
          },
          { status: 400 },
        ),
      ),
    )

    const err = await client.elections
      .validateCensus({ orgAddress: ORG, census: { groupId: 'g1' } })
      .catch((e: unknown) => e)

    expect(isApiError(err, ApiErrorCode.InvalidData)).toBe(true)
    if (isApiError(err, ApiErrorCode.InvalidData) && err.data && 'duplicates' in err.data) {
      const duplicates: string[] | null | undefined = err.data?.duplicates
      expect(duplicates).toEqual(['m-1'])
      expect(err.data?.missingData).toBeNull()
      expect(err.data?.notFound).toBeNull()
    }
  })

  it('narrows a 40017 rate-limit error and reads retryAfter in seconds', async () => {
    server.use(
      http.post(`${BASE_URL}/processes/${PROCESS_ID}/auth/0`, () =>
        HttpResponse.json(
          {
            error: 'too many verification attempts',
            code: ApiErrorCode.VerificationMaxAttempts,
            data: { retryAfter: 30 },
          },
          { status: 400 },
        ),
      ),
    )

    const err = await client.elections
      .authStep0(PROCESS_ID, { memberNumber: '42' })
      .catch((e: unknown) => e)

    expect(isApiError(err, ApiErrorCode.VerificationMaxAttempts)).toBe(true)
    if (isApiError(err, ApiErrorCode.VerificationMaxAttempts)) {
      expect(err.data?.retryAfter).toBe(30)
    }
  })

  it('narrows a 40103 cooldown error and reads coolDownTime in milliseconds', async () => {
    server.use(
      http.post(`${BASE_URL}/processes/${PROCESS_ID}/auth/0`, () =>
        HttpResponse.json(
          { error: 'cooldown', code: ApiErrorCode.AttemptCooldown, data: { coolDownTime: 5000 } },
          { status: 401 },
        ),
      ),
    )

    const err = await client.elections
      .authStep0(PROCESS_ID, { memberNumber: '42' })
      .catch((e: unknown) => e)

    expect(isApiError(err, ApiErrorCode.AttemptCooldown)).toBe(true)
    if (isApiError(err, ApiErrorCode.AttemptCooldown)) {
      expect(err.data?.coolDownTime).toBe(5000)
    }
  })

  it('narrows a 40017 answer without data and leaves data undefined', async () => {
    server.use(
      http.post(`${BASE_URL}/processes/${PROCESS_ID}/auth/0`, () =>
        HttpResponse.json(
          { error: 'too many verification attempts', code: ApiErrorCode.VerificationMaxAttempts },
          { status: 400 },
        ),
      ),
    )

    const err = await client.elections
      .authStep0(PROCESS_ID, { memberNumber: '42' })
      .catch((e: unknown) => e)

    expect(isApiError(err, ApiErrorCode.VerificationMaxAttempts)).toBe(true)
    if (isApiError(err, ApiErrorCode.VerificationMaxAttempts)) {
      expect(err.data).toBeUndefined()
    }
  })
})

describe('signRefusal', () => {
  const apiErr = (data: unknown, status = 401, code = 40001) => new VocdoniApiError(status, {}, 'refused', code, data)

  it('reads the refused ballots of a sign-batch 401 through the client', async () => {
    const ballots = [
      { index: 0, upstreamId: 'aa', reason: 'closed' },
      { index: 2, upstreamId: 'cc', reason: 'unknown_election' },
    ]
    server.use(
      http.post(`${BASE_URL}/processes/${PROCESS_ID}/sign-batch`, () =>
        HttpResponse.json({ error: 'refused', code: 40001, data: { ballots } }, { status: 401 }),
      ),
    )
    const client = new VocdoniApiClient({ apiUrl: BASE_URL })
    const err = await client.elections
      .signBatch(PROCESS_ID, { authToken: 't', ballots: [{ upstreamId: 'aa', address: '0x01' }] })
      .catch((e: unknown) => e)

    expect(signRefusal(err)).toEqual({ ballots })
    expect(isApiError(err, 40001) && err.data?.ballots).toEqual(ballots)
  })

  it.each([
    ['not_in_census', 401, 40001],
    ['not_in_census', 404, 40018],
    ['zero_weight', 401, 40801],
    ['unavailable', 400, 40037],
  ])('reads a whole-request reason %s (%i %i)', (reason, status, code) => {
    expect(signRefusal(apiErr({ reason }, status, code))).toEqual({ reason })
  })

  it('types a 40037 data as a sign refusal too', () => {
    const err = apiErr({ reason: 'unavailable' }, 400, ApiErrorCode.InvalidData)
    const reason: string | undefined = isApiError(err, ApiErrorCode.InvalidData) && err.data && 'reason' in err.data ? err.data.reason : undefined
    expect(reason).toBe('unavailable')
  })

  it.each([
    ['no data', undefined],
    ['null data', null],
    ['a string', 'refused'],
    ['an empty object', {}],
    ['an empty reason', { reason: '' }],
    ['a numeric reason', { reason: 7 }],
    ['ballots not an array', { ballots: { index: 0 } }],
    ['census validation data', { memberIds: null, duplicates: null, missingData: null, notFound: null }],
  ])('returns undefined for %s', (_case, data) => {
    expect(signRefusal(apiErr(data))).toBeUndefined()
  })

  it('returns undefined for anything that is not a VocdoniApiError', () => {
    expect(signRefusal(new Error('x'))).toBeUndefined()
    expect(signRefusal({ data: { reason: 'closed' } })).toBeUndefined()
    expect(signRefusal(undefined)).toBeUndefined()
  })

  it('skips malformed ballot entries and keeps the well-formed ones', () => {
    const good = { index: 1, upstreamId: 'bb', reason: 'paused' }
    const data = {
      ballots: [
        null,
        'x',
        { index: -1, upstreamId: 'aa', reason: 'closed' },
        { index: 0.5, upstreamId: 'aa', reason: 'closed' },
        { index: '0', upstreamId: 'aa', reason: 'closed' },
        { index: 0, upstreamId: 5, reason: 'closed' },
        { index: 0, upstreamId: 'aa' },
        { index: 0, upstreamId: 'aa', reason: '' },
        good,
      ],
    }
    expect(signRefusal(apiErr(data))).toEqual({ ballots: [good] })
  })

  it('leaves ballots out when every entry is malformed, so an older-backend fallback still applies', () => {
    expect(signRefusal(apiErr({ ballots: [{ index: 'x' }] }))).toBeUndefined()
    expect(signRefusal(apiErr({ reason: 'unavailable', ballots: [null] }))).toEqual({ reason: 'unavailable' })
  })

  it.each([
    ['missing', { index: 1, reason: 'closed' }],
    ['null', { index: 1, upstreamId: null, reason: 'closed' }],
  ])('reads a ballot with a %s upstreamId as an empty one', (_case, ballot) => {
    expect(signRefusal(apiErr({ ballots: [ballot] }))).toEqual({ ballots: [{ index: 1, upstreamId: '', reason: 'closed' }] })
  })

  it('reads an Error named VocdoniApiError from another copy of the client', () => {
    const err = Object.assign(new Error('refused'), { name: 'VocdoniApiError', status: 401, data: { reason: 'not_in_census' } })
    expect(signRefusal(err)).toEqual({ reason: 'not_in_census' })
  })
})

describe('maintenance window', () => {
  const window = '2026-12-01T08:00:00Z/2026-12-01T10:00:00Z'

  it('turns a 50304 write refusal into a typed error with the window and Retry-After', async () => {
    const client = new VocdoniApiClient({ apiUrl: BASE_URL })
    server.use(
      http.post(`${BASE_URL}/processes/${PROCESS_ID}/auth/0`, () =>
        HttpResponse.json(
          { error: 'maintenance', code: ApiErrorCode.Maintenance },
          { status: 503, headers: { 'Retry-After': '7200', 'X-Maintenance-Window': window } },
        ),
      ),
    )

    const err = await client.elections.authStep0(PROCESS_ID, { memberNumber: '42' }).catch((e: unknown) => e)

    expect(isApiError(err, ApiErrorCode.Maintenance)).toBe(true)
    if (isApiError(err, ApiErrorCode.Maintenance)) {
      expect(err.retryAfterMs).toBe(7_200_000)
      expect(err.maintenance?.until.toISOString()).toBe('2026-12-01T10:00:00.000Z')
    }
  })

  it('parses the header and ignores malformed values', () => {
    expect(parseMaintenanceWindow(window)).toEqual({
      from: new Date('2026-12-01T08:00:00Z'),
      until: new Date('2026-12-01T10:00:00Z'),
    })
    expect(parseMaintenanceWindow(null)).toBeUndefined()
    expect(parseMaintenanceWindow('')).toBeUndefined()
    expect(parseMaintenanceWindow('2026-12-01T08:00:00Z')).toBeUndefined()
    expect(parseMaintenanceWindow('nope/nope')).toBeUndefined()
  })
})

