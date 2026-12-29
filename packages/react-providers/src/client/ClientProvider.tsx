import { VocdoniApiClient } from '@vocdoni/api-client'
import { createContext, useContext, useMemo, type ReactNode } from 'react'

export interface ClientContextValue {
  client: VocdoniApiClient
  apiUrl: string
}

export interface ClientProviderProps {
  children: ReactNode
  apiUrl: string
  /** Token getter so JWT is always fresh — called on each request */
  authToken?: () => string | null | undefined
  /** See `ApiClientConfig.clientHeader`. */
  clientHeader?: boolean
}

const ClientContext = createContext<ClientContextValue | undefined>(undefined)

export function ClientProvider({ children, apiUrl, authToken, clientHeader }: ClientProviderProps) {
  const client = useMemo(
    () => new VocdoniApiClient({ apiUrl, authToken, clientHeader }),
    // authToken is a getter, so a new one does not need a new client
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [apiUrl, clientHeader],
  )

  const value = useMemo<ClientContextValue>(() => ({ client, apiUrl }), [client, apiUrl])

  return <ClientContext.Provider value={value}>{children}</ClientContext.Provider>
}

export function useClient(): ClientContextValue {
  const ctx = useContext(ClientContext)
  if (!ctx) {
    throw new Error(
      'useClient() must be used inside <ClientProvider>. ' +
        'Make sure the component is wrapped in <ClientProvider>.',
    )
  }
  return ctx
}
