import type { QuestionStatus, VotingProcessResponse } from '@vocdoni/api-types'
import { computeProcessStatus } from '@vocdoni/api-client'
import { useRerenderAt } from './use-rerender-at'

/**
 * Process status honouring the scheduled start: a live question reads as
 * `UPCOMING` until `startDate` passes. Nothing on the wire changes then, so a
 * refetch would never flip it — a timer re-renders at the start instant.
 */
export function useProcessStatus(election: VotingProcessResponse | null | undefined): QuestionStatus | null {
  const startDate = election?.startDate
  // One clock read for both, so the gate and the status can never disagree and
  // leave a process stranded on `UPCOMING` with no timer armed.
  const now = new Date()
  useRerenderAt(startDate, now)

  return election ? computeProcessStatus(election.questions, { startDate, now }) : null
}
