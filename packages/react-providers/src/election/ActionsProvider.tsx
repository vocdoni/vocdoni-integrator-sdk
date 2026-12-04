import { useMutation } from '@tanstack/react-query'
import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react'
import { useClient } from '../client/ClientProvider'
import { useElection } from './ElectionProvider'

export interface ActionsContextValue {
  pause(): Promise<void>
  resume(): Promise<void>
  end(): Promise<void>
  cancel(): Promise<void>
  loading: boolean
  error: Error | null
}

export interface ActionsProviderProps {
  children: ReactNode
}

const ActionsContext = createContext<ActionsContextValue | undefined>(undefined)

export function ActionsProvider({ children }: ActionsProviderProps) {
  const { client } = useClient()
  const { election } = useElection()
  // Stops a pending status wait (up to 35 min of polling) on unmount or when the election changes.
  const abort = useRef(new AbortController())
  useEffect(() => {
    const controller = new AbortController()
    abort.current = controller
    return () => controller.abort()
  }, [election?.id])

  const mutation = useMutation<void, Error, 'ready' | 'paused' | 'ended' | 'canceled'>({
    mutationFn: async (status) => {
      if (!election) throw new Error('Election not loaded')
      const { signal } = abort.current
      const { jobId } = await client.elections.bulkSetQuestionStatus(election.id, {
        status,
        questions: election.questions.map((q) => ({ id: q.id })),
      })
      // A status change can stay pending ~15 min when the chain drops its tx, ~30 while the
      // organization recovers a dropped publish tx.
      await client.jobs.waitFor(jobId, { timeoutMs: 35 * 60_000, signal })
    },
  })

  const pause = useCallback(() => mutation.mutateAsync('paused'), [mutation])
  const resume = useCallback(() => mutation.mutateAsync('ready'), [mutation])
  const end = useCallback(() => mutation.mutateAsync('ended'), [mutation])
  const cancel = useCallback(() => mutation.mutateAsync('canceled'), [mutation])

  const value: ActionsContextValue = {
    pause,
    resume,
    end,
    cancel,
    loading: mutation.isPending,
    error: mutation.error,
  }

  return <ActionsContext.Provider value={value}>{children}</ActionsContext.Provider>
}

export function useActions(): ActionsContextValue {
  const ctx = useContext(ActionsContext)
  if (!ctx) {
    throw new Error(
      'useActions() must be used inside <ActionsProvider> (which itself must be inside <ElectionProvider>). ' +
        'Make sure the component is wrapped correctly.',
    )
  }
  return ctx
}
