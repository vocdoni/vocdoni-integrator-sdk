import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import type { VotingProcessResponse } from '@vocdoni/api-types'
import { StrictMode, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electionQueryKeys } from './ElectionProvider'
import { type ElectionPolling, useElectionPolling, type UseElectionPollingOptions } from './use-election-polling'

const ID = 'p1'
const NOW = Date.parse('2026-06-01T12:00:00.000Z')
const MINUTE = 60_000
const DAY = 24 * 60 * 60 * 1000

type Q = { status: string; finalResults?: boolean; voteCount?: number; endedAt?: string }

/** A process read: questions with their results, a start before NOW and an end after it unless overridden. */
const proc = (questions: Q[], over: Record<string, unknown> = {}) =>
  ({
    id: ID,
    published: true,
    startDate: new Date(NOW - 60 * MINUTE).toISOString(),
    endDate: new Date(NOW + 3 * 60 * MINUTE).toISOString(),
    questions: questions.map((q, i) => ({
      id: `q${i}`,
      status: q.status,
      ...(q.endedAt ? { endedAt: q.endedAt } : {}),
      results: { finalResults: q.finalResults ?? false, voteCount: q.voteCount ?? 0 },
    })),
    ...over,
  }) as unknown as VotingProcessResponse

const ongoing = () => proc([{ status: 'ONGOING' }])
const qbq = (questions: Q[], over: Record<string, unknown> = {}) =>
  proc(questions, { initialStatus: 'PAUSED', ...over })
const settledProcess = () => proc([{ status: 'RESULTS', finalResults: true, voteCount: 3 }])

type Query = { state: { data: unknown } }
const intervalOf = (polling: ElectionPolling, data?: unknown) =>
  (polling.queryOptions.refetchInterval as (query: Query) => number | false | undefined)({ state: { data } })
const focusOf = (polling: ElectionPolling, data?: unknown) =>
  (polling.queryOptions.refetchOnWindowFocus as (query: Query) => boolean | 'always')({ state: { data } })

const setup = (initialProps: Partial<UseElectionPollingOptions> = {}) => {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const hook = renderHook((props: Partial<UseElectionPollingOptions>) => useElectionPolling({ id: ID, ...props }), {
    wrapper,
    initialProps,
  })
  return { ...hook, client }
}

