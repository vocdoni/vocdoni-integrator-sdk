import { ApiErrorCode, isApiError } from '@vocdoni/api-client'
import type { OrgMember, VotingProcessQuestion } from '@vocdoni/api-types'
import { EphemeralSigner, ProofCA_Type, signBlindCspBallots, VotingClient } from '@vocdoni/api-voting'
import { decodeQuestionResults, encodeQuestionBallot, unsatisfiableQuestionReason } from '@vocdoni/ballot'
import { apiKey, makeAdminClient, makeClient } from './helpers'

// End-to-end organizer→voter flow, SaaS-only, driven entirely through the SDK
// with a single integrator API key as the only configuration. It:
//   1. creates a managed organization
//   2. loads a 100-member memberbase (memberNumber 1..100)
//   3. reads the auto-created "All members" group
//   4. (no standalone census step: each process below embeds its CSP census
//      as `census: { groupId, authFields }` on `POST /processes`)
//   5. creates and publishes 6 processes (single-choice, multi-choice, a
//      secretUntilTheEnd single-choice — its per-question encryption keys are
//      polled after publish, per saas-backend#594 — a secretUntilTheEnd multichoice
//      with a blank, an anonymous single-choice
//      whose census is rooted at the CSP's blind key, and a ballot-protocol
//      matrix covering every remaining type @vocdoni/ballot supports: approval,
//      capped approval, pick-slot multichoice, ranked, budget and quadratic)
//      each built from that one group, then proves the PUBLIC voter surface
//      for each: drafts 404 on the token-less process read (draft gating,
//      saas-backend#599) while published processes are fully public —
//      chainId, questions, census size/totalWeight — with the PII
//      `eligibleMemberIds` stripped for non-managers; plus the public
//      single-question read (choices/ballotProtocol/upstreamId, and the
//      secret question's encryption keys) and the public process list
//   6. has 4 members vote on every question of every process via the
//      process-scoped CSP flow (client.elections: authStep0 → check → sign —
//      the only voter flow; the bundle routes are gone), chainId read straight
//      off the PUBLIC process read; the secret question's ballots are sealed
//      with its encryption keys, the anonymous process goes through the
//      two-round blind flow (blindPoint → blind → blindSign → unblind) and
//      proves its sign-info reports neither address nor nullifier, and each
//      vote resolves a distinct nullifier; the organizer then lists the voters
//      (403 on the anonymous census, 409 while a secret question is open)
//   7. reads the live per-question tallies (QuestionResults, saas-backend#596/
//      #599) publicly and checks the vote counts AND the decoded per-choice
//      tallies — the latter is the only thing that proves a vote was actually
//      counted, since the chain increments voteCount even for ballots the
//      scrutinizer discards during aggregation
//   8. ends the secret multichoice-with-blank question and checks its revealed
//      (RESULTS) decoded tally, the only live proof its sealed ballots counted
//
// This is deliberately the ONLY integration suite: anything needing a live
// backend gets asserted inside this lifecycle (it creates all its own data, so
// there are no rot-prone fixtures). The goal is to run it in CI against a
// disposable saas-api + vochain container on every PR/push.
//
// Opt-in: needs INTEGRATION_API_KEY (a `vsk_…` key whose org is an integrator
// with scopes managed:write + members:write + voting:write, and quota for >=6
// processes / >=13 on-chain elections / >=200 census, and a wallet holding
// >=€396, spent per run; see integration/README.md). It creates real on-chain
// elections and casts 52 real votes, so it is excluded from the default run and
// takes several minutes.
const suite = apiKey ? describe : describe.skip

const MEMBER_COUNT = 100
const VOTERS = ['1', '2', '3', '4']

interface ProcessSpec {
  label: string
  draftId: string
  /**
   * Questions read back after publish — each question is its own on-chain
   * Vochain process (`question.upstreamId`), and the vote loop casts one
   * transaction per question.
   */
  questions: VotingProcessQuestion[]
  secret: boolean
  /**
   * End the process's questions after the live checks and assert the revealed,
   * decoded tally — the only proof a secret ballot was counted.
   */
  revealTally?: boolean
  /** Anonymous (blind CSP) census — voted through the two-round blind flow. */
  anonymous?: boolean
  /**
   * Raw voter selections (choice values) cast on every question of this
   * process — encoded into the wire ballot with `encodeQuestionBallot`.
   */
  choices: number[]
  /**
   * Expected decoded tally per choice (in choice order) after every voter has
   * cast `choices` — asserted via `decodeQuestionResults` for non-secret
   * processes. Guards the whole encode→scrutinize→decode chain: a ballot the
   * chain silently discards, or a decoder misreading the histogram, fails here.
   */
  tally: number[]
  /**
   * Per-question override of `choices`/`tally`, keyed by the question's (unique)
   * title. Used by processes whose questions need their own selections (the
   * ballot matrix, multi-choice with blank).
   */
  perQuestion?: Array<{
    title: string
    choices: number[]
    tally: number[]
    /** Selections for a single voter (by memberNumber), overriding `choices`. */
    byMember?: Record<string, number[]>
  }>
}

/** The selections + expected tally for one question of a process. */
const specFor = (
  p: ProcessSpec,
  questionId: string,
): { choices: number[]; tally: number[]; byMember?: Record<string, number[]> } => {
  if (!p.perQuestion) return { choices: p.choices, tally: p.tally }
  // Keyed by title, not read-back position: the API is not contractually bound to
  // echo questions in creation order, and the matrix's two approval entries carry
  // identical specs, so a positional swap between them would pass silently. A miss
  // throws instead of falling back — a fallback here would vote an empty ballot.
  const question = p.questions.find((q) => q.id === questionId)
  const spec = p.perQuestion.find((entry) => entry.title === question?.title?.default)
  if (!spec) {
    throw new Error(`no perQuestion spec titled "${question?.title?.default}" (question ${questionId})`)
  }
  return spec
}

