// Certificate dialogs open per process, so a paired CspAuth can tell that one was open when the voter connected.
const holders = new Map<string, number>()

/** Marks a certificate dialog of a process open, until the returned function is called. */
export const holdCertDialog = (processId: string) => {
  holders.set(processId, (holders.get(processId) ?? 0) + 1)
  return () => {
    const left = (holders.get(processId) ?? 1) - 1
    if (left > 0) holders.set(processId, left)
    else holders.delete(processId)
  }
}

/** Whether a certificate dialog of the process is open now. */
export const isCertDialogOpen = (processId?: string) => !!processId && holders.has(processId)
