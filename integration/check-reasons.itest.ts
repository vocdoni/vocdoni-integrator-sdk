import type { ProcessCheckResponse } from '@vocdoni/api-types'
import { afterAll, describe, expect, it } from 'vitest'
import { makeAdminClient, makeClient, apiKey } from './helpers'

// Once the process is past its end (EndDate + 1 min grace), the voter's question reads
// canVote false, closed. A question the voter is not in keeps not_eligible, before and after the end.
const suite = apiKey ? describe : describe.skip

const VOTERS = ['1', '2']
const WINDOW_MS = 3 * 60_000
// The backend's end grace (TakesVotes); closed only appears after it.
const END_GRACE_MS = 60_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

suite('voter check reasons around the end (live)', () => {
  let managedOrg = ''

  afterAll(async () => {
    if (!managedOrg) return
    // Best effort: the org is disposable, so a failed cleanup must not fail the run.
    await makeAdminClient()
      .organizations.deleteManaged(managedOrg)
      .catch(() => undefined)
  })

  it(
    'reports not_eligible on a question the voter is not in, before and after the end, and closed on the other once the process ends',
    async () => {
      const admin = makeAdminClient()
      const voterClient = makeClient()
      const step = (msg: string) => console.info(`[check-reasons] ${msg}`)

      const org = await admin.organizations.createManaged({
        name: `check-reasons-${Date.now()}`,
        type: 'company',
      })
      const orgAddress = org.address
      managedOrg = orgAddress
      expect(orgAddress, 'managed org has no address').toBeTruthy()

      const added = await admin.organizations.addMembers(
        orgAddress,
        VOTERS.map((memberNumber) => ({ memberNumber })),
      )
      if (added.jobId) {
        await admin.jobs.waitFor(added.jobId, {
          timeoutMs: 120000,
          intervalMs: 2000,
          expectType: 'org_members',
        })
      }
      const groups = await admin.organizations.listGroups(orgAddress)
      const groupId = groups.groups[0].id
      // The per-question restriction takes member ids, not member numbers.
      const members = await admin.organizations.listMembers(orgAddress)
      const otherId = members.members.find((m) => m.memberNumber === VOTERS[1])?.id
      expect(otherId, 'second member has no id').toBeTruthy()

      const endDate = new Date(Date.now() + WINDOW_MS).toISOString()
      const draftId = await admin.elections.create({
        orgAddress,
        census: { authFields: ['memberNumber'], groupId },
        title: 'check reasons',
        endDate,
        questions: [
          {
            title: 'Everyone',
            choices: [
              { title: 'No', value: 0 },
              { title: 'Yes', value: 1 },
            ],
            type: 'singlechoice',
          },
          {
            title: 'Restricted',
            choices: [
              { title: 'No', value: 0 },
              { title: 'Yes', value: 1 },
            ],
            type: 'singlechoice',
            census: { memberIds: [otherId!] },
          },
        ],
      })
      await admin.elections.publishAndWait(draftId, { timeoutMs: 180000, intervalMs: 2000 })

      const info = await admin.elections.get(draftId)
      expect(info.questions.length, 'process does not have two questions').toBe(2)
      const [everyoneQ, restrictedQ] = info.questions

      const auth = await voterClient.elections.authStep0(draftId, { memberNumber: VOTERS[0] })
      expect(auth.authToken, 'auth failed').toBeTruthy()
      const authToken = auth.authToken!

      // Polls the check until `settled` holds or two minutes pass; a failed call is retried.
      const pollCheck = async (settled: (res: ProcessCheckResponse) => boolean) => {
        const deadline = Date.now() + 120000
        let last: ProcessCheckResponse | undefined
        let lastError: unknown
        while (Date.now() < deadline) {
          try {
            last = await voterClient.elections.check(draftId, { authToken })
            lastError = undefined
            if (settled(last)) return last
          } catch (err) {
            lastError = err
          }
          await sleep(3000)
        }
        if (last) return last
        throw lastError
      }
      const statusOf = (res: ProcessCheckResponse, questionId: string) => {
        const s = res.questions.find((q) => q.questionId === questionId)
        expect(s, `check misses question ${questionId}`).toBeTruthy()
        return s!
      }

      // 1. While running: the voter is in the first question only. A slow publish must not
      // eat the window, or the check below would fail as if the contract had broken.
      expect(Date.now(), 'publish took the whole window; the end passed before the first check').toBeLessThan(
        Date.parse(endDate),
      )
      const running = await pollCheck((res) => statusOf(res, everyoneQ.id).canVote === true)
      const open = statusOf(running, everyoneQ.id)
      expect(open.canVote, 'voter not eligible for the unrestricted question').toBe(true)
      expect(open.votableNow, 'unrestricted question not votable while running').toBe(true)
      expect(open.reason, 'votable question carries a reason').toBeUndefined()
      const notIn = statusOf(running, restrictedQ.id)
      expect(notIn.canVote, 'voter eligible for the restricted question').toBe(false)
      expect(notIn.reason, 'restricted question has the wrong reason while running').toBe('not_eligible')
      step('1. running: unrestricted canVote, restricted not_eligible')

      // 2. After the end and its grace, the eligible question reads closed; the restricted one keeps not_eligible.
      const untilClosed = Date.parse(endDate) + END_GRACE_MS - Date.now() + 5000
      if (untilClosed > 0) await sleep(untilClosed)
      const ended = await pollCheck((res) => {
        const s = statusOf(res, everyoneQ.id)
        return s.canVote === false && s.reason === 'closed'
      })
      const endedOpen = statusOf(ended, everyoneQ.id)
      expect(endedOpen.canVote, 'ended process still lets the voter in').toBe(false)
      expect(endedOpen.votableNow, 'ended question still votable').toBe(false)
      expect(endedOpen.reason, 'ended question has the wrong reason').toBe('closed')
      const endedNotIn = statusOf(ended, restrictedQ.id)
      expect(endedNotIn.canVote, 'restricted question can be voted after the end').toBe(false)
      expect(endedNotIn.reason, 'restricted question lost not_eligible after the end').toBe('not_eligible')
      expect(endedNotIn.votableNow, 'restricted question votable after the end').toBe(false)
      step('2. after the end: eligible question reads closed, restricted keeps not_eligible')
    },
    // Publish (<= 180 s), the window (3 min), the grace and polls (<= 2 min): ~10 min worst case.
    900000,
  )
})
