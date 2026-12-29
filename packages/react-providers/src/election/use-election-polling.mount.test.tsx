import { act, render, waitFor } from '@testing-library/react'
import type { VotingProcessResponse } from '@vocdoni/api-types'
import { http, HttpResponse } from 'msw'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mockProcess } from '../../../../mocks/handlers'
import { server } from '../../../../mocks/server'
import { TestProvider } from '../test-utils'
import { ElectionProvider, useElection } from './ElectionProvider'
import { useElectionPolling } from './use-election-polling'

const ID = mockProcess.id
const FAR_FUTURE = '2099-01-01T00:00:00.000Z'
const POLL_MS = 30_000

const processBody = (status: string, extra: Record<string, unknown> = {}) =>
  ({
    ...mockProcess,
    endDate: FAR_FUTURE,
    questions: [{ ...mockProcess.questions[0], status }],
    ...extra,
  }) as unknown as VotingProcessResponse

/** Polls through the hook, as an app's voter page does, and renders the election it reads. */
function Polled({ children }: { children: ReactNode }) {
  const polling = useElectionPolling({ id: ID })
  return (
    <ElectionProvider id={ID} {...polling}>
      {children}
    </ElectionProvider>
  )
}

const Probe = () => {
  const { election } = useElection()
  return <span>{election?.questions[0].status ?? 'loading'}</span>
}

const ResultsProbe = () => {
  const { results } = useElection()
  return <span>{`final:${results?.questions[0]?.finalResults ?? 'none'}`}</span>
}

describe('useElectionPolling mounted in ElectionProvider', () => {
  let current: VotingProcessResponse
  let processReads = 0
  let resultReads = 0
  let resultsDown = false
  let resultsFinal = false

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    // Pin the jitter factor to 1 so each poll lands exactly POLL_MS apart.
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    current = processBody('ONGOING')
    processReads = 0
    resultReads = 0
    resultsDown = false
    resultsFinal = false
    server.use(
      http.get('http://localhost/processes/:id', () => {
        processReads++
        return HttpResponse.json(current)
      }),
      http.get('http://localhost/processes/:id/results', ({ params }) => {
        resultReads++
        if (resultsDown) return HttpResponse.json({ message: 'down' }, { status: 500 })
        return HttpResponse.json({
          id: params.id,
          questions: [{ questionId: 'q-0', voteCount: 3, maxVoters: 3, finalResults: resultsFinal }],
        })
      }),
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('polls while the vote runs, refetches the results once it settles, then stops', async () => {
    const { findByText } = render(
      <TestProvider>
        <Polled>
          <Probe />
        </Polled>
      </TestProvider>,
    )
    await findByText('ONGOING')
    await waitFor(() => expect(resultReads).toBe(1))
    expect(processReads).toBe(1)

    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    expect(processReads).toBe(2)
    expect(resultReads).toBe(1)

    current = processBody('RESULTS', {
      questions: [
        { ...mockProcess.questions[0], status: 'RESULTS', results: { finalResults: true, voteCount: 3 } },
      ],
    })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await findByText('RESULTS')
    await waitFor(() => expect(resultReads).toBe(2))

    const processAtSettle = processReads
    await act(() => vi.advanceTimersByTimeAsync(5 * POLL_MS))
    expect(processReads).toBe(processAtSettle)
    expect(resultReads).toBe(2)
  })

  it('retries a results read that failed at settlement until it succeeds, then stops', async () => {
    const { findByText } = render(
      <TestProvider>
        <Polled>
          <Probe />
          <ResultsProbe />
        </Polled>
      </TestProvider>,
    )
    await findByText('ONGOING')
    await waitFor(() => expect(resultReads).toBe(1))

    resultsDown = true
    resultsFinal = true
    current = processBody('RESULTS', {
      questions: [
        { ...mockProcess.questions[0], status: 'RESULTS', results: { finalResults: true, voteCount: 3 } },
      ],
    })
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await findByText('RESULTS')
    await waitFor(() => expect(resultReads).toBe(2))

    resultsDown = false
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS))
    await findByText('final:true')
    expect(resultReads).toBe(3)

    const processAtSettle = processReads
    await act(() => vi.advanceTimersByTimeAsync(5 * POLL_MS))
    expect(processReads).toBe(processAtSettle)
    expect(resultReads).toBe(3)
  })
})
