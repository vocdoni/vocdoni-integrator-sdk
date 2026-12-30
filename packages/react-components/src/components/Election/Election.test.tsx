import { ClientProvider, electionQueryKeys, useElection } from '@vocdoni/react-providers'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { mockProcess } from '../../../../../mocks/handlers'
import { server } from '../../../../../mocks/server'
import { renderWithComponents } from '../../test-utils'
import { Election } from './Election'

const PROCESS_URL = 'http://localhost/processes/:id'

// No second factor, so auth0 alone signs the voter in.
const votableProcess = {
  ...mockProcess,
  census: { ...mockProcess.census, twoFaFields: [] },
  questions: [
    {
      ...mockProcess.questions[0],
      choices: [
        { title: { default: 'Yes' }, value: 0 },
        { title: { default: 'No' }, value: 1 },
      ],
    },
  ],
}

// Signs the voter in from inside the provider, and shows its error so a test can wait for it.
const VoterHeader = () => {
  const { auth0, error } = useElection()
  return (
    <>
      <button onClick={() => void auth0({ memberNumber: '5' })}>Sign in</button>
      <span data-testid='provider-error'>{error?.message}</span>
    </>
  )
}

function renderElection() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  renderWithComponents(
    <QueryClientProvider client={queryClient}>
      <ClientProvider apiUrl='http://localhost'>
        <Election id={mockProcess.id}>{null}</Election>
      </ClientProvider>
    </QueryClientProvider>,
    { components: { ElectionHeader: VoterHeader } }
  )
  return queryClient
}

const failReads = () =>
  server.use(http.get(PROCESS_URL, () => HttpResponse.json({ error: 'read failed', code: 50000 }, { status: 500 })))

describe('Election', () => {
  it('keeps the form and its answers when a background read fails', async () => {
    server.use(http.get(PROCESS_URL, () => HttpResponse.json(votableProcess)))
    const queryClient = renderElection()

    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(screen.getByRole('radio', { name: 'No' })).toBeEnabled())
    fireEvent.click(screen.getByRole('radio', { name: 'No' }))
    expect(screen.getByRole('radio', { name: 'No' })).toBeChecked()

    failReads()
    await act(() => queryClient.refetchQueries({ queryKey: electionQueryKeys.election(mockProcess.id) }))

    await waitFor(() => expect(screen.getByTestId('provider-error')).not.toBeEmptyDOMElement())
    expect(screen.getByRole('radio', { name: 'No' })).toBeChecked()
  })

  it('shows only the error when the first load fails', async () => {
    failReads()
    renderElection()

    expect(await screen.findByText(/read failed/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
  })
})