describe('useElectionPolling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('the poll interval', () => {
    it('polls every 30 s for an all-at-once vote that is running', () => {
      const { result } = setup()
      expect(intervalOf(result.current, ongoing())).toBe(30_000)
    })

    it('polls every 10 s while a question-by-question vote is live', () => {
      const { result } = setup()
      expect(intervalOf(result.current, qbq([{ status: 'ONGOING' }, { status: 'PAUSED' }]))).toBe(10_000)
    })

    it('polls every 10 s while a question-by-question vote is paused as a whole', () => {
      const { result } = setup()
      const paused = qbq([
        { status: 'RESULTS', finalResults: true, voteCount: 4 },
        { status: 'PAUSED', voteCount: 2 },
      ])
      expect(intervalOf(result.current, paused)).toBe(10_000)
    })

    it('polls every 10 s once a question-by-question vote is ready after its start', () => {
      const { result } = setup()
      expect(intervalOf(result.current, qbq([{ status: 'PAUSED' }, { status: 'PAUSED' }]))).toBe(10_000)
    })

    it('polls every 30 s before a question-by-question vote starts', () => {
      const { result } = setup()
      const upcoming = qbq([{ status: 'PAUSED' }], { startDate: new Date(NOW + MINUTE).toISOString() })
      expect(intervalOf(result.current, upcoming)).toBe(30_000)
    })

    it('polls every 30 s after the end when the results are not final yet', () => {
      const { result } = setup()
      const ended = proc([{ status: 'ENDED', voteCount: 3 }], { endDate: new Date(NOW - 10 * MINUTE).toISOString() })
      expect(intervalOf(result.current, ended)).toBe(30_000)
    })

    it('polls every 5 s inside the window after the end, then back to 30 s once it has passed', () => {
      const endDate = new Date(NOW - 30_000).toISOString()
      const { result } = setup()
      const data = proc([{ status: 'ONGOING' }], { endDate })
      expect(intervalOf(result.current, data)).toBe(5_000)

      vi.setSystemTime(NOW + 89_000)
      expect(intervalOf(result.current, data)).toBe(5_000)

      vi.setSystemTime(NOW + 90_000)
      expect(intervalOf(result.current, data)).toBe(30_000)
    })

    it('polls every 5 s in the end window for a hook mounted just after the end', () => {
      vi.setSystemTime(NOW + 10_000)
      const endDate = new Date(NOW).toISOString()
      const { result } = setup({ election: proc([{ status: 'ONGOING' }], { endDate }) })
      expect(intervalOf(result.current, proc([{ status: 'ONGOING' }], { endDate }))).toBe(5_000)
    })

    it('polls at the slow interval while the process has no data yet', () => {
      const { result } = setup()
      expect(intervalOf(result.current, undefined)).toBe(30_000)
    })

    it('honours custom intervals', () => {
      const { result } = setup({
        pollMs: 1_000,
        questionByQuestionPollMs: 2_000,
        endPollMs: 3_000,
        endWindowMs: MINUTE,
      })
      expect(intervalOf(result.current, ongoing())).toBe(1_000)
      expect(intervalOf(result.current, qbq([{ status: 'ONGOING' }]))).toBe(2_000)
      const endDate = new Date(NOW - 1_000).toISOString()
      expect(intervalOf(result.current, proc([{ status: 'ONGOING' }], { endDate }))).toBe(3_000)
    })

    it('stops polling once the vote is settled', () => {
      const { result } = setup()
      expect(intervalOf(result.current, settledProcess())).toBe(false)
      expect(intervalOf(result.current, proc([{ status: 'CANCELED' }]))).toBe(false)
    })
  })

  describe('jitter', () => {
    it('spreads every interval by the tab factor', () => {
      vi.mocked(Math.random).mockReturnValue(0)
      const low = setup()
      expect(intervalOf(low.result.current, ongoing())).toBe(24_000)
      low.unmount()

      vi.mocked(Math.random).mockReturnValue(0.999999)
      const high = setup()
      expect(intervalOf(high.result.current, ongoing())).toBe(36_000)
    })

    it('honours a custom jitter', () => {
      vi.mocked(Math.random).mockReturnValue(0)
      const { result } = setup({ jitter: 0.5 })
      expect(intervalOf(result.current, ongoing())).toBe(15_000)
    })

    it('keeps the interval positive for a jitter of 1 or more', () => {
      vi.mocked(Math.random).mockReturnValue(0)
      for (const jitter of [1, 1.5]) {
        const { result, unmount } = setup({ jitter })
        const interval = intervalOf(result.current, ongoing())
        expect(interval).toBeGreaterThan(0)
        expect(interval).toBe(3_000)
        unmount()
      }
    })

    it('treats a non-finite jitter as the default', () => {
      vi.mocked(Math.random).mockReturnValue(0)
      const { result } = setup({ jitter: Number.NaN })
      expect(intervalOf(result.current, ongoing())).toBe(24_000)
    })

    it('gives the same number for the same input', () => {
      const { result } = setup()
      expect(intervalOf(result.current, ongoing())).toBe(intervalOf(result.current, ongoing()))
    })
  })

  describe('refetch on focus and reconnect', () => {
    it('refetches on focus and reconnect while the vote can still change', () => {
      const { result } = setup()
      expect(focusOf(result.current, ongoing())).toBe('always')
      expect(
        (result.current.queryOptions.refetchOnReconnect as (query: Query) => boolean | 'always')({
          state: { data: ongoing() },
        }),
      ).toBe('always')
      expect(result.current.queryOptions.refetchIntervalInBackground).toBe(false)
    })

    it('does not refetch on focus or reconnect once settled', () => {
      const { result } = setup()
      expect(focusOf(result.current, settledProcess())).toBe(false)
      expect(
        (result.current.queryOptions.refetchOnReconnect as (query: Query) => boolean | 'always')({
          state: { data: settledProcess() },
        }),
      ).toBe(false)
    })
  })

  describe('the device clock', () => {
    it('keeps polling an unsettled vote while the device clock is past its end', () => {
      vi.setSystemTime(NOW + 5 * 60 * MINUTE)
      const { result } = setup()
      const ended = { status: 'ENDED', endedAt: new Date(NOW).toISOString(), voteCount: 0 }
      const data = qbq([ended, { status: 'PAUSED' }], { endDate: new Date(NOW + 60 * MINUTE).toISOString() })
      expect(intervalOf(result.current, data)).not.toBe(false)
    })

    it('polls a live room at 10 s on the server clock when the device is two hours behind', () => {
      vi.setSystemTime(NOW - 2 * 60 * MINUTE)
      const { result } = setup({ serverNow: NOW })
      expect(intervalOf(result.current, qbq([{ status: 'ONGOING' }]))).toBe(10_000)
    })

    it('polls a live room at 10 s on the server clock when the device is two hours ahead', () => {
      vi.setSystemTime(NOW + 2 * 60 * MINUTE)
      const { result } = setup({ serverNow: NOW })
      expect(intervalOf(result.current, qbq([{ status: 'ONGOING' }]))).toBe(10_000)
    })

    it('takes a server reading that arrives on a later render', () => {
      vi.setSystemTime(NOW - 2 * 60 * MINUTE)
      const { result, rerender } = setup({ serverNow: undefined })
      expect(intervalOf(result.current, qbq([{ status: 'ONGOING' }]))).toBe(30_000)
      rerender({ serverNow: NOW })
      expect(intervalOf(result.current, qbq([{ status: 'ONGOING' }]))).toBe(10_000)
    })

    it('behaves as without a server reading when serverNow is not a number', () => {
      vi.setSystemTime(NOW - 2 * 60 * MINUTE)
      const { result } = setup({ serverNow: Number.NaN })
      expect(intervalOf(result.current, qbq([{ status: 'ONGOING' }]))).toBe(30_000)
    })

    it('ignores a server reading within the clock tolerance', () => {
      vi.setSystemTime(NOW - MINUTE)
      const { result } = setup({ serverNow: NOW })
      const data = qbq([{ status: 'ONGOING' }], { startDate: new Date(NOW - 30_000).toISOString() })
      expect(intervalOf(result.current, data)).toBe(30_000)
    })

    it('fires the end refetch at the server end when the device is two hours behind', () => {
      vi.setSystemTime(NOW - 2 * 60 * MINUTE)
      const endDate = new Date(NOW + 30_000).toISOString()
      const { client } = setup({ serverNow: NOW, election: proc([{ status: 'ONGOING' }], { endDate }) })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(30_000))
      expect(spy).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(2_500))
      expect(spy).toHaveBeenCalledWith({ queryKey: electionQueryKeys.election(ID) })
    })
  })

  describe('the settled vote', () => {
    it('never arms the end-timer refetch', () => {
      const endDate = new Date(NOW + MINUTE).toISOString()
      const settled = proc([{ status: 'RESULTS', finalResults: true, voteCount: 3 }], { endDate })
      const { client } = setup({ election: settled })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(MINUTE + 5_000))
      expect(spy).not.toHaveBeenCalledWith({ queryKey: electionQueryKeys.election(ID) })
    })

    it('cancels an end-timer refetch already pending when the read turns settled', () => {
      const endDate = new Date(NOW + MINUTE).toISOString()
      const { client } = setup({ election: proc([{ status: 'ONGOING' }], { endDate }) })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(30_000))
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), settledProcess())
      })
      act(() => vi.advanceTimersByTime(MINUTE))
      expect(spy).not.toHaveBeenCalledWith({ queryKey: electionQueryKeys.election(ID) })
    })

    it('reads the settled state from the cache once it holds the process', () => {
      const endDate = new Date(NOW + MINUTE).toISOString()
      const { result, client } = setup({ election: proc([{ status: 'ONGOING' }], { endDate }) })
      expect(intervalOf(result.current, undefined)).toBe(30_000)
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), settledProcess())
      })
      expect(
        (result.current.queryOptions.refetchInterval as (query: Query) => number | false)({
          state: { data: client.getQueryData(electionQueryKeys.election(ID)) },
        }),
      ).toBe(false)
    })
  })

  describe('the end timer', () => {
    it('invalidates once under StrictMode', () => {
      const client = new QueryClient()
      const endDate = new Date(NOW + MINUTE).toISOString()
      client.setQueryData(electionQueryKeys.election(ID), proc([{ status: 'ONGOING' }], { endDate }))
      const spy = vi.spyOn(client, 'invalidateQueries')
      renderHook(() => useElectionPolling({ id: ID }), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <StrictMode>
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
          </StrictMode>
        ),
      })
      act(() => vi.advanceTimersByTime(MINUTE + 5_000))
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: electionQueryKeys.election(ID) })
    })

    it('still invalidates once when a read lands between the end and the spread refetch', () => {
      const endDate = new Date(NOW + MINUTE).toISOString()
      const { client } = setup({ election: proc([{ status: 'ONGOING' }], { endDate }) })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(MINUTE))
      act(() => vi.advanceTimersByTime(1_000))
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), proc([{ status: 'ONGOING' }], { endDate }))
      })
      act(() => vi.advanceTimersByTime(4_000 + MINUTE))
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: electionQueryKeys.election(ID) })
    })

    it('refetches the process once within the poll interval after the end, not before', () => {
      const endDate = new Date(NOW + MINUTE).toISOString()
      const { client } = setup({ election: proc([{ status: 'ONGOING' }], { endDate }) })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(MINUTE - 1))
      expect(spy).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(1))
      act(() => vi.advanceTimersByTime(5_000))
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: electionQueryKeys.election(ID) })
      act(() => vi.advanceTimersByTime(MINUTE))
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('does not fire at the old end once the cache moves it later, and fires at the new one', () => {
      const endDate = new Date(NOW + MINUTE).toISOString()
      const { client } = setup({ election: proc([{ status: 'ONGOING' }], { endDate }) })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(30_000))
      act(() => {
        client.setQueryData(
          electionQueryKeys.election(ID),
          proc([{ status: 'ONGOING' }], { endDate: new Date(NOW + 2 * MINUTE).toISOString() }),
        )
      })
      act(() => vi.advanceTimersByTime(30_001 + 5_000))
      expect(spy).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(MINUTE))
      act(() => vi.advanceTimersByTime(5_000))
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('fires at the instant of an end beyond the timer ceiling, re-arming along the way', () => {
      const endDate = new Date(NOW + 40 * DAY).toISOString()
      const { client } = setup({ election: proc([{ status: 'ONGOING' }], { endDate }) })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(2_147_483_647))
      expect(spy).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(40 * DAY - 2_147_483_647 - 1))
      expect(spy).not.toHaveBeenCalled()
      act(() => vi.advanceTimersByTime(1 + 5_000))
      expect(spy).toHaveBeenCalledTimes(1)
    })
  })

  describe('the settle check', () => {
    it('invalidates the results once when the read turns settled while mounted', () => {
      const { client } = setup({ election: ongoing() })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), settledProcess())
      })
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: electionQueryKeys.results(ID) })
    })

    it('does not invalidate the results when mounted already settled, under StrictMode', () => {
      const client = new QueryClient()
      client.setQueryData(electionQueryKeys.election(ID), settledProcess())
      const spy = vi.spyOn(client, 'invalidateQueries')
      renderHook(() => useElectionPolling({ id: ID }), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <StrictMode>
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
          </StrictMode>
        ),
      })
      expect(spy).not.toHaveBeenCalledWith({ queryKey: electionQueryKeys.results(ID) })
    })

    it('does not invalidate the results when mounted already settled', () => {
      const client = new QueryClient()
      client.setQueryData(electionQueryKeys.election(ID), settledProcess())
      const spy = vi.spyOn(client, 'invalidateQueries')
      renderHook(() => useElectionPolling({ id: ID }), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      })
      expect(spy).not.toHaveBeenCalled()
    })

    it('does not mistake a new id that is already settled for a settlement of the previous one', () => {
      const { client, rerender } = setup({ id: 'a', election: ongoing() })
      client.setQueryData(electionQueryKeys.election('b'), settledProcess())
      const spy = vi.spyOn(client, 'invalidateQueries')
      rerender({ id: 'b' })
      expect(spy).not.toHaveBeenCalledWith({ queryKey: electionQueryKeys.results('b') })
    })
  })

  describe('the query options identity', () => {
    it('keeps the same options object across rerenders and unrelated cache updates', () => {
      const { result, rerender, client } = setup({ election: ongoing() })
      const first = result.current
      rerender({})
      expect(result.current.queryOptions).toBe(first.queryOptions)
      act(() => {
        client.setQueryData(['unrelated'], 1)
      })
      expect(result.current.queryOptions).toBe(first.queryOptions)
      expect(result.current.resultsQueryOptions).toBe(first.resultsQueryOptions)
    })
  })

  describe('resultsQueryOptions', () => {
    const resultsOf = (polling: ElectionPolling, status: string) => {
      const query = { state: { status } }
      return {
        interval: (polling.resultsQueryOptions.refetchInterval as (query: unknown) => number | false)(query),
        focus: (polling.resultsQueryOptions.refetchOnWindowFocus as (query: unknown) => boolean | 'always')(query),
      }
    }

    it('does not poll the results by default', () => {
      const { result } = setup({ election: ongoing() })
      expect(resultsOf(result.current, 'success')).toEqual({ interval: false, focus: false })
      expect(result.current.resultsQueryOptions.refetchIntervalInBackground).toBe(false)
      const reconnect = result.current.resultsQueryOptions.refetchOnReconnect as (query: unknown) => boolean
      expect(reconnect({ state: { status: 'success' } })).toBe(false)
    })

    it('polls the results at the process cadence when asked, and stops once settled', () => {
      const { result, client } = setup({ election: ongoing(), pollResults: true })
      expect(resultsOf(result.current, 'success').interval).toBe(30_000)
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), settledProcess())
      })
      expect(resultsOf(result.current, 'success').interval).toBe(false)
    })

    it('retries a failed results read at the poll cadence once the vote is done, until one succeeds', () => {
      const { result, client } = setup({ election: ongoing() })
      expect(resultsOf(result.current, 'error')).toEqual({ interval: false, focus: false })
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), settledProcess())
      })
      expect(resultsOf(result.current, 'error')).toEqual({ interval: 30_000, focus: 'always' })
      expect(resultsOf(result.current, 'success')).toEqual({ interval: false, focus: false })
    })

    it('retries a failed results read once the vote is done, with pollResults too', () => {
      const { result, client } = setup({ election: ongoing(), pollResults: true })
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), settledProcess())
      })
      expect(resultsOf(result.current, 'error')).toEqual({ interval: 30_000, focus: 'always' })
      expect(resultsOf(result.current, 'success').interval).toBe(false)
    })

    it('keeps the results cadence for a failed read while the vote is still running', () => {
      const { result } = setup({ election: ongoing(), pollResults: true })
      expect(resultsOf(result.current, 'error')).toEqual({ interval: 30_000, focus: 'always' })
    })
  })

  describe('a process whose statuses are not all terminal', () => {
    it('keeps polling while a status reads ONGOING or PAUSED, even with endedAt and final results', () => {
      const { result } = setup()
      const ended = { endedAt: new Date(NOW - MINUTE).toISOString(), finalResults: true }
      expect(intervalOf(result.current, proc([{ status: 'ONGOING', ...ended }]))).toBe(30_000)
      expect(intervalOf(result.current, proc([{ status: 'PAUSED', ...ended }]))).toBe(30_000)
      expect(focusOf(result.current, proc([{ status: 'ONGOING', ...ended }]))).toBe('always')
    })

    it('stops once every status is RESULTS with final results', () => {
      const { result } = setup()
      const ended = { endedAt: new Date(NOW - MINUTE).toISOString(), finalResults: true }
      expect(intervalOf(result.current, proc([{ status: 'RESULTS', ...ended }]))).toBe(false)
    })

    it('does not settle the provider while a status reads ONGOING', () => {
      const { client } = setup({ election: ongoing() })
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => {
        client.setQueryData(
          electionQueryKeys.election(ID),
          proc([{ status: 'ONGOING', endedAt: new Date(NOW - MINUTE).toISOString(), finalResults: true }]),
        )
      })
      expect(spy).not.toHaveBeenCalledWith({ queryKey: electionQueryKeys.results(ID) })
    })
  })

  describe('endPassed', () => {
    const withEnd = (endDate: string | undefined, election?: VotingProcessResponse) => {
      const data = election ?? proc([{ status: 'ONGOING' }], { endDate })
      return setup({ election: data })
    }

    it('is false before the end and flips at the end instant, with no read', () => {
      const { result, client } = withEnd(new Date(NOW + MINUTE).toISOString())
      const spy = vi.spyOn(client, 'invalidateQueries')
      expect(result.current.endPassed).toBe(false)
      act(() => vi.advanceTimersByTime(MINUTE - 1))
      expect(result.current.endPassed).toBe(false)
      act(() => vi.advanceTimersByTime(1))
      expect(result.current.endPassed).toBe(true)
      expect(spy).not.toHaveBeenCalled()
    })

    it('is true when the hook mounts after the end', () => {
      vi.setSystemTime(NOW + 10_000)
      const { result } = withEnd(new Date(NOW).toISOString())
      expect(result.current.endPassed).toBe(true)
    })

    it('goes false when the end is moved later, then flips at the new end', () => {
      const { result, client } = withEnd(new Date(NOW + MINUTE).toISOString())
      act(() => vi.advanceTimersByTime(MINUTE))
      expect(result.current.endPassed).toBe(true)
      act(() => {
        client.setQueryData(
          electionQueryKeys.election(ID),
          proc([{ status: 'ONGOING' }], { endDate: new Date(NOW + 3 * MINUTE).toISOString() }),
        )
      })
      expect(result.current.endPassed).toBe(false)
      act(() => vi.advanceTimersByTime(2 * MINUTE - 1))
      expect(result.current.endPassed).toBe(false)
      act(() => vi.advanceTimersByTime(1))
      expect(result.current.endPassed).toBe(true)
    })

    it('stays true when a refetch brings the same end', () => {
      const endDate = new Date(NOW + MINUTE).toISOString()
      const { result, client } = withEnd(endDate)
      act(() => vi.advanceTimersByTime(MINUTE))
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), proc([{ status: 'ONGOING' }], { endDate }))
      })
      expect(result.current.endPassed).toBe(true)
    })

    it('is false without an end date, however long the clock runs', () => {
      const { result } = withEnd(undefined)
      act(() => vi.advanceTimersByTime(40 * DAY))
      expect(result.current.endPassed).toBe(false)
    })

    it('flips at the end on the server timeline when the device is two hours behind', () => {
      vi.setSystemTime(NOW - 2 * 60 * MINUTE)
      const endDate = new Date(NOW + 30_000).toISOString()
      const { result } = setup({ serverNow: NOW, election: proc([{ status: 'ONGOING' }], { endDate }) })
      act(() => vi.advanceTimersByTime(29_999))
      expect(result.current.endPassed).toBe(false)
      act(() => vi.advanceTimersByTime(1))
      expect(result.current.endPassed).toBe(true)
    })

    it('may flip on a wrong device clock without serverNow, but polling continues', () => {
      vi.setSystemTime(NOW + 5 * 60 * MINUTE)
      const { result } = setup({
        election: qbq([{ status: 'PAUSED' }], { endDate: new Date(NOW + 60 * MINUTE).toISOString() }),
      })
      expect(result.current.endPassed).toBe(true)
      expect(intervalOf(result.current, qbq([{ status: 'PAUSED' }]))).not.toBe(false)
    })

    it('leaves exactly one spread refetch after the flip', () => {
      const { client } = withEnd(new Date(NOW + MINUTE).toISOString())
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(MINUTE))
      act(() => vi.advanceTimersByTime(5_000))
      act(() => vi.advanceTimersByTime(MINUTE))
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: electionQueryKeys.election(ID) })
    })

    it('flips after the end when every question is canceled before it, and does not refetch', () => {
      const endDate = new Date(NOW + MINUTE).toISOString()
      const { result, client } = withEnd(endDate, proc([{ status: 'ONGOING' }], { endDate }))
      const spy = vi.spyOn(client, 'invalidateQueries')
      act(() => vi.advanceTimersByTime(30_000))
      act(() => {
        client.setQueryData(electionQueryKeys.election(ID), proc([{ status: 'CANCELED' }], { endDate }))
      })
      act(() => vi.advanceTimersByTime(30_000))
      expect(result.current.endPassed).toBe(true)
      act(() => vi.advanceTimersByTime(MINUTE))
      expect(spy).not.toHaveBeenCalledWith({ queryKey: electionQueryKeys.election(ID) })
    })

    it('keeps the options identity across the flip', () => {
      const { result } = withEnd(new Date(NOW + MINUTE).toISOString())
      const { queryOptions, resultsQueryOptions } = result.current
      act(() => vi.advanceTimersByTime(MINUTE))
      expect(result.current.endPassed).toBe(true)
      expect(result.current.queryOptions).toBe(queryOptions)
      expect(result.current.resultsQueryOptions).toBe(resultsQueryOptions)
    })

    it('renders false on the server, and hydrating past the end gives no mismatch', async () => {
      vi.setSystemTime(NOW + 10 * MINUTE)
      const endDate = new Date(NOW + MINUTE).toISOString()
      const client = new QueryClient()
      client.setQueryData(electionQueryKeys.election(ID), proc([{ status: 'ONGOING' }], { endDate }))
      const Flag = () => <span>{String(useElectionPolling({ id: ID }).endPassed)}</span>
      const tree = (
        <QueryClientProvider client={client}>
          <Flag />
        </QueryClientProvider>
      )
      const html = renderToString(tree)
      expect(html).toContain('>false<')

      const container = document.createElement('div')
      container.innerHTML = html
      document.body.appendChild(container)
      const recoverable: unknown[] = []
      await act(async () => {
        hydrateRoot(container, tree, { onRecoverableError: (error) => recoverable.push(error) })
      })
      expect(recoverable).toEqual([])
      expect(container.textContent).toBe('true')
      container.remove()
    })
  })
})
