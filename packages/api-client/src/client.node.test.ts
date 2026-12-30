// @vitest-environment node
import { http, HttpResponse } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { server } from '../../../mocks/server'
import { version } from '../package.json'
import { VocdoniApiClient } from './client'

describe('X-Vocdoni-Client outside a browser', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each(['Node', 'React Native'])('goes with every request in %s', async (runtime) => {
    if (runtime === 'React Native') vi.stubGlobal('window', globalThis)
    expect(typeof document).toBe('undefined')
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
