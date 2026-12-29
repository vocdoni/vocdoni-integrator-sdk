import { useQueryClient } from '@tanstack/react-query'
import {
  deriveVoteState,
  isBeforeStart,
  isQuestionByQuestion,
  isSettledProcess,
  isTerminalQuestion,
  resolveEndDate,
} from '@vocdoni/api-client'
import type { VotingProcessResponse } from '@vocdoni/api-types'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  electionQueryKeys,
  type ElectionQueryOptions,
  type ElectionResultsQueryOptions,
} from './ElectionProvider'

/** `setTimeout`'s ceiling (2^31 − 1 ms ≈ 24.8 days); a longer delay overflows and fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647

type PollingKeys = 'refetchInterval' | 'refetchIntervalInBackground' | 'refetchOnWindowFocus' | 'refetchOnReconnect'

export interface UseElectionPollingOptions {
  /** Election id. Falls back to `election.id`, as the provider does. */
  id?: string
  /** The prefetched election given to `ElectionProvider`, read until the cache holds one. */
  election?: VotingProcessResponse
  /** Poll interval while nothing is about to change. Default 30 000 ms. */
  pollMs?: number
  /** Poll interval while a question-by-question vote is live. Default 10 000 ms. */
  questionByQuestionPollMs?: number
  /** Poll interval inside the window after the scheduled end. Default 5 000 ms. */
  endPollMs?: number
  /** How long after the scheduled end the fast poll lasts. Default 120 000 ms. */
  endWindowMs?: number
  /**
   * Share by which each tab spreads its intervals, drawn once per tab. Clamped to 0..0.9;
   * a non-finite value means the default. Default 0.2.
   */
  jitter?: number
  /**
   * Poll the results read too. Off by default: the process read carries the
   * figures. Turn it on when rendering `ElectionResults` live.
   */
  pollResults?: boolean
  /**
   * The server's clock (ms epoch) for a device whose clock is off. Read it fresh when the hook mounts: an old reading
   * counts its age as clock error, delaying the cadence and the end read. It never shifts settlement.
   */
  serverNow?: number
  /** How far the device clock may drift from `serverNow` before it is not trusted. Default 120 000 ms. */
  clockToleranceMs?: number
}

/** The options to spread into `ElectionProvider`, as `queryOptions` and `resultsQueryOptions`. */
export interface ElectionPolling {
  queryOptions: Required<Pick<ElectionQueryOptions, PollingKeys>>
  resultsQueryOptions: Required<Pick<ElectionResultsQueryOptions, PollingKeys>>
  /**
   * True once the end the process read holds has passed, on the device clock as `serverNow` corrects it. It flips at
   * that instant without a read. It follows a clock, so it never decides settlement or polling.
   */
  endPassed: boolean
}

/** The offset from the device clock to the server's, or 0 while the device clock is within tolerance. */
const clockOffset = (serverNow: number | undefined, tolerance: number): number =>
  serverNow === undefined || !Number.isFinite(serverNow) || Math.abs(Date.now() - serverNow) <= tolerance
    ? 0
    : serverNow - Date.now()

// Keeps the interval above zero: react-query reads a zero or negative one as no polling at all.
const MAX_JITTER = 0.9

// A paused room polls fast too, so voters get their ballot back within seconds of a resume.
const isLiveRoom = (process: VotingProcessResponse | undefined, now: Date): boolean => {
  if (!process || !isQuestionByQuestion(process) || isBeforeStart(process.startDate, now)) return false
  const state = deriveVoteState(process, now)
  return state === 'live' || state === 'paused' || state === 'ready'
}

// Settled, and every stored status terminal: the read can carry endedAt and final results while a status still reads
// ONGOING or PAUSED, and stopping there would leave the provider showing an open ballot.
const isDone = (process: VotingProcessResponse | undefined): boolean =>
  !!process && isSettledProcess(process) && process.questions.every(isTerminalQuestion)

// 'always' while the vote can still change, so a focus after a fresh read still refetches.
const refetchOnReturn = (process: VotingProcessResponse | undefined) => (isDone(process) ? false : ('always' as const))

/**
 * Polling options for `ElectionProvider`: slow by default, faster while a question-by-question vote is
 * live, fastest just after the scheduled end, none once settled. Decided from the process read alone, so
 * a wrong device clock cannot stop it early.
 */
