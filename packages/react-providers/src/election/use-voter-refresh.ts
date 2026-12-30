import { focusManager, onlineManager } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { checkRetryDelay, jitterFactor, shouldRetryCheck } from './voter-check'

export interface VoterRefreshOptions {
  /** Whether the session is connected and its process is loaded. */
  enabled: boolean
  /** Changes with the session and process: a change drops the failures and any pending retry. */
  scope: string
  /** A read-only check. Resolves false when superseded; rejects with the check's error. */
  read: () => Promise<boolean>
}

export interface VoterRefresh {
  /** Reads once more; joins a read in flight and runs once more after it. No-op when not enabled. */
  refresh: () => void
  /** Records a failed check and arms a retry, unless the error says not to retry. */
  failed: (error: unknown) => void
  /** Records an applied check: cancels a pending retry and resets the backoff. */
  succeeded: () => void
}

function createVoterRefresh(read: () => Promise<boolean>, factor: number) {
  let active = false
  // Bumped on every start and stop: a read of an earlier scope must not block or settle this one.
  let generation = 0
  let reading = false
  let again = false
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribes: (() => void)[] = []

  function clearTimer() {
    clearTimeout(timer)
    timer = undefined
  }

  async function run(): Promise<void> {
    const owner = generation
    reading = true
    let settledNothing = false
    try {
      settledNothing = !(await read())
    } catch (error) {
      if (owner === generation) failed(error)
    } finally {
      if (owner === generation) {
        reading = false
        if (again) {
          again = false
          void run()
        } else if (settledNothing && timer === undefined) {
          // A read dropped by a cast or a supersession must run again, without counting a failure.
          arm(checkRetryDelay(1, factor))
        }
      }
    }
  }

  // Focus, reconnect and the retry timer join a read in flight rather than queue another.
  function trigger() {
    if (!reading) void run()
  }

  function refresh() {
    if (!active) return
    if (reading) again = true
    else void run()
  }

  function arm(delay: number) {
    clearTimer()
    timer = setTimeout(() => {
      timer = undefined
      // Hidden or offline: the focus or reconnect listener starts the read instead.
      if (focusManager.isFocused() && onlineManager.isOnline()) trigger()
    }, delay)
  }

  function failed(error: unknown) {
    if (!active) return
    clearTimer()
    if (!shouldRetryCheck(error)) return
    failures += 1
    const retryAfterMs = (error as { retryAfterMs?: number } | null)?.retryAfterMs ?? 0
    arm(Math.max(checkRetryDelay(failures, factor), retryAfterMs))
  }

  function succeeded() {
    clearTimer()
    failures = 0
  }

  function start() {
    active = true
    generation++
    reading = false
    again = false
    unsubscribes = [
      focusManager.subscribe((focused) => {
        if (focused) trigger()
      }),
      onlineManager.subscribe((online) => {
        if (online) trigger()
      }),
    ]
  }

  function stop() {
    active = false
    generation++
    reading = false
    again = false
    clearTimer()
    failures = 0
    for (const unsubscribe of unsubscribes) unsubscribe()
    unsubscribes = []
  }

  return { refresh, failed, succeeded, start, stop }
}

/**
 * Keeps a voter check fresh without ever re-sending stored votes: a manual refresh,
 * focus, reconnect, and a backoff retry after a failed check.
 */
export function useVoterRefresh({ enabled, scope, read }: VoterRefreshOptions): VoterRefresh {
  const readRef = useRef(read)
  readRef.current = read
  // Per tab, so that the tabs of one voter do not retry in step.
  const [factor] = useState(() => jitterFactor(Math.random()))
  const [refresher] = useState(() => createVoterRefresh(() => readRef.current(), factor))

  useEffect(() => {
    if (!enabled) return
    refresher.start()
    return () => refresher.stop()
  }, [refresher, enabled, scope])

  const { refresh, failed, succeeded } = refresher
  return { refresh, failed, succeeded }
}
