// @vitest-environment node
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '../../../mocks/server'
import { version } from '../package.json'
import { VocdoniApiClient } from './client'

describe('X-Vocdoni-Client outside a browser', () => {
  it('goes with every request', async () => {
    expect(typeof window).toBe('undefined')
    let sent: string | null = null
    server.use(
      http.get('http://localhost/info', ({ request }) => {
        sent = request.headers.get('X-Vocdoni-Client')
        return HttpResponse.json({ chainId: 'c', version: '1', goVersion: 'go1' })
      }),
    )
    await new VocdoniApiClient({ apiUrl: 'http://localhost' }).info()
    expect(sent).toBe(`api-client/${version}`)
  })
})
