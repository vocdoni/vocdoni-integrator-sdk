import { VocdoniApiClient } from '@vocdoni/api-client'
import { renderHook } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '../../../../mocks/server'
import { TestProvider } from '../test-utils'
import { ClientProvider, useClient } from './ClientProvider'

describe('ClientProvider', () => {
  it('renders without crashing', () => {
    const { result } = renderHook(() => useClient(), {
      wrapper: ({ children }) => <TestProvider>{children}</TestProvider>,
    })
    expect(result.current).toBeDefined()
  })

  it('throws a clear error when useClient() is called outside a provider', () => {
    expect(() => renderHook(() => useClient())).toThrow(
      'useClient() must be used inside <ClientProvider>',
    )
  })

  it('returns a VocdoniApiClient instance inside a provider', () => {
    const { result } = renderHook(() => useClient(), {
      wrapper: ({ children }) => (
        <ClientProvider apiUrl="http://localhost">{children}</ClientProvider>
      ),
    })
    expect(result.current.client).toBeInstanceOf(VocdoniApiClient)
  })

  it('exposes the apiUrl passed to the provider', () => {
    const { result } = renderHook(() => useClient(), {
      wrapper: ({ children }) => (
        <ClientProvider apiUrl="http://example.com">{children}</ClientProvider>
      ),
    })
    expect(result.current.apiUrl).toBe('http://example.com')
  })

  it('passes clientHeader to the client', async () => {
    const sent: Array<string | null> = []
    server.use(
      http.get('http://localhost/info', ({ request }) => {
        sent.push(request.headers.get('X-Vocdoni-Client'))
        return HttpResponse.json({ chainId: 'c', version: '1', goVersion: 'go1' })
      }),
    )
    for (const clientHeader of [undefined, false]) {
      const { result } = renderHook(() => useClient(), {
        wrapper: ({ children }) => (
          <ClientProvider apiUrl="http://localhost" authToken={() => 'token'} clientHeader={clientHeader}>
            {children}
          </ClientProvider>
        ),
      })
      await result.current.client.info()
    }
    expect(sent).toEqual([expect.stringMatching(/^api-client\//), null])
  })

  it('passes onDeprecation to the client, and an inline one keeps the client', async () => {
    server.use(
      http.get('http://localhost/info', () =>
        HttpResponse.json({ chainId: 'c', version: '1', goVersion: 'go1' }, { headers: { Deprecation: '@1' } }),
      ),
    )
    const notices: unknown[] = []
    const { result, rerender } = renderHook(() => useClient(), {
      wrapper: ({ children }) => (
        <ClientProvider apiUrl="http://localhost" onDeprecation={(notice) => notices.push(notice)}>
          {children}
        </ClientProvider>
      ),
    })
    const { client } = result.current
    rerender()
    expect(result.current.client).toBe(client)
    await client.info()
    expect(notices).toEqual([{ since: new Date(1000) }])
  })
})
