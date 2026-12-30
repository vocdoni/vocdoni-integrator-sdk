import { act, renderHook } from '@testing-library/react'
import { focusManager, onlineManager } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useVoterRefresh } from './use-voter-refresh'

type Props = { enabled: boolean; scope: string; read: () => Promise<boolean> }

const failure = (status: number, retryAfterMs?: number) =>
  Object.assign(new Error(`HTTP ${status}`), { status, retryAfterMs })

const deferred = () => {
  let resolve!: (applied: boolean) => void
  const promise = new Promise<boolean>((done) => (resolve = done))
  return { promise, resolve }
}

const settle = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

const setup = (read: Props['read'], over: Partial<Props> = {}) =>
  renderHook((props: Props) => useVoterRefresh(props), { initialProps: { enabled: true, scope: 'a', read, ...over } })

beforeEach(() => {
  vi.useFakeTimers()
  // A jitter factor of exactly 1, so the delays are the app's numbers.
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  focusManager.setFocused(undefined)
  onlineManager.setOnline(true)
})

describe('useVoterRefresh', () => {
  it('retries a failed check at 5 s doubling to 60 s', async () => {
    const read = vi.fn().mockRejectedValue(failure(500))
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    expect(read).toHaveBeenCalledTimes(1)

    for (const [delay, calls] of [
      [5_000, 2],
      [10_000, 3],
      [20_000, 4],
      [40_000, 5],
      [60_000, 6],
      [60_000, 7],
    ] as const) {
      await settle(delay - 1)
      expect(read).toHaveBeenCalledTimes(calls - 1)
      await settle(1)
      expect(read).toHaveBeenCalledTimes(calls)
    }
  })

  it('backs off again after a second failure, then stops after a success', async () => {
    const read = vi.fn().mockRejectedValueOnce(failure(500)).mockRejectedValueOnce(failure(500)).mockResolvedValue(true)
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    await settle(5_000)
    expect(read).toHaveBeenCalledTimes(2)
    await settle(10_000)
    expect(read).toHaveBeenCalledTimes(3)
    await settle(60_000)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it.each([401, 403, 404, 422])('arms no retry after a %s', async (status) => {
    const read = vi.fn().mockRejectedValue(failure(status))
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    expect(vi.getTimerCount()).toBe(0)
    await settle(120_000)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['408', failure(408)],
    ['429', failure(429)],
    ['500', failure(500)],
    ['a network error', new TypeError('fetch failed')],
  ])('retries after %s', async (_, error) => {
    const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(true)
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    await settle(5_000)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('waits for Retry-After when it is longer than the backoff', async () => {
    const read = vi.fn().mockRejectedValueOnce(failure(503, 30_000)).mockResolvedValue(true)
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    await settle(29_999)
    expect(read).toHaveBeenCalledTimes(1)
    await settle(1)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('starts no read from a timer while hidden, and focus starts one', async () => {
    const read = vi.fn().mockRejectedValueOnce(failure(500)).mockResolvedValue(true)
    const { result } = setup(read)
    focusManager.setFocused(false)
    await act(async () => result.current.refresh())
    await settle(5_000)
    expect(read).toHaveBeenCalledTimes(1)

    act(() => focusManager.setFocused(true))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('starts no read from a timer while offline, and reconnecting starts one', async () => {
    const read = vi.fn().mockRejectedValueOnce(failure(500)).mockResolvedValue(true)
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    act(() => onlineManager.setOnline(false))
    await settle(5_000)
    expect(read).toHaveBeenCalledTimes(1)

    act(() => onlineManager.setOnline(true))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('joins a read in flight: focus, reconnect and the timer make no extra read', async () => {
    const pending = deferred()
    const read = vi.fn().mockRejectedValueOnce(failure(500)).mockReturnValueOnce(pending.promise)
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    await settle(5_000)
    expect(read).toHaveBeenCalledTimes(2)

    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
    })
    expect(read).toHaveBeenCalledTimes(2)

    await act(async () => pending.resolve(true))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('runs one more read after an explicit refresh that joins a read in flight', async () => {
    const first = deferred()
    const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(true)
    const { result } = setup(read)
    act(() => {
      result.current.refresh()
      result.current.refresh()
    })
    expect(read).toHaveBeenCalledTimes(1)

    await act(async () => first.resolve(true))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does nothing when not enabled', async () => {
    const read = vi.fn().mockResolvedValue(true)
    const { result } = setup(read, { enabled: false })
    await act(async () => result.current.refresh())
    expect(read).not.toHaveBeenCalled()
  })

  it('succeeded() cancels a pending retry', async () => {
    const read = vi.fn().mockRejectedValue(failure(500))
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    act(() => result.current.succeeded())
    await settle(60_000)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a scope change', (props: Props): Props => ({ ...props, scope: 'b' })],
    ['enabled going false', (props: Props): Props => ({ ...props, enabled: false })],
  ])('%s leaves no timer and starts no later read', async (_, change) => {
    const read: Props['read'] = vi.fn().mockRejectedValue(failure(500))
    const { result, rerender } = renderHook((props: Props) => useVoterRefresh(props), {
      initialProps: { enabled: true, scope: 'a', read },
    })
    await act(async () => result.current.refresh())
    expect(vi.getTimerCount()).toBe(1)

    rerender(change({ enabled: true, scope: 'a', read }))
    expect(vi.getTimerCount()).toBe(0)
    await settle(120_000)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('unmount leaves no timer and starts no later read', async () => {
    const read = vi.fn().mockRejectedValue(failure(500))
    const { result, unmount } = setup(read)
    await act(async () => result.current.refresh())
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    await settle(120_000)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['refresh()', (refresh: () => void) => act(() => refresh())],
    [
      'focus',
      () =>
        act(() => {
          focusManager.setFocused(false)
          focusManager.setFocused(true)
        }),
    ],
    [
      'reconnect',
      () =>
        act(() => {
          onlineManager.setOnline(false)
          onlineManager.setOnline(true)
        }),
    ],
  ])('a read of the old scope in flight does not swallow a %s in the new scope', async (_, trigger) => {
    const old = deferred()
    const readOld = vi.fn().mockReturnValueOnce(old.promise)
    const readNew = vi.fn().mockResolvedValue(true)
    const { result, rerender } = renderHook((props: Props) => useVoterRefresh(props), {
      initialProps: { enabled: true, scope: 'a', read: readOld },
    })
    await act(async () => result.current.refresh())
    expect(readOld).toHaveBeenCalledTimes(1)

    rerender({ enabled: true, scope: 'b', read: readNew })
    trigger(result.current.refresh)
    expect(readNew).toHaveBeenCalledTimes(1)

    await act(async () => old.resolve(true))
    expect(readNew).toHaveBeenCalledTimes(1)
  })

  it('a read that settles nothing runs again at the base delay, without counting a failure', async () => {
    const read = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    expect(read).toHaveBeenCalledTimes(1)
    await settle(4_999)
    expect(read).toHaveBeenCalledTimes(1)
    await settle(1)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('a retry is not lost when its timer fires during a read that is then superseded', async () => {
    const superseded = deferred()
    const read = vi.fn().mockReturnValueOnce(superseded.promise).mockResolvedValue(true)
    const { result } = setup(read)
    await act(async () => result.current.refresh())
    act(() => result.current.failed(failure(500)))
    await settle(5_000)
    expect(read).toHaveBeenCalledTimes(1)

    await act(async () => superseded.resolve(false))
    await settle(5_000)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('stopping clears the re-run left by a read that settled nothing', async () => {
    const read = vi.fn().mockResolvedValue(false)
    const { result, rerender } = renderHook((props: Props) => useVoterRefresh(props), {
      initialProps: { enabled: true, scope: 'a', read },
    })
    await act(async () => result.current.refresh())
    expect(vi.getTimerCount()).toBe(1)

    rerender({ enabled: false, scope: 'a', read })
    expect(vi.getTimerCount()).toBe(0)
    await settle(60_000)
    expect(read).toHaveBeenCalledTimes(1)
  })
})
