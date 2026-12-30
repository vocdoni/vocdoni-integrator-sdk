import { expect, it, vi } from 'vitest'
import { version } from '../packages/api-client/package.json'
import { makeClient } from './helpers'

it('the built client names its package and version', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  try {
    await makeClient().info()
    const request = fetchSpy.mock.calls[0][0] as Request
    expect(request.headers.get('X-Vocdoni-Client')).toBe(`api-client/${version}`)
  } finally {
    fetchSpy.mockRestore()
  }
})
