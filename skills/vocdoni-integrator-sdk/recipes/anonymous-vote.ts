/**
 * Anonymous vote — blind CSP census (`census.anonymous === true`).
 *
 * On a normal SaaS process the CSP signs the voter's ephemeral address in the
 * clear, so it could link voter → vote. On an anonymous census it signs a
 * BLINDED message instead: it authorizes the ballot without ever seeing it, and
 * cannot recognise the signature when it later appears on chain.
 *
 * This is a blind signature, NOT zero-knowledge: `EnvelopeType.Anonymous` stays
 * false.
 *
 * What changes versus `recipes/single-choice-vote.ts`:
 *   - `elections.sign()` → `signBlindCspBallots()` (two rounds, batched, all
 *     questions at once — there is no single-election blind endpoint)
 *   - `buildVoteTransaction` receives the full `CspSignatureResult` as `csp`
 *     (proofType 'ECDSA_BLIND' + weight certificate, or 'ECDSA_BLIND_PIDSALTED' on a legacy election, comes from the sign response)
 *   - the relay (`POST /vote`) and job polling are unchanged
 *
 * Everything else — auth, check, ballot encoding, encryption — is identical.
 *
 * Prerequisites:
 *   pnpm add @vocdoni/api-client @vocdoni/api-voting @vocdoni/ballot
 */

import { VocdoniApiClient } from '@vocdoni/api-client'
import { EphemeralSigner, signBlindCspBallots, VotingClient } from '@vocdoni/api-voting'
import { encodeQuestionBallot } from '@vocdoni/ballot'

// ─── Config ──────────────────────────────────────────────────────────────────

const API_URL = 'https://saas-api.vocdoni.net'
const PROCESS_ID = '<process-mongo-id>' // the SaaS process id (24-hex Mongo ObjectID)
const VOTER = { memberNumber: '42' } // fields required by election.census.authFields

const CHOSEN_OPTION_BY_QUESTION: Record<string, number> = {
  // '<questionId>': 0,
}

const client = new VocdoniApiClient({ apiUrl: API_URL })
const voting = new VotingClient({ client })

// ─── 0. Public process read ──────────────────────────────────────────────────

const election = await client.elections.get(PROCESS_ID)
if (!election.chainId) throw new Error('Process has no chainId (not published?)')
if (!election.census.anonymous) {
  throw new Error('Census is not anonymous — use recipes/single-choice-vote.ts instead')
}
const CHAIN_ID = election.chainId

// ─── 1-2. Auth + check (unchanged by anonymity) ──────────────────────────────

const res0 = await client.elections.authStep0(PROCESS_ID, VOTER)
if (!res0.authToken) throw new Error('Auth step 0 did not return a token')
let authToken = res0.authToken

if ((election.census.twoFaFields?.length ?? 0) > 0) {
  const otp = await promptForOtp() // your UI
  const res1 = await client.elections.authStep1(PROCESS_ID, { authToken, authData: [otp] })
  authToken = res1.authToken ?? authToken
}

const check = await client.elections.check(PROCESS_ID, { authToken })
if (!check.belongsToProcess) throw new Error('Voter is not in this census')

// hasSigned: already authorized — a second blind signature is refused. (An
// anonymous census never reports hasVoted; verify with elections.verifyVotes.)
// votableNow false: closed or paused now (q.reason says which) — skip it.
const votable = check.questions.filter((q) => q.canVote && !q.hasVoted && !q.hasSigned && q.votableNow !== false && q.upstreamId)
if (votable.length === 0) throw new Error('Nothing left to vote on')

// ─── 3. Blind CSP signing — ALL questions in one call ────────────────────────
// One fresh signer per question, decided BEFORE signing: the address goes
// inside the blinded CA bundle, so swapping signers afterwards produces a
// transaction the chain rejects.
//
// signBlindCspBallots does both rounds and the blinding/unblinding:
//   POST /blind-point  → a blind point R + the authorized weight, per election
//   (blind locally)    → the CA bundle this vote will actually carry on chain
//   POST /blind-sign   → the CSP signs bytes it cannot read
//   (unblind locally)  → a 96-byte ProofCA signature
//
// On retry: round 1 is idempotent, and a question this call reported as failed
// BEFORE round 2 never consumed anything, so it is safe to ask again. One that
// came back signed is not — its nonce is spent and a rerun blinds under a fresh
// secret, so the signature you already hold is the only usable one. If the
// round-2 response is lost in flight the outcome is simply unknown: check the
// voter state rather than re-signing blind.

const signers = votable.map(() => new EphemeralSigner())

const signed = await signBlindCspBallots({
  processId: PROCESS_ID, // the MONGO id — the blind endpoints are process-scoped
  authToken,
  client, // VocdoniApiClient satisfies BlindCspApiClient structurally
  ballots: votable.map((q, i) => ({ upstreamId: q.upstreamId!, address: signers[i].address })),
})

// ─── 4-6. Build, relay and poll — once per question ──────────────────────────

for (const [i, result] of signed.entries()) {
  const status = votable[i]
  if (!result.signature) {
    // Per-question failure, reported inline with a stable code.
    // `already_consumed` is terminal; the batch itself only rejects on bad auth.
    console.warn(`CSP refused question ${status.questionId}: ${result.code ?? result.error}`)
    continue
  }

  const question = await client.elections.getQuestion(PROCESS_ID, status.questionId)
  const choices = encodeQuestionBallot(question, [CHOSEN_OPTION_BY_QUESTION[question.id] ?? 0])

  const jobId = await voting.vote({
    processId: result.upstreamId,
    chainId: CHAIN_ID,
    choices,
    signer: signers[i],
    // After the guard above, result satisfies CspSignatureResult. weight and
    // proofType ('ECDSA_BLIND' or legacy 'ECDSA_BLIND_PIDSALTED') come from the sign response verbatim;
    // altering weight breaks the blind signature the chain verifies.
    csp: result,
    // Only for a secret question: buildVotePackage encrypts whenever keys are
    // present and never reads secretUntilTheEnd, so passing them on a cleartext
    // question seals a ballot no keykeeper will ever unseal — the chain accepts
    // it and the scrutinizer drops it at tally.
    encryptionKeys: question.secretUntilTheEnd ? question.encryptionKeys : undefined,
  })

  const job = await client.jobs.waitFor(jobId, { timeoutMs: 90_000 })
  console.log(`Vote cast on question ${question.id} — nullifier:`, job.result?.voteID)
  // ⚠️ This nullifier only exists for THIS session. elections.signInfo() reports
  // no address and no nullifier for an anonymous census — by design, since the
  // CSP never learned either — so it cannot be recovered after a reload.
}

// ─── Helpers (replace with your own) ─────────────────────────────────────────

async function promptForOtp(): Promise<string> {
  throw new Error('Implement promptForOtp() with your own UI')
}