export function useElectionPolling({
  id,
  election,
  pollMs = 30_000,
  questionByQuestionPollMs = 10_000,
  endPollMs = 5_000,
  endWindowMs = 120_000,
  jitter = 0.2,
  pollResults = false,
  serverNow,
  clockToleranceMs = 120_000,
}: UseElectionPollingOptions): ElectionPolling {
  const queryClient = useQueryClient()
  const electionId = id ?? election?.id
  const [random] = useState(() => Math.random())
  const spread = Number.isFinite(jitter) ? Math.min(Math.max(jitter, 0), MAX_JITTER) : 0.2
  const factor = 1 + (random * 2 - 1) * spread

  const [clock, setClock] = useState(() => ({ serverNow, offset: clockOffset(serverNow, clockToleranceMs) }))
  // Worked out once per server reading: a render-time offset would drift with the device clock.
  if (!Object.is(clock.serverNow, serverNow)) setClock({ serverNow, offset: clockOffset(serverNow, clockToleranceMs) })
  const { offset } = clock
  const now = useCallback(() => Date.now() + offset, [offset])

  const cachedProcess = useCallback(
    () =>
      electionId ? queryClient.getQueryData<VotingProcessResponse>(electionQueryKeys.election(electionId)) : undefined,
    [queryClient, electionId],
  )
  // Primitives only, so unrelated cache events do not re-render the caller.
  const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient])
  const end = useSyncExternalStore(
    subscribe,
    () => resolveEndDate(cachedProcess() ?? election)?.getTime(),
    () => undefined,
  )
  const settled = useSyncExternalStore(
    subscribe,
    () => isDone(cachedProcess() ?? election),
    () => false,
  )

  // Derived from the clock, not stored: the re-render at the end instant (below) is what flips it. The server snapshot
  // is false, so hydrating past the end cannot mismatch the server's markup.
  const endPassed = useSyncExternalStore(
    subscribe,
    () => end !== undefined && now() >= end,
    () => false,
  )
  // Its own timer, not `tick`: re-arming the refetch timer would also clear a spread refetch already pending.
  const [passTick, setPassTick] = useState(0)
  useEffect(() => {
    if (end === undefined || endPassed) return
    // Clamped at 0 so an end that passed between render and commit still flips; capped at the ceiling so a far-off
    // one re-arms on the re-render.
    const timer = setTimeout(() => setPassTick((t) => t + 1), Math.max(0, Math.min(end - now(), MAX_TIMEOUT_MS)))
    return () => clearTimeout(timer)
  }, [end, endPassed, now, passTick])

  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!electionId || end === undefined || settled) return
    const remaining = end - now()
    if (remaining <= 0) return
    let spread: ReturnType<typeof setTimeout> | undefined
    // Fires at the end instant, or re-arms itself when a far-off end is past the timer's ceiling.
    const timer = setTimeout(() => {
      if (now() < end) {
        setTick((t) => t + 1)
        return
      }
      // Every open tab reaches the end together, so the read is spread over one fast-poll interval.
      spread = setTimeout(
        () => void queryClient.invalidateQueries({ queryKey: electionQueryKeys.election(electionId) }),
        Math.random() * endPollMs,
      )
    }, Math.min(remaining, MAX_TIMEOUT_MS))
    return () => {
      clearTimeout(timer)
      clearTimeout(spread)
    }
  }, [end, electionId, endPollMs, now, settled, tick, queryClient])

  // Unpolled results are read once, so the tally is read again when the vote settles; a polled one
  // stops at settlement and needs the last read.
  const settledRef = useRef({ id: electionId, settled })
  useEffect(() => {
    const previous = settledRef.current
    settledRef.current = { id: electionId, settled }
    if (electionId && settled && !previous.settled && previous.id === electionId) {
      void queryClient.invalidateQueries({ queryKey: electionQueryKeys.results(electionId) })
    }
  }, [electionId, settled, queryClient])

  const options = useMemo<Omit<ElectionPolling, 'endPassed'>>(() => {
    const intervalFor = (process: VotingProcessResponse | undefined): number | false => {
      if (isDone(process)) return false
      const at = now()
      const processEnd = resolveEndDate(process)?.getTime()
      const fast = processEnd !== undefined && at >= processEnd && at < processEnd + endWindowMs
      const base = fast ? endPollMs : isLiveRoom(process, new Date(at)) ? questionByQuestionPollMs : pollMs
      return Math.round(base * factor)
    }
    // A results read that failed after its retries once the vote is done would never be read again: retry it at the
    // plain poll cadence until one succeeds.
    const failedAfterDone = (query: { state: { status: string } }) =>
      isDone(cachedProcess()) && query.state.status === 'error'
    const retryMs = Math.round(pollMs * factor)
    const resultsReturn = (query: { state: { status: string } }) =>
      failedAfterDone(query) ? ('always' as const) : pollResults && refetchOnReturn(cachedProcess())

    return {
      queryOptions: {
        refetchInterval: (query) => intervalFor(query.state.data as VotingProcessResponse | undefined),
        refetchIntervalInBackground: false,
        refetchOnWindowFocus: (query) => refetchOnReturn(query.state.data as VotingProcessResponse | undefined),
        refetchOnReconnect: (query) => refetchOnReturn(query.state.data as VotingProcessResponse | undefined),
      },
      resultsQueryOptions: {
        refetchInterval: (query) =>
          failedAfterDone(query) ? retryMs : pollResults ? intervalFor(cachedProcess()) : false,
        refetchIntervalInBackground: false,
        refetchOnWindowFocus: (query) => resultsReturn(query),
        refetchOnReconnect: (query) => resultsReturn(query),
      },
    }
  }, [cachedProcess, endPollMs, endWindowMs, factor, now, pollMs, pollResults, questionByQuestionPollMs])

  return { ...options, endPassed }
}
