import { ApiErrorCode, isMfaChallenge } from '@vocdoni/api-types'
import { http, HttpResponse } from 'msw'
import { mockAuthToken, mockMfaChallenge } from '../../../mocks/handlers'
import { server } from '../../../mocks/server'
import { VocdoniApiClient } from './client'
import { isApiError } from './errors'

const BASE_URL = 'http://localhost'

describe('account MFA', () => {
  let client: VocdoniApiClient

  beforeEach(() => {
    client = new VocdoniApiClient({ apiUrl: BASE_URL })
  })

  it('login returns a challenge that isMfaChallenge tells from a token', async () => {
    server.use(http.post(`${BASE_URL}/auth/login`, () => HttpResponse.json(mockMfaChallenge)))

    const res = await client.auth.login('user@example.com', 'secret')

    expect(isMfaChallenge(res)).toBe(true)
    if (isMfaChallenge(res)) expect(res.mfaToken).toBe(mockMfaChallenge.mfaToken)
    expect(isMfaChallenge(mockAuthToken)).toBe(false)
  })

  it('verifyMfa posts the challenge, method and code', async () => {
    let body: unknown
    server.use(
      http.post(`${BASE_URL}/auth/mfa/verify`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ ...mockAuthToken, recoveryCodesLeft: 3 })
      }),
    )

    const res = await client.auth.verifyMfa({ mfaToken: 't', method: 'recovery', code: 'abcd-efgh' })

    expect(body).toEqual({ mfaToken: 't', method: 'recovery', code: 'abcd-efgh' })
    expect(res.recoveryCodesLeft).toBe(3)
    expect(res.token).toBe(mockAuthToken.token)
  })

  it('stepUp posts to /auth/stepup', async () => {
    let body: unknown
    server.use(
      http.post(`${BASE_URL}/auth/stepup`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json(mockAuthToken)
      }),
    )

    const res = await client.auth.stepUp({ method: 'otp', code: '123456' })

    expect(body).toEqual({ method: 'otp', code: '123456' })
    expect(res.token).toBe(mockAuthToken.token)
  })

  it('passes the WebAuthn options and credential through untouched', async () => {
    const publicKey = { challenge: 'c', rpId: 'example.com' }
    const credential = { id: 'cred', type: 'public-key', response: { clientDataJSON: 'x' } }
    let verifyBody: unknown
    server.use(
      http.post(`${BASE_URL}/auth/mfa/passkey/options`, async ({ request }) => {
        expect(await request.json()).toEqual({ mfaToken: 't' })
        return HttpResponse.json({ publicKey })
      }),
      http.post(`${BASE_URL}/auth/passkey/options`, () =>
        HttpResponse.json({ publicKey, ceremony: 'sealed' }),
      ),
      http.post(`${BASE_URL}/auth/mfa/passkey/verify`, async ({ request }) => {
        verifyBody = await request.json()
        return HttpResponse.json(mockAuthToken)
      }),
    )

    expect(await client.auth.mfaPasskeyOptions('t')).toEqual({ publicKey })
    expect((await client.auth.passkeyOptions()).ceremony).toBe('sealed')
    await client.auth.verifyMfaPasskey({ mfaToken: 't', credential })
    expect(verifyBody).toEqual({ mfaToken: 't', credential })
  })

  it('mfa client hits the /users/me/mfa routes', async () => {
    const calls: string[] = []
    const record = (method: string, route: string, res: unknown) =>
      http.all(`${BASE_URL}${route}`, ({ request }) => {
        if (request.method !== method) return undefined
        calls.push(`${method} ${new URL(request.url).pathname}`)
        return HttpResponse.json(res as Record<string, unknown>)
      })
    server.use(
      record('POST', '/users/me/mfa/totp', { secret: 'S', uri: 'otpauth://x', expiresAt: 'z' }),
      record('POST', '/users/me/mfa/totp/confirm', { ...mockAuthToken, recoveryCodes: ['a'] }),
      record('DELETE', '/users/me/mfa/totp', mockAuthToken),
      record('POST', '/users/me/mfa/recovery-codes', { recoveryCodes: ['b'] }),
      record('POST', '/users/me/mfa/passkeys/options', { publicKey: {} }),
      record('POST', '/users/me/mfa/passkeys', mockAuthToken),
      record('DELETE', '/users/me/mfa/passkeys/:id', mockAuthToken),
    )

    expect((await client.mfa.enrollTotp()).secret).toBe('S')
    expect((await client.mfa.confirmTotp({ code: '123456' })).recoveryCodes).toEqual(['a'])
    await client.mfa.removeTotp()
    expect((await client.mfa.regenerateRecoveryCodes()).recoveryCodes).toEqual(['b'])
    await client.mfa.passkeyOptions()
    await client.mfa.registerPasskey({ credential: {}, name: 'laptop' })
    await client.mfa.removePasskey('a/b')

    expect(calls).toEqual([
      'POST /users/me/mfa/totp',
      'POST /users/me/mfa/totp/confirm',
      'DELETE /users/me/mfa/totp',
      'POST /users/me/mfa/recovery-codes',
      'POST /users/me/mfa/passkeys/options',
      'POST /users/me/mfa/passkeys',
      'DELETE /users/me/mfa/passkeys/a%2Fb',
    ])
  })

  it('setMfaRequired puts the flag on /organizations/{address}/mfa', async () => {
    let body: unknown
    server.use(
      http.put(`${BASE_URL}/organizations/:address/mfa`, async ({ request }) => {
        body = await request.json()
        return HttpResponse.json({ required: true, updatedAt: 'z', updatedBy: 7 })
      }),
    )

    const res = await client.organizations.setMfaRequired('0xorg', true)

    expect(body).toEqual({ required: true })
    expect(res.updatedBy).toBe(7)
  })

  it('maps 40194 to ApiErrorCode.StepUpRequired', async () => {
    server.use(
      http.put(`${BASE_URL}/organizations/:address/mfa`, () =>
        HttpResponse.json({ error: 'recent authentication required', code: 40194 }, { status: 401 }),
      ),
    )

    const err = await client.organizations.setMfaRequired('0xorg', true).catch((e: unknown) => e)

    expect(ApiErrorCode.StepUpRequired).toBe(40194)
    expect(isApiError(err, ApiErrorCode.StepUpRequired)).toBe(true)
  })
})
