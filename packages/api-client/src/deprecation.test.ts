import type { DeprecationNotice } from '@vocdoni/api-types'
import { http, HttpResponse } from 'msw'
import { server } from '../../../mocks/server'
import { VocdoniApiClient } from './client'
import { parseDeprecation } from './deprecation'

const BASE_URL = 'http://localhost'
const LINK = 'https://vocdoni.io/en/developers/docs/changelog'
const headers = (link = LINK) => ({
  Deprecation: '@1798761600',
  Sunset: 'Wed, 30 Jun 2027 23:59:59 GMT',
  Link: `<${link}>; rel="deprecation"`,
})
const notice: DeprecationNotice = {
  since: new Date('2027-01-01T00:00:00Z'),
  sunset: new Date('2027-06-30T23:59:59Z'),
  link: LINK,
}

const info = { chainId: 'c', version: '1', goVersion: 'go1' }
const serve = (init: Record<string, string>, status = 200) =>
  server.use(http.get(`${BASE_URL}/info`, () => HttpResponse.json(status === 200 ? info : { error: 'no' }, { status, headers: init })))

describe('parseDeprecation', () => {
  it('reads the three headers', () => {
    expect(parseDeprecation(new Headers(headers()))).toEqual(notice)
  })

  it('returns undefined without a Deprecation header', () => {
    expect(parseDeprecation(new Headers({ Link: `<${LINK}>; rel="deprecation"` }))).toBeUndefined()
  })

  it('picks the deprecation link among others', () => {
    const several = { Deprecation: '@1', Link: `<https://a.example/?a=1,2>; rel="next", <${LINK}>; type="text/html"; rel="deprecation"` }
    expect(parseDeprecation(new Headers(several))?.link).toBe(LINK)
  })

  it.each([
    [`<${LINK}>; title="a, b"; rel="deprecation"`, LINK],
    [`<${LINK}>; rel="sunset deprecation"`, LINK],
    [`<${LINK}>; rel=deprecation`, LINK],
    [`<${LINK}>; rel="deprecation-policy"`, undefined],
    [`<${LINK}>; rel=deprecation-policy`, undefined],
  ])('reads the rel values of %s', (Link, link) => {
    expect(parseDeprecation(new Headers({ Deprecation: '@1', Link }))?.link).toBe(link)
  })

  it('leaves out what it cannot read', () => {
    expect(parseDeprecation(new Headers({ Deprecation: 'true', Sunset: 'soon', Link: 'nonsense' }))).toEqual({})
  })
})

describe('onDeprecation', () => {
  it('warns once in the console for repeated deprecated responses', async () => {
    serve(headers())
    const client = new VocdoniApiClient({ apiUrl: BASE_URL })
    await client.info()
    await client.info()
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/2027-06-30.*vocdoni\.io/))
  })

  it('stays silent when nothing is deprecated', async () => {
    serve({})
    await new VocdoniApiClient({ apiUrl: BASE_URL }).info()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('calls the handler once per link and client, on refused requests too', async () => {
    const onDeprecation = vi.fn()
    const client = new VocdoniApiClient({ apiUrl: BASE_URL, onDeprecation })
    serve(headers(), 403)
    await expect(client.info()).rejects.toThrow('no')
    await expect(client.info()).rejects.toThrow('no')
    serve(headers(`${LINK}#other`))
    await client.info()
    expect(onDeprecation.mock.calls).toEqual([[notice], [{ ...notice, link: `${LINK}#other` }]])
    expect(console.warn).not.toHaveBeenCalled()

    await new VocdoniApiClient({ apiUrl: BASE_URL, onDeprecation }).info()
    expect(onDeprecation).toHaveBeenCalledTimes(3)
  })

  it('tells notices without a link apart', async () => {
    const onDeprecation = vi.fn()
    const client = new VocdoniApiClient({ apiUrl: BASE_URL, onDeprecation })
    const { Deprecation, Sunset } = headers()
    serve({ Deprecation })
    await client.info()
    serve({ Deprecation, Sunset })
    await client.info()
    await client.info()
    expect(onDeprecation).toHaveBeenCalledTimes(2)
  })

  it.each([undefined, {}, new Map()])('accepts a stubbed response with headers %o', async (stub) => {
    vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, headers: stub, text: async () => JSON.stringify(info) }))
    try {
      await expect(new VocdoniApiClient({ apiUrl: BASE_URL }).info()).resolves.toEqual(info)
      expect(console.warn).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  const broken: Array<[string, () => void]> = [
    ['throws', () => { throw new Error('handler') }],
    ['rejects', async () => { throw new Error('handler') }],
  ]
  it.each(broken)('does not affect the request when the handler %s', async (_case, onDeprecation) => {
    serve(headers())
    await expect(new VocdoniApiClient({ apiUrl: BASE_URL, onDeprecation }).info()).resolves.toEqual(info)
  })

  it('leaves a network failure as it is', async () => {
    server.use(http.get(`${BASE_URL}/info`, () => HttpResponse.error()))
    const onDeprecation = vi.fn()
    await expect(new VocdoniApiClient({ apiUrl: BASE_URL, onDeprecation }).info()).rejects.toThrow(/fetch/i)
    expect(onDeprecation).not.toHaveBeenCalled()
  })
})
