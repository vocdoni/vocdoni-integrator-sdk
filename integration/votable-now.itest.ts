import type { ProcessCheckResponse } from '@vocdoni/api-types'
import { afterAll, describe, expect, it } from 'vitest'
import { CSP_PROOF_TYPES, EphemeralSigner, VotingClient } from '@vocdoni/api-voting'
import { encodeQuestionBallot } from '@vocdoni/ballot'
import { apiKey, makeAdminClient, makeClient } from './helpers'

// POST /check reports votableNow per question, and sign-batch is all-or-nothing:
// a batch naming a question that does not accept a signature is refused whole
// (401, nothing signed), so the open question must still sign and vote alone.
const suite = apiKey ? describe : describe.skip

const VOTERS = ['1', '2', '3']
const QUESTION_TITLES = ['Open', 'Paused', 'Ended'] as const

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

suite('votable-now contract (live)', () => {
  let managedOrg = ''

  afterAll(async () => {
    if (!managedOrg) return
    // Best effort: the org is disposable, so a failed cleanup must not fail the run.
    await makeAdminClient()
      .organizations.deleteManaged(managedOrg)
      .catch(() => undefined)
  })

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

      // Polls the check until `settled` holds or two minutes pass. A failed call is retried;
      // the last error is rethrown only if no check ever succeeded.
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
      const ballotFor = (q: { upstreamId?: string }) => ({
        upstreamId: q.upstreamId!,
        address: new EphemeralSigner().address,
      })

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
        await admin.jobs.waitFor(jobId, { timeoutMs: 120000, intervalMs: 2000 })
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

      // 4. The backend walks a batch in order and stops at the first question not open,
      // so each refused batch puts the open question first and one closed question after it.
      for (const closedQ of [pausedQ, endedQ]) {
        await expect(
          voterClient.elections.signBatch(draftId, {
            authToken,
            ballots: [ballotFor(openQ), ballotFor(closedQ)],
            proofTypes: [...CSP_PROOF_TYPES],
          }),
        ).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/not open for voting/) })
      }
      step('4. batches naming Open with Paused or Ended refused with 401')

      // 5. The open question alone still signs, so the refused batches consumed nothing.
      const openSigner = new EphemeralSigner()
      const batch = await voterClient.elections.signBatch(draftId, {
        authToken,
        ballots: [{ upstreamId: openQ.upstreamId!, address: openSigner.address }],
        proofTypes: [...CSP_PROOF_TYPES],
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
        csp: openSign!,
      })
      await voterClient.jobs.waitFor(jobId, { timeoutMs: 90000, intervalMs: 2000 })

      const voted = await pollCheck((res) => statusOf(res, openQ.id).hasVoted === true)
      expect(statusOf(voted, openQ.id).hasVoted, 'check does not report the relayed vote').toBe(true)
      step('5. open question signed alone and voted; check reads hasVoted')
    },
    // Above the inner worst case (~990 s of waits, plus the refused batches).
    1200000,
  )
})
