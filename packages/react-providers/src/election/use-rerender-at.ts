import { isBeforeStart } from '@vocdoni/api-client'
import { useEffect, useState } from 'react'

/** `setTimeout`'s ceiling (2^31 − 1 ms ≈ 24.8 days); a longer delay overflows and fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647

/**
 * Re-renders the caller at the instant `at` while it is still ahead of `now`, so a time-derived value
 * flips on an idle page. `now` is the caller's own clock read, kept as one read so the caller's gate and value agree.
 */
export function useRerenderAt(at: string | null | undefined, now: Date): void {
  const [tick, setTick] = useState(0)
  const pending = isBeforeStart(at, now)

  useEffect(() => {
    if (!pending || !at) return
    const remaining = new Date(at).getTime() - Date.now()
    // Clamped at 0 so an instant that elapsed between render and commit fires at once; capped at the
    // ceiling so a far-off instant re-arms on the re-render.
    const timer = setTimeout(() => setTick((t) => t + 1), Math.max(0, Math.min(remaining, MAX_TIMEOUT_MS)))
    return () => clearTimeout(timer)
  }, [pending, at, tick])
}