suite('full election lifecycle (live — creates an org, processes and votes)', () => {
  it(
    'runs the whole organizer→voter flow and resolves a nullifier per vote',
    async () => {
      const admin = makeAdminClient()
      const voterClient = makeClient() // public endpoints (process reads, CSP auth, vote, jobs)
      const voting = new VotingClient({ client: voterClient }) // builds, signs & relays votes
      const step = (msg: string) => console.info(`[full-flow] ${msg}`)

      // 1. Managed organization.
      const org = await admin.organizations.createManaged({
        name: `e2e-${Date.now()}`,
        type: 'company',
      })
      const orgAddress = org.address
      expect(orgAddress, 'managed org has no address').toBeTruthy()
      step(`1. organization created — ${orgAddress}`)

      // 2. Memberbase: 100 members, only memberNumber set (1..100). The first
      // one also carries a weight, to prove the backend decodes the decimal
      // string `OrgMember.weight` (a JSON number is a 400). The census below
      // is not weighted, so the weight changes no tally.
      const WEIGHTED_MEMBER = '1'
      const members = Array.from({ length: MEMBER_COUNT }, (_, i) => ({
        memberNumber: String(i + 1),
        ...(String(i + 1) === WEIGHTED_MEMBER ? { weight: '3' } : {}),
      }))
      const added = await admin.organizations.addMembers(orgAddress, members)
      if (added.jobId) {
        // Member imports poll the unified jobs endpoint (saas-backend#582).
        const job = await admin.jobs.waitFor(added.jobId, {
          timeoutMs: 120000,
          intervalMs: 2000,
          expectType: 'org_members',
        })
        expect(job.result?.progress).toBe(100)
      }
      let weighted: OrgMember | undefined
      for (let page: number | null = 1; page !== null && !weighted; ) {
        const res = await admin.organizations.listMembers(orgAddress, page)
        weighted = res.members.find((m) => m.memberNumber === WEIGHTED_MEMBER)
        page = res.pagination?.nextPage ?? null
      }
      expect(weighted?.weight, 'member weight did not round-trip').toBe('3')
      step(`2. ${MEMBER_COUNT} members added (memberNumber 1..${MEMBER_COUNT})`)

      // 3. Auto-created "All members" group.
      const groups = await admin.organizations.listGroups(orgAddress)
      expect(groups.groups.length, 'expected exactly one (auto) group').toBe(1)
      const autoGroup = groups.groups[0]
      expect(autoGroup.isAutoGroup, 'group 0 is not the auto group').toBe(true)
      const groupId = autoGroup.id
      step(`3. auto group read — ${groupId}`)

      // 4. No standalone census: each draft below embeds its CSP census from
      // this group (`census: { groupId, authFields }`), auth-only (memberNumber,
      // no 2FA). Step numbers are kept so the step() logs stay comparable.

      // 5. Processes built from the one group census, as flat
      // CreateVotingProcessRequest drafts: the ballot semantics now live on each
      // question (`type` / `typeSetup`), not on a process-level voteType.
      // endDate is required; omitting startDate makes each election start
      // immediately on publish, so the voters below can cast right away.
      const endDate = new Date(Date.now() + 2 * 60 * 60_000).toISOString()
      const drafts: Array<{
        label: string
        secret: boolean
        revealTally?: boolean
        anonymous?: boolean
        choices: number[]
        tally: number[]
        perQuestion?: ProcessSpec['perQuestion']
        body: Parameters<typeof admin.elections.create>[0]
      }> = [
        {
          label: 'single-choice',
          secret: false,
          // singlechoice ballot: one value — the chosen option ("Yes" = 1).
          choices: [1],
          // 4 voters all pick "Yes": No = 0, Yes = 4.
          tally: [0, VOTERS.length],
          body: {
            orgAddress,
            census: { authFields: ['memberNumber'], groupId },
            // Plain strings on purpose: the SDK normalizes them to language maps.
            title: 'Single choice',
            endDate,
            questions: [
              {
                title: 'Approve?',
                choices: [
                  { title: 'No', value: 0 },
                  // Every voter picks "Yes", so step 7 expects every voter's memo.
                  { title: 'Yes', value: 1, openValue: true },
                ],
                type: 'singlechoice',
              },
            ],
          },
        },
        {
          label: 'multi-choice',
          secret: false,
          // Each question casts its own selections, see perQuestion.
          choices: [],
          tally: [],
          perQuestion: [
            // "A" (0) and "C" (2) encode to the dense 0/1 vector [1, 0, 1].
            // 4 voters all pick A and C: A = 4, B = 0, C = 4.
            { title: 'Pick options', choices: [0, 2], tally: [VOTERS.length, 0, VOTERS.length] },
            // A blank-only ballot passes minChoices 2: the relay exempts it and the chain's minimum cost is 1.
            { title: 'Pick options (with blank)', choices: [3], tally: [0, 0, 0, VOTERS.length] },
          ],
          body: {
            orgAddress,
            census: { authFields: ['memberNumber'], groupId },
            title: 'Multi choice',
            endDate,
            questions: [
              {
                title: 'Pick options',
                choices: [
                  { title: 'A', value: 0 },
                  { title: 'B', value: 1 },
                  { title: 'C', value: 2 },
                ],
                type: 'multichoice',
                // uniqueChoices MUST be false here. On the dense layout this type
                // derives, uniqueness is vacuous (each choice is its own 0/1 field)
                // and fatal above two choices: every ballot repeats a value and is
                // discarded at tally, so the election counts votes and reports zero
                // (saas-backend#619). Both this client and the backend now reject
                // `true` outright — the client-side rejection is unit-tested in
                // admin-flow.test.ts; sending it here would just fail creation.
                typeSetup: { maxChoices: 2, minChoices: 1, uniqueChoices: false },
              },
              {
                title: 'Pick options (with blank)',
                choices: [
                  { title: 'A', value: 0 },
                  { title: 'B', value: 1 },
                  { title: 'C', value: 2 },
                  { title: 'Blank', value: 3, blank: true },
                ],
                type: 'multichoice',
                typeSetup: { maxChoices: 3, minChoices: 2, uniqueChoices: false },
              },
            ],
          },
        },
        {
          label: 'secret single-choice',
          secret: true,
          choices: [1],
          // Hidden until the encryption keys are revealed — never asserted live.
          tally: [],
          body: {
            orgAddress,
            census: { authFields: ['memberNumber'], groupId },
            title: 'Secret single choice',
            endDate,
            questions: [
              {
                title: 'Approve (secret)?',
                choices: [
                  { title: 'No', value: 0 },
                  { title: 'Yes', value: 1 },
                ],
                type: 'singlechoice',
                secretUntilTheEnd: true,
              },
            ],
          },
        },
        {
          // The create expands the one blank into a trailing group of minChoices (2) fields.
          // Voter 1 picks two real choices; the others cast the blank, which sets the whole group.
          label: 'secret multi-choice (with blank)',
          secret: true,
          revealTally: true,
          choices: [],
          // Hidden until the encryption keys are revealed — checked after the end, not live.
          tally: [],
          perQuestion: [
            // A and C pick by voter 1 (dense [1, 0, 1]); the three others blank: A = 1, B = 0, C = 1, blank = 3.
            {
              title: 'Pick options (secret, with blank)',
              choices: [3],
              tally: [1, 0, 1, VOTERS.length - 1],
              byMember: { '1': [0, 2] },
            },
          ],
          body: {
            orgAddress,
            census: { authFields: ['memberNumber'], groupId },
            title: 'Secret multi choice',
            endDate,
            questions: [
              {
                title: 'Pick options (secret, with blank)',
                choices: [
                  { title: 'A', value: 0 },
                  { title: 'B', value: 1 },
                  { title: 'C', value: 2 },
                  { title: 'Blank', value: 3, blank: true },
                ],
                type: 'multichoice',
                typeSetup: { maxChoices: 2, minChoices: 2, uniqueChoices: false },
                secretUntilTheEnd: true,
              },
            ],
          },
        },
        {
          // Anonymous census (saas-backend#641): the census root is the CSP's
          // BLIND public key and each ballot carries a blind-salted CA proof,
          // so the CSP signs a vote it cannot read. This is the only place the
          // salt agreement between SDK, backend and chain is proven — the Go
          // fixtures in packages/api-voting/testdata only pin the encodings.
          label: 'anonymous single-choice',
          secret: false,
          anonymous: true,
          choices: [1],
          tally: [0, VOTERS.length],
          body: {
            orgAddress,
            census: { authFields: ['memberNumber'], groupId, anonymous: true },
            title: 'Anonymous single choice',
            endDate,
            questions: [
              {
                title: 'Approve (anonymous)?',
                choices: [
                  { title: 'No', value: 0 },
                  { title: 'Yes', value: 1 },
                ],
                type: 'singlechoice',
              },
            ],
          },
        },
        // Every remaining ballot type @vocdoni/ballot can encode and decode, in
        // one process — one question per protocol, each with its own selections
        // and expected tally. The named types above only reach two of them
        // (singlechoice, dense multichoice); the rest are only expressible via a
        // raw `ballotProtocol`, and each has a distinct wire layout AND a
        // distinct results layout, so nothing here is redundant with the others.
        //
        // This exists because voteCount cannot tell a counted vote from a
        // discarded one — only a decoded tally can, and every protocol decodes
        // differently. Two silent all-zero-results bugs were found exactly here.
        {
          label: 'ballot protocol matrix',
          secret: false,
          choices: [],
          tally: [],
          // Entries are matched to questions by title (see specFor) — the two
          // approval specs are identical, so a positional pairing could swap
          // them silently if the read-back order ever changed.
          perQuestion: [
            // approval — dense 0/1 vector, uncapped.
            { title: 'Approval', choices: [0, 2], tally: [VOTERS.length, 0, VOTERS.length, 0] },
            // approval capped by maxTotalCost (2 picks costs exactly 2).
            { title: 'Approval (max 2)', choices: [0, 2], tally: [VOTERS.length, 0, VOTERS.length, 0] },
            // legacy pick-slot multichoice: 3 slots, 2 picks, one abstain
            // sentinel padded in. uniqueValues is TRUE here and satisfiable
            // (maxValue 6 >= maxCount 3) — this is the case the guard must NOT
            // reject, and the ballot [0, 2, 4] does carry three distinct values.
            // Decoding appends the unified abstain bucket, hence the 5th entry.
            {
              title: 'Multichoice pick-slot',
              choices: [0, 2],
              tally: [VOTERS.length, 0, VOTERS.length, 0, VOTERS.length],
            },
            // ranked (integrator-sdk#22): one rank per option in choice order, no
            // repeats, highest = best. `choices` here is already the wire ballot —
            // encodeQuestionBallot passes a ranking through — and it spells the
            // voter's order C2 > C0 > C3 > C1 (C0→2, C1→0, C2→3, C3→1).
            //
            // The tally is the Borda score, Σ count × rank, NOT a voter count: with
            // 4 voters casting that same ranking, C2 scores 4×3 and C1 scores 4×0.
            // No abstain bucket — a ranked protocol has no unfilled slots to
            // sentinel, so the entry count matches the choice count exactly.
            //
            // This is the assertion #19 could not make. Before the ranked branch
            // existed the same votes decoded to [4, 4, 4, 4, 0] — every option "got
            // 4", the winner unrecoverable. The two readings cannot both be right,
            // which is what makes this a real check rather than the decoder agreeing
            // with itself. The recovered ordering is asserted separately below.
            {
              title: 'Ranked',
              choices: [2, 0, 3, 1],
              tally: [2 * VOTERS.length, 0, 3 * VOTERS.length, 1 * VOTERS.length],
            },
            // legacy 2-option multichoice declared via metadata.type.name
            // (integrator-sdk#27). Its protocol {maxCount: 2, maxValue: 1,
            // uniqueValues: false} is byte-identical to a 2-option approval
            // ballot — the shape carries no signal at all, so the declared name
            // is the only thing routing it to the pick-slot layout. Voter picks
            // C1 only, which encodes short and unpadded as [1] (maxValue 1 ===
            // numChoices - 1, so no abstain headroom to pad into).
            //
            // The tally is the payload of this case: read as pick-slot it is
            // C0=0 / C1=N, read as dense it is the exact inverse. If the chain
            // ever stopped producing the pick-slot matrix for this shape, or the
            // name stopped routing, this flips to [N, 0] and fails loudly.
            {
              title: 'Multichoice 2-option (legacy name)',
              choices: [1],
              tally: [0, VOTERS.length, 0],
            },
            // budget: per-option amounts, maxValue 0 → the chain aggregates
            // Σ amount × weight into one cell per option.
            { title: 'Budget', choices: [4, 0, 6, 0], tally: [4 * VOTERS.length, 0, 6 * VOTERS.length, 0] },
            // quadratic: same aggregation, cost is Σ amount² (12 <= 16).
            {
              title: 'Quadratic',
              choices: [2, 0, 2, 2],
              tally: [2 * VOTERS.length, 0, 2 * VOTERS.length, 2 * VOTERS.length],
            },
          ],
          body: {
            orgAddress,
            census: { authFields: ['memberNumber'], groupId },
            title: 'Ballot protocol matrix',
            endDate,
            questions: (
              [
                ['Approval', { maxCount: 4, maxValue: 1 }],
                ['Approval (max 2)', { maxCount: 4, maxValue: 1, maxTotalCost: 2 }],
                ['Multichoice pick-slot', { maxCount: 3, maxValue: 6, uniqueValues: true }],
                // Ranked, declared in the creator metadata bag. The protocol below is
                // byte-identical to a pick-slot multichoice whose voters fill every
                // slot, and the backend's `type` vocabulary has no `ranked` entry, so
                // this bag is the ONLY thing telling the two apart — exactly the
                // channel the legacy-name case beneath it uses.
                [
                  'Ranked',
                  { maxCount: 4, maxValue: 3, uniqueValues: true },
                  { numChoices: 4, metadata: { type: { name: 'ranked' } } },
                ],
                // 2 choices, and the legacy type name in the creator metadata bag —
                // the only thing distinguishing this from a 2-option approval ballot.
                [
                  'Multichoice 2-option (legacy name)',
                  { maxCount: 2, maxValue: 1 },
                  { numChoices: 2, metadata: { type: { name: 'multiple-choice' } } },
                ],
                ['Budget', { maxCount: 4, maxValue: 0, costExponent: 1, maxTotalCost: 10 }],
                ['Quadratic', { maxCount: 4, maxValue: 0, costExponent: 2, maxTotalCost: 16 }],
              ] as const
            ).map(([title, bp, extra]) => ({
              title,
              choices: Array.from({ length: extra?.numChoices ?? 4 }, (_, v) => ({
                title: `C${v}`,
                value: v,
              })),
              ballotProtocol: {
                maxVoteOverwrites: 0,
                maxTotalCost: 0,
                costExponent: 1,
                uniqueValues: false,
                costFromWeight: false,
                ...bp,
              },
              ...(extra?.metadata ? { metadata: extra.metadata } : {}),
            })),
          },
        },
      ]

      const processes: ProcessSpec[] = []
      let chainId: string | undefined
      for (const d of drafts) {
        const draftId = await admin.elections.create(d.body)
        step(`5. draft created — ${d.label} (${draftId})`)

        // Draft gating (saas-backend#599): the process read is public, but a
        // draft must 404 to anyone who is not an org manager / scoped API key —
        // deliberately hiding even its existence.
        await expect(voterClient.elections.get(draftId)).rejects.toMatchObject({ status: 404 })

        const published = await admin.elections.publishAndWait(draftId, {
          timeoutMs: 120000,
          intervalMs: 2000,
        })
        expect(published.status, `${d.label} not published`).toBeTruthy()

        // Re-fetch the merged process: each question now carries its on-chain
        // Vochain process id as `upstreamId`.
        let info = await admin.elections.get(draftId)
        expect(info.questions.length, `${d.label} has no questions`).toBeGreaterThan(0)
        for (const q of info.questions) {
          expect(q.upstreamId, `${d.label} question has no upstreamId`).toMatch(/^[0-9a-f]{64}$/i)
        }
        step(
          `5. process published — ${d.label} → ${info.questions.map((q) => q.upstreamId).join(', ')}`,
        )

        // A secretUntilTheEnd question's encryption keys (per-question since
        // saas-backend#594) are published by the keykeepers asynchronously once
        // it is live, so they may be absent the moment publish returns — poll
        // the process read until every secret question carries them.
        if (d.secret) {
          // Assert the round-trip BEFORE anything that keys off the flag. Every
          // secrecy check here — and the `question.secretUntilTheEnd ? keys :
          // undefined` that seals the ballot at vote time — reads the
          // BACKEND-reported flag. If the read ever stopped echoing it,
          // `missingKeys()` would be false over an empty filter, the poll would
          // exit at once, the expectation below would pass vacuously, keyCount
          // would be 0, and 4 votes would be cast in CLEARTEXT on an election
          // that asked to be secret — with nothing in the suite failing.
          expect(
            info.questions.filter((q) => q.secretUntilTheEnd).length,
            `${d.label} process read does not report secretUntilTheEnd — ballots would be cast in cleartext`,
          ).toBeGreaterThan(0)

          const missingKeys = () =>
            info.questions.some((q) => q.secretUntilTheEnd && !q.encryptionKeys?.length)
          const deadline = Date.now() + 120000
          while (missingKeys() && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 3000))
            info = await admin.elections.get(draftId)
          }
          expect(missingKeys(), `secret process has no encryption keys (${d.label})`).toBe(false)
          const secretQuestions = info.questions.filter((q) => q.secretUntilTheEnd)
          // Shape, not just presence: a key that is not a hex string with an
          // integer index cannot seal a ballot, and `length > 0` would not notice.
          for (const q of secretQuestions) {
            for (const k of q.encryptionKeys ?? []) {
              expect(Number.isInteger(k.index), `${d.label} key index is not an integer`).toBe(true)
              expect(k.key, `${d.label} key is not hex`).toMatch(/^[0-9a-f]+$/i)
            }
          }
          const keyCount = secretQuestions.reduce((n, q) => n + (q.encryptionKeys?.length ?? 0), 0)
          expect(keyCount, `${d.label} resolved no encryption keys`).toBeGreaterThan(0)
          step(`5. encryption keys ready — ${keyCount} key(s) for ${d.label}`)
        }

        // Public voter surface for this process (no API key): every question is
        // readable through the public single-question route — including, for
        // secret questions, the encryption keys the ballot is sealed with.
        for (const q of info.questions) {
          const pub = await voterClient.elections.getQuestion(draftId, q.id)
          expect(pub.id).toBe(q.id)
          expect(pub.upstreamId).toBe(q.upstreamId)
          expect(pub.choices.length, `${d.label} public question has no choices`).toBeGreaterThan(0)
          // A question needs a named `type` OR a raw `ballotProtocol` — questions
          // created via `type` may omit the protocol (encodeQuestionBallot infers
          // it from the type in that case).
          expect(
            pub.ballotProtocol ?? pub.type,
            `${d.label} public question has neither ballotProtocol nor type`,
          ).toBeTruthy()
          // No question may ship a ballot config the scrutinizer can never
          // tally — that is the all-zero-results failure mode, and it is
          // invisible until the votes are already lost.
          expect(
            unsatisfiableQuestionReason(pub),
            `${d.label} public question has an unsatisfiable ballot config`,
          ).toBeNull()
          // No multichoice question may come back with uniqueChoices set: on the
          // dense layout it derives, that combination discards every ballot at
          // tally (saas-backend#619). Asserted on the READ rather than trusting
          // what we sent, so a backend that started echoing or inventing the flag
          // would fail here instead of silently zeroing the tally below.
          if (pub.type === 'multichoice') {
            // .not.toBe(true), not .toBe(false): a read that legitimately omits
            // typeSetup would fail a `false` equality with a message blaming the
            // flag — only an explicit `true` is the broken config.
            expect(
              pub.typeSetup?.uniqueChoices,
              `${d.label} multichoice reports uniqueChoices — its votes will not be tallied`,
            ).not.toBe(true)
          }
          if (q.secretUntilTheEnd) {
            expect(
              pub.encryptionKeys?.length,
              `${d.label} public read misses encryption keys`,
            ).toBeGreaterThan(0)
          }
          if (q.title?.default === 'Pick options (secret, with blank)') {
            expect(
              pub.choices.map((c) => c.blank === true),
              `${d.label} blank group not expanded to 2 trailing choices`,
            ).toEqual([false, false, false, true, true])
            expect(new Set(pub.choices.map((c) => c.value)).size, `${d.label} blank group values repeat`).toBe(5)
          }
        }
        // Published processes are PUBLIC (saas-backend#599): a token-less voter
        // client reads the whole process — including the chainId vote signatures
        // are bound to, killing the old integrator-handoff requirement — but the
        // PII eligibleMemberIds restriction lists are stripped for non-managers.
        const pubInfo = await voterClient.elections.get(draftId)
        expect(pubInfo.published, `${d.label} public read is not published`).toBe(true)
        expect(pubInfo.chainId, `${d.label} public read has no chainId`).toBeTruthy()
        // All processes must live on the same chain; the votes below sign
        // against this value — sourced from the public read, no auth involved.
        if (chainId) expect(pubInfo.chainId, 'chainId differs across processes').toBe(chainId)
        chainId = pubInfo.chainId!
        expect(pubInfo.census.size, `${d.label} public read has no census size`).toBe(MEMBER_COUNT)
        // Echoed back on the public read — it is what a voter UI branches on to
        // pick the blind flow, so a backend that drops it silently downgrades
        // every anonymous voter to the linkable path.
        expect(pubInfo.census.anonymous ?? false, `${d.label} census.anonymous mismatch`).toBe(
          d.anonymous ?? false,
        )
        expect(
          pubInfo.census.totalWeight,
          `${d.label} totalWeight should equal size for a non-weighted census`,
        ).toBe(pubInfo.census.size)
        for (const q of pubInfo.questions) {
          expect(q.eligibleMemberIds, `${d.label} public read leaks eligibleMemberIds`).toBeUndefined()
        }
        step(`5. public process read verified — ${d.label} (chain ${pubInfo.chainId})`)

        processes.push({
          label: d.label,
          draftId,
          questions: info.questions,
          secret: d.secret,
          revealTally: d.revealTally,
          anonymous: d.anonymous,
          choices: d.choices,
          tally: d.tally,
          perQuestion: d.perQuestion,
        })
      }

      // The process list is public too (saas-backend#599): an anonymous caller
      // sees the org's published processes (drafts filtered out — none remain
      // here), and list items never resolve per-question results (N+1 guard).
      const publicList = await voterClient.elections.list({ orgAddress })
      expect(publicList.processes.length, 'public list misses published processes').toBe(
        drafts.length,
      )
      for (const item of publicList.processes) {
        for (const q of item.questions) {
          expect(q.results, 'list items must not resolve results').toBeUndefined()
        }
      }
      step(`5. public process list verified — ${publicList.processes.length} published`)

      // 6. Every member votes on every process through the process-scoped CSP
      // flow (client.elections — the ONLY voter flow since the backend dropped
      // the bundle routes). The auth token is anchored to the process (one
      // authStep0 per member+process), the check reports every question's
      // eligibility at once, and chainId comes straight off the PUBLIC process
      // read (saas-backend#599) — the fully-public voter path.
      const nullifiers = new Set<string>()
      const questionCount = processes.reduce((n, p) => n + p.questions.length, 0)

      // The encoder cannot build these ballots, so they are hand-built. They come from
      // members outside VOTERS who never vote validly: the tallies below then also prove
      // neither refusal was counted.
      const multi = processes.find((p) => p.label === 'multi-choice')!
      const blankQuestion = multi.questions.find((q) => q.title?.default === 'Pick options (with blank)')!
      const refusals = [
        { memberNumber: '5', choices: [0, 1, 0, 1], reason: 'blank marked with another pick' },
        { memberNumber: '6', choices: [1, 0, 0, 0], reason: 'one pick under minChoices 2' },
      ]
      for (const { memberNumber, choices, reason } of refusals) {
        const auth = await voterClient.elections.authStep0(multi.draftId, { memberNumber })
        const signer = new EphemeralSigner()
        const { signatures } = await voterClient.elections.signBatch(multi.draftId, {
          authToken: auth.authToken!,
          ballots: [{ upstreamId: blankQuestion.upstreamId!, address: signer.address }],
        })
        const sign = signatures.find((s) => s.upstreamId === blankQuestion.upstreamId)
        expect(sign?.signature, `no CSP signature for the refusal (${reason})`).toBeTruthy()

        let refusal: unknown
        try {
          await voting.vote({
            processId: blankQuestion.upstreamId!,
            choices,
            chainId: chainId!,
            signer,
            cspSignature: sign!.signature!,
            cspWeight: sign!.weight,
          })
        } catch (err) {
          refusal = err
        }
        expect(isApiError(refusal, ApiErrorCode.InvalidBallot), `relay accepted a ballot: ${reason}`).toBe(true)
        step(`6a. relay refused a plaintext ballot (${reason}) with 40187`)
      }
      for (const memberNumber of VOTERS) {
        for (const p of processes) {
          const auth = await voterClient.elections.authStep0(p.draftId, { memberNumber })
          expect(auth.authToken, `auth failed (member ${memberNumber}, ${p.label})`).toBeTruthy()

          const check = await voterClient.elections.check(p.draftId, { authToken: auth.authToken! })
          expect(check.belongsToProcess, `member ${memberNumber} not in census (${p.label})`).toBe(
            true,
          )

          for (const status of check.questions) {
            expect(status.canVote, `member ${memberNumber} cannot vote (${p.label})`).toBe(true)
            expect(status.hasVoted, `member ${memberNumber} already voted (${p.label})`).toBe(false)
            expect(status.upstreamId, `check misses upstreamId (${p.label})`).toMatch(
              /^[0-9a-f]{64}$/i,
            )
            const question = p.questions.find((q) => q.id === status.questionId)
            expect(question, `check reported unknown question ${status.questionId}`).toBeTruthy()
          }

          // CSP-sign a fresh ephemeral address for EVERY question in ONE call
          // (saas-backend#634) — the same endpoint the react provider's vote()
          // consumes — then build + seal (for secret questions) + relay per
          // question through the public VotingClient, polling each relay job
          // for the vote nullifier.
          const signers = check.questions.map(() => new EphemeralSigner())
          const ballots = check.questions.map((status, i) => ({
            upstreamId: status.upstreamId!,
            address: signers[i].address,
          }))
          // An anonymous census takes the two-round blind flow instead: the CSP
          // issues a point, the client blinds the CA bundle it is about to
          // cast, the CSP signs bytes it cannot read, and the client unblinds.
          // The resulting proof is verified against the blind-salted census
          // key, so it must be tagged as such below.
          const signatures = p.anonymous
            ? await signBlindCspBallots({
                processId: p.draftId,
                authToken: auth.authToken!,
                client: voterClient,
                ballots,
              })
            : (
                await voterClient.elections.signBatch(p.draftId, {
                  authToken: auth.authToken!,
                  ballots,
                })
              ).signatures
          expect(signatures, `sign entry count (${p.label})`).toHaveLength(check.questions.length)

          for (const [i, status] of check.questions.entries()) {
            const question = p.questions.find((q) => q.id === status.questionId)
            // Match by upstreamId, never by position — a dropped entry must
            // fail loudly here, not shift a signature onto the wrong question.
            const sign = signatures.find((s) => s.upstreamId === status.upstreamId)
            expect(
              sign?.signature,
              `no CSP signature (${p.label}): ${sign?.code ?? ''} ${sign?.error ?? ''}`,
            ).toBeTruthy()

            const spec = specFor(p, status.questionId)
            const jobId = await voting.vote({
              processId: status.upstreamId!,
              // Encode the raw selections into the question's wire ballot —
              // the same codec path react-components voters go through.
              choices: encodeQuestionBallot(question!, spec.byMember?.[memberNumber] ?? spec.choices),
              chainId: chainId!,
              signer: signers[i],
              cspSignature: sign!.signature!,
              cspWeight: sign!.weight,
              proofType: p.anonymous ? ProofCA_Type.ECDSA_BLIND_PIDSALTED : undefined,
              encryptionKeys: question!.secretUntilTheEnd ? question!.encryptionKeys : undefined,
              // Exercise the VoteEnvelope.memo field (proto 1.15.13) live: the
              // chain must accept envelopes that carry it.
              memo: `itest member ${memberNumber} (${p.label})`,
            })
            const job = await voterClient.jobs.waitFor(jobId, { timeoutMs: 90000, intervalMs: 2000 })
            expect(job.status, `vote relay failed (${p.label})`).toBe('completed')
            const nullifier = job.result?.voteID
            expect(nullifier, `no nullifier (${p.label}, member ${memberNumber})`).toBeTruthy()
            expect(nullifiers.has(nullifier!), 'duplicate nullifier').toBe(false)
            nullifiers.add(nullifier!)
            step(`6. vote emitted — member ${memberNumber} on ${p.label} → ${nullifier!.slice(0, 12)}…`)
          }
        }
      }

      expect(nullifiers.size).toBe(VOTERS.length * questionCount)

      // 6b. Unlinkability, as the API reports it: the anonymous process knows a
      // voter consumed its question, but not which address did it or which
      // nullifier resulted — the CSP blind-signed a ballot it never saw. Its
      // nullifiers came from the relay job above, which is the ONLY place an
      // anonymous voter ever learns them. A non-anonymous process still reports
      // both, so this is a real difference and not an empty response.
      for (const p of processes) {
        const auth = await voterClient.elections.authStep0(p.draftId, { memberNumber: VOTERS[0] })
        const info = await voterClient.elections.signInfo(p.draftId, { authToken: auth.authToken! })
        expect(info.consumed.length, `sign-info reports nothing consumed (${p.label})`).toBe(
          p.questions.length,
        )
        for (const entry of info.consumed) {
          if (p.anonymous) {
            expect(entry.address, 'anonymous sign-info leaks the voter address').toBeUndefined()
            expect(entry.nullifier, 'anonymous sign-info leaks the vote nullifier').toBeUndefined()
          } else {
            expect(entry.address, `sign-info misses the address (${p.label})`).toBeTruthy()
            expect(entry.nullifier, `sign-info misses the nullifier (${p.label})`).toBeTruthy()
          }
        }
      }
      step(`6b. sign-info verified — anonymous process reports no address and no nullifier`)

      // 6c. Voters list (saas-backend#1028): every relay job above completed, so each voter of the
      // single-choice process is signed and on chain. An anonymous census is never listed, and a
      // secret-until-the-end question keeps the list closed while it is open.
      const listed = processes.find((p) => p.label === 'single-choice')!
      const { voters, pagination } = await admin.elections.voters(listed.draftId, { limit: 100 })
      expect(pagination.totalItems, 'voters list total').toBe(VOTERS.length)
      expect(voters.map((v) => v.memberNumber).sort(), 'voters list members').toEqual([...VOTERS].sort())
      for (const v of voters) {
        expect(v.questions, `voters list questions (member ${v.memberNumber})`).toHaveLength(listed.questions.length)
        for (const q of v.questions) {
          expect(q.hasSigned && q.hasVoted, `member ${v.memberNumber} not listed as signed and on chain`).toBe(true)
        }
      }
      const votersRefusal = (draftId: string) =>
        admin.elections.voters(draftId).then(
          () => undefined,
          (err: unknown) => err,
        )
      const anonymousProcess = processes.find((p) => p.anonymous)!
      expect(
        isApiError(await votersRefusal(anonymousProcess.draftId), ApiErrorCode.VotersListAnonymous),
        'the anonymous census was listed',
      ).toBe(true)
      const secretProcess = processes.find((p) => p.label === 'secret single-choice')!
      expect(
        isApiError(await votersRefusal(secretProcess.draftId), ApiErrorCode.VotersListNotYetAvailable),
        'the secret process was listed while open',
      ).toBe(true)
      step(`6c. voters list — ${voters.length} voters signed and on chain; anonymous 403, secret 409`)

      // 7. Live results (saas-backend#596 + #599): tallies are public and live —
      // no RESULTS status needed. Poll `GET /processes/{id}/results` until every
      // question's voteCount reflects every voter (the chain indexer may lag a
      // few blocks behind the relay jobs), then check the tally shape: live
      // (finalResults=false), maxVoters = census size, and a decodable matrix
      // for cleartext questions — a secret question's matrix stays hidden until
      // the encryption keys are revealed at the end.
      const VOTES_PER_QUESTION = VOTERS.length
      // All three public tally surfaces ride the same indexer but are separate
      // endpoints — give each one the same convergence window rather than
      // asserting a one-shot read, so plain indexer lag cannot masquerade as a
      // cross-surface divergence failure.
      const pollUntil = async <T>(read: () => Promise<T>, settled: (value: T) => boolean): Promise<T> => {
        let value = await read()
        const deadline = Date.now() + 120000
        while (!settled(value) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 3000))
          value = await read()
        }
        return value
      }
      for (const p of processes) {
        const results = await pollUntil(
          () => voterClient.elections.getResults(p.draftId),
          (r) => r.questions.every((q) => (q.voteCount ?? 0) >= VOTES_PER_QUESTION),
        )
        expect(results.questions.length).toBe(p.questions.length)
        // Open-value memos (#72): only a manager read gets them, best effort from the
        // chain, so poll until it catches up.
        if (p.label === 'single-choice') {
          expect(
            results.questions.every((q) => q.memos === undefined),
            'a public results read returned the manager-only memos',
          ).toBe(true)
          const expectedMemos = VOTERS.map((m) => `itest member ${m} (${p.label})`).sort()
          const managed = await pollUntil(
            () => admin.elections.getResults(p.draftId),
            (r) => (r.questions[0]?.memos?.length ?? 0) >= VOTERS.length,
          )
          expect([...(managed.questions[0].memos ?? [])].sort(), 'manager read misses the open-value memos').toEqual(
            expectedMemos,
          )
        }
        for (const q of results.questions) {
          expect(q.voteCount, `${p.label} live voteCount lagging`).toBe(VOTES_PER_QUESTION)
          expect(q.finalResults, `${p.label} results marked final while live`).toBe(false)
          expect(q.maxVoters, `${p.label} maxVoters is not the census size`).toBe(MEMBER_COUNT)
          if (!p.secret) {
            expect(q.results?.length, `${p.label} has no live tally matrix`).toBeGreaterThan(0)
            // Decode the histogram and check the actual per-choice tallies.
            // voteCount alone is NOT enough: it counts envelopes, and the chain
            // accepts envelopes whose ballot the scrutinizer later discards
            // (e.g. a codec/protocol mismatch) — only the decoded tally proves
            // the votes were counted.
            const question = p.questions.find((pq) => pq.id === q.questionId)
            expect(question, `${p.label} results carry unknown question ${q.questionId}`).toBeTruthy()
            const decoded = decodeQuestionResults(question!, q.results!)
            expect(
              decoded.map((c) => c.votes),
              `${p.label} / "${question!.title?.default}" decoded tally mismatch ` +
                `(raw ${JSON.stringify(q.results)})`,
            ).toEqual(specFor(p, q.questionId).tally)

            // The raw matrix and tally run first: they prove the chain counted the blank-only
            // ballot in its own row even on a backend that drops the flag (needs saas-backend#963).
            if (question!.title?.default === 'Pick options (with blank)') {
              expect(q.results, 'blank-only ballot: raw matrix differs').toEqual([
                [String(VOTES_PER_QUESTION), '0'],
                [String(VOTES_PER_QUESTION), '0'],
                [String(VOTES_PER_QUESTION), '0'],
                ['0', String(VOTES_PER_QUESTION)],
              ])
              expect(question!.choices.find((c) => c.value === 3)?.blank, 'published question lost the blank flag').toBe(
                true,
              )
              expect(decoded.find((row) => row.choice === 3), 'decoded blank row is not flagged').toMatchObject({
                blank: true,
              })
            }

            // integrator-sdk#27: for the ambiguous 2-option shape, pin the RAW matrix
            // too, not just the decoding. The decoded assertion above only proves the
            // decoder agrees with itself; this proves the chain actually laid the
            // ballot out as pick-slots — every vote landing in slot 0 under value 1,
            // slot 1 left empty by the short ballot. That is the wire model the whole
            // declared-name routing rests on, and it is the layer a unit fixture
            // cannot establish.
            if (question!.title?.default === 'Multichoice 2-option (legacy name)') {
              expect(
                q.results,
                'legacy 2-option multichoice: chain did not produce the pick-slot matrix',
              ).toEqual([
                ['0', String(VOTES_PER_QUESTION)],
                ['0', '0'],
              ])
              // The two readings genuinely disagree on this matrix: dense would report
              // C0=N / C1=0, the exact inverse of the truth. Without this the test could
              // pass on a matrix where both readings coincide, proving nothing.
              expect(
                question!.choices.map((_c, i) => parseInt((q.results ?? [])[i]?.[1] ?? '0', 10)),
                'legacy 2-option multichoice: dense read must disagree, or the case is not ambiguous',
              ).toEqual([VOTES_PER_QUESTION, 0])
            }

            // integrator-sdk#22: the ranked question is the one this suite could not
            // assert anything meaningful about before — #19 had to enshrine a tally
            // that carried no ranking. Two checks, each covering a different way
            // this can be wrong:
            if (question!.title?.default === 'Ranked') {
              // 1. The wire model. Every voter cast [2, 0, 3, 1], so the chain must
              // have histogrammed it per OPTION (field i = choice i, value = its
              // rank), one populated column per row. A unit fixture can assume this
              // layout; only a live chain can establish it.
              //
              // Pinning the matrix cell-for-cell also settles that the two readings
              // genuinely disagree here — column-summing these rows as pick-slots
              // gives [4, 4, 4, 4], the useless tally #22 reported — so the Borda
              // assertion below cannot be passing on a matrix where both readings
              // happen to coincide. That is arithmetic, not a second observation, so
              // it is stated rather than asserted.
              expect(q.results, 'ranked: chain did not histogram the ballot per option').toEqual([
                ['0', '0', String(VOTES_PER_QUESTION), '0'], // C0 ranked 2
                [String(VOTES_PER_QUESTION), '0', '0', '0'], // C1 ranked 0
                ['0', '0', '0', String(VOTES_PER_QUESTION)], // C2 ranked 3
                ['0', String(VOTES_PER_QUESTION), '0', '0'], // C3 ranked 1
              ])

              // 2. The ranking itself is recoverable — the whole point of the issue.
              // The voters ranked C2 > C0 > C3 > C1, and sorting the decoded Borda
              // scores must give exactly that back.
              expect(
                [...decoded].sort((a, b) => b.votes - a.votes).map((row) => row.choice),
                'ranked: the decoded tally does not recover the voters\' ranking',
              ).toEqual([2, 0, 3, 1])
              expect(decoded, 'ranked: decode emitted an abstain bucket').toHaveLength(
                question!.choices.length,
              )
            }
          }
        }
        // Three public surfaces serve the same tally: GET /processes/{id}/results
        // (above), the process read, and the single-question read. Assert all
        // three DECODE to the same numbers, not just that they carry a
        // voteCount — a voter app reading whichever one diverged would render a
        // wrong tally with nothing failing anywhere.
        const single = await pollUntil(
          () => voterClient.elections.get(p.draftId),
          (s) => s.questions.every((q) => (q.results?.voteCount ?? 0) >= VOTES_PER_QUESTION),
        )
        for (const q of single.questions) {
          expect(q.results?.voteCount, `${p.label} single read misses live results`).toBe(
            VOTES_PER_QUESTION,
          )
          if (q.title?.default === 'Pick options (with blank)') {
            expect(q.choices.find((c) => c.value === 3)?.blank, `${p.label} public read lost the blank flag`).toBe(true)
          }
          if (p.secret) continue
          const expected = specFor(p, q.id).tally

          expect(
            decodeQuestionResults(q, q.results?.results ?? []).map((c) => c.votes),
            `${p.label} / "${q.title?.default}" process-read tally differs from /results`,
          ).toEqual(expected)

          const pubQ = await pollUntil(
            () => voterClient.elections.getQuestion(p.draftId, q.id),
            (pq) => (pq.results?.voteCount ?? 0) >= VOTES_PER_QUESTION,
          )
          expect(
            pubQ.results?.voteCount,
            `${p.label} question read misses live results`,
          ).toBe(VOTES_PER_QUESTION)
          expect(
            decodeQuestionResults(pubQ, pubQ.results?.results ?? []).map((c) => c.votes),
            `${p.label} / "${q.title?.default}" question-read tally differs from /results`,
          ).toEqual(expected)
          if (q.title?.default === 'Pick options (with blank)') {
            expect(pubQ.choices.find((c) => c.value === 3)?.blank, `${p.label} question read lost the blank flag`).toBe(
              true,
            )
          }
        }
        step(`7. live results verified — ${p.label} (${VOTES_PER_QUESTION} votes per question)`)
      }

      // 8. Revealed tallies. Ending a question (SET_PROCESS_STATUS ENDED) makes the
      // keykeepers reveal its encryption keys, and the chain then commits the tally
      // as RESULTS, so the public /results read turns final and decodable.
      for (const p of processes.filter((x) => x.revealTally)) {
        for (const q of p.questions) {
          const { jobId } = await admin.elections.setQuestionStatus(p.draftId, q.id, 'ENDED')
          await admin.jobs.waitFor(jobId, { timeoutMs: 120000, intervalMs: 2000 })
        }
        const revealed = await pollUntil(
          () => voterClient.elections.getResults(p.draftId),
          (r) => r.questions.every((q) => q.finalResults === true && (q.results?.length ?? 0) > 0),
        )
        expect(revealed.questions.length).toBe(p.questions.length)
        for (const q of revealed.questions) {
          expect(q.voteCount, `${p.label} revealed voteCount changed`).toBe(VOTES_PER_QUESTION)
          const question = p.questions.find((pq) => pq.id === q.questionId)
          expect(question, `${p.label} revealed results carry unknown question ${q.questionId}`).toBeTruthy()
          const decoded = decodeQuestionResults(question!, q.results!)
          // The blank group's trailing copies are not rows: one blank row stands for all of them.
          expect(
            decoded.filter((row) => 'blank' in row && row.blank),
            `${p.label} / "${question!.title?.default}" blank row count`,
          ).toHaveLength(1)
          expect(
            decoded.map((c) => c.votes),
            `${p.label} / "${question!.title?.default}" revealed tally mismatch ` +
              `(raw ${JSON.stringify(q.results)})`,
          ).toEqual(specFor(p, q.questionId).tally)
        }
        step(`8. revealed tally verified — ${p.label}`)
      }

      step(`done — ${nullifiers.size} votes cast across ${questionCount} on-chain processes`)
    },
    // 6 processes / 13 on-chain elections / 52 votes, each vote a CSP sign + relay
    // + job poll, plus publish jobs and the indexer lag before the tally settles.
    // Kept under the CI job's timeout-minutes (25) so a hang surfaces as a test
    // failure with the suite's own diagnostics, not as a killed runner.
    1200000,
  )
})
