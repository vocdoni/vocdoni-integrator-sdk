import type { ProcessCheckResponse } from '@vocdoni/api-types'
import { describe, expect, it } from 'vitest'
import { EphemeralSigner, VotingClient } from '@vocdoni/api-voting'
import { encodeQuestionBallot } from '@vocdoni/ballot'
import { apiKey, makeAdminClient, makeClient } from './helpers'

// The backend contract behind vote()'s pre-check: POST /check reports votableNow
// and reason per question, and sign-batch is authorized as a unit. One batch
// naming a question that does not accept a signature is refused whole (401,
// nothing signed), so the open question must still sign and vote on its own.
const suite = apiKey ? describe : describe.skip

const VOTERS = ['1', '2', '3']
const QUESTION_TITLES = ['Open', 'Paused', 'Ended'] as const

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

suite('votable-now contract (live)', () => {
  it(
    'reports votableNow per question and refuses a batch naming a closed one as a whole',
    async () => {
      const admin = makeAdminClient()
      const voterClient = makeClient()
      const voting = new VotingClient({ client: voterClient })
      const step = (msg: string) => console.info(`[votable-now] ${msg}`)

      const org = await admin.organizations.createManaged({
        name: `votable-${Date.now()}`,
        type: 'company',
      })
      const orgAddress = org.address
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

      const draftId = await admin.elections.create({
        orgAddress,
        census: { authFields: ['memberNumber'], groupId },
        title: 'votable now',
        endDate: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
        questions: QUESTION_TITLES.map((title) => ({
          title,
          choices: [
            { title: 'No', value: 0 },
            { title: 'Yes', value: 1 },
          ],
          type: 'singlechoice',
        })),
      })
      await admin.elections.publishAndWait(draftId, { timeoutMs: 180000, intervalMs: 2000 })

      const info = await admin.elections.get(draftId)
      expect(info.questions.length, 'process does not have three questions').toBe(3)
      const questionTitled = (title: string) => {
        const q = info.questions.find((x) => x.title?.default === title)
        expect(q, `no question titled ${title}`).toBeTruthy()
        return q!
      }
      const openQ = questionTitled('Open')
      const pausedQ = questionTitled('Paused')
      const endedQ = questionTitled('Ended')

      const auth = await voterClient.elections.authStep0(draftId, { memberNumber: VOTERS[0] })
      expect(auth.authToken, 'auth failed').toBeTruthy()
      const authToken = auth.authToken!

      // Polls the check until `settled` holds or two minutes pass, then returns the last read.
      const pollCheck = async (settled: (res: ProcessCheckResponse) => boolean) => {
        const deadline = Date.now() + 120000
        let res = await voterClient.elections.check(draftId, { authToken })
        while (!settled(res) && Date.now() < deadline) {
          await sleep(3000)
          res = await voterClient.elections.check(draftId, { authToken })
        }
        return res
      }
      const statusOf = (res: ProcessCheckResponse, questionId: string) => {
        const s = res.questions.find((q) => q.questionId === questionId)
        expect(s, `check misses question ${questionId}`).toBeTruthy()
        return s!
      }

      // 1. Every question is open and votable right after publish.
      const initial = await pollCheck((res) => res.questions.every((q) => q.votableNow === true))
      for (const q of info.questions) {
        const s = statusOf(initial, q.id)
        expect(s.votableNow, `${q.title?.default} is not votable now before any change`).toBe(true)
        expect(s.reason, `${q.title?.default} carries a reason while votable`).toBeUndefined()
      }
      step('1. all three questions votableNow before any change')

      // 2. End one question and pause another; the open one stays open.
      for (const [q, status] of [
        [endedQ, 'ended'],
        [pausedQ, 'paused'],
      ] as const) {
        const { jobId } = await admin.elections.setQuestionStatus(draftId, q.id, status)
        const job = await admin.jobs.waitFor(jobId, { timeoutMs: 120000, intervalMs: 2000 })
        expect(job.status, `setting ${q.title?.default} to ${status} failed`).toBe('completed')
      }
      step('2. Ended set to ended, Paused set to paused')

      // 3. The check reports why each one is not votable, with the voter still eligible.
      const changed = await pollCheck(
        (res) =>
          statusOf(res, endedQ.id).votableNow === false &&
          statusOf(res, pausedQ.id).votableNow === false,
      )
      const endedStatus = statusOf(changed, endedQ.id)
      expect(endedStatus.votableNow, 'ended question still votable').toBe(false)
      expect(endedStatus.reason, 'ended question has the wrong reason').toBe('closed')
      expect(endedStatus.canVote, 'eligible voter loses canVote on an ended question').toBe(true)
      const pausedStatus = statusOf(changed, pausedQ.id)
      expect(pausedStatus.votableNow, 'paused question still votable').toBe(false)
      expect(pausedStatus.reason, 'paused question has the wrong reason').toBe('paused')
      expect(pausedStatus.canVote, 'eligible voter loses canVote on a paused question').toBe(true)
      const openStatus = statusOf(changed, openQ.id)
      expect(openStatus.votableNow, 'open question is no longer votable').toBe(true)
      step('3. Ended reads closed, Paused reads paused, Open stays votable')

      // 4. A batch naming all three is refused as a whole: 401, nothing signed.
      const allBallots = info.questions.map((q) => ({
        upstreamId: q.upstreamId!,
        address: new EphemeralSigner().address,
      }))
      await expect(
        voterClient.elections.signBatch(draftId, { authToken, ballots: allBallots }),
      ).rejects.toMatchObject({ status: 401, message: expect.any(String) })
      step('4. batch naming all three refused with 401')

      // 5. The open question alone still signs, so the refused batch consumed nothing.
      const openSigner = new EphemeralSigner()
      const batch = await voterClient.elections.signBatch(draftId, {
        authToken,
        ballots: [{ upstreamId: openQ.upstreamId!, address: openSigner.address }],
      })
      const openSign = batch.signatures.find((s) => s.upstreamId === openQ.upstreamId)
      expect(
        openSign?.signature,
        `open question not signed after the refused batch: ${openSign?.code ?? ''} ${openSign?.error ?? ''}`,
      ).toBeTruthy()

      const jobId = await voting.vote({
        processId: openQ.upstreamId!,
        choices: encodeQuestionBallot(openQ, [1]),
        chainId: info.chainId!,
        signer: openSigner,
        cspSignature: openSign!.signature!,
        cspWeight: openSign!.weight,
      })
      const relay = await voterClient.jobs.waitFor(jobId, { timeoutMs: 90000, intervalMs: 2000 })
      expect(relay.status, 'vote relay failed for the open question').toBe('completed')

      const voted = await pollCheck((res) => statusOf(res, openQ.id).hasVoted === true)
      expect(statusOf(voted, openQ.id).hasVoted, 'check does not report the relayed vote').toBe(true)
      step('5. open question signed alone and voted; check reads hasVoted')
    },
    900000,
  )
})
