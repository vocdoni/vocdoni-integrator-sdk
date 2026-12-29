# Reference: @vocdoni/api-client

> ⚠️ **API surface in flux.** Sub-client method names and signatures are actively evolving. Always verify against the current source (`packages/api-client/src/`) rather than recalling from memory.

The typed HTTP client for the Vocdoni SaaS API. Wraps every SaaS endpoint; never talks to the blockchain directly.

```bash
pnpm add @vocdoni/api-client
```

---

## VocdoniApiClient

```ts
import { VocdoniApiClient } from '@vocdoni/api-client'

const client = new VocdoniApiClient({
  apiUrl: 'https://api.vocdoni.io',
  // Optional — string or sync/async getter; resolved and attached as Bearer on every request
  authToken: () => myStore.getToken(),
  // Optional — string or sync/async getter; ?lang= selects the OTP language
  lang: () => i18n.language,
})
```

`ApiClientConfig`:

| Field | Type | Notes |
|---|---|---|
| `apiUrl` | `string` | Base URL of the SaaS API |
| `authToken` | `string \| (() => string \| null)` \| async version | Optional; omit for public (voter) flows |
| `lang` | `string \| (() => string \| null)` \| async version | Optional; appended as a `lang` query param on every request. Drives the language of anything the backend renders for you — above all the 2FA OTP email/SMS from `auth/0` and `auth/resend`. Unset (or resolving to an empty value) sends nothing and lets the backend fall back |

Sub-clients accessed as properties:

```ts
client.elections    // ElectionsClient — the whole /processes resource:
                    //   public reads (get/list/getResults/getQuestion),
                    //   authed writes (create/publish/census/status),
                    //   voter CSP (auth/check/sign/blind-sign/weight),
                    //   vote relay (vote/voteBatch)
client.processes    // DEPRECATED alias of client.elections — removed next major
client.organizations // OrganizationsClient
client.auth         // AuthClient
client.jobs         // JobsClient
```

Plus three methods on the client itself:

`client.info()` (`GET /info`, public) → `{ chainId, version, goVersion }`.
Careful: that `chainId` is the service's CURRENT Vochain chain id, not
necessarily the one a given process's votes sign against — always prefer the
process's own `chainId` from the (public) `elections.get()` read.

`client.setAuthToken(authToken?)` replaces the default Bearer token for subsequent
requests. Like the constructor option, it accepts a string or a sync/async
getter (resolved on every request). Getter failures reject the request rather
than silently sending it unauthenticated.

```ts
client.setAuthToken('new-token')
client.setAuthToken(() => myStore.getToken())
client.setAuthToken() // or setAuthToken(undefined): stop sending the default header
```

The client snapshots the supplied config fields at construction. Use setters
or function-valued options for changes; mutating the original config object
has no effect, and setters never mutate that object. This Bearer token is
separate from the voter's CSP `authToken` passed in auth/check/sign payloads.

`client.setLang(lang)` changes the `lang` config field after construction, for
the voter who switches locale mid-session. It takes the same shapes as the
config field and applies from the next request on — no need to rebuild the
client:

```ts
client.setLang('ca')       // subsequent OTPs arrive in Catalan
client.setLang(undefined)  // stop sending the param; backend falls back
```

A getter (`lang: () => i18n.language`) covers the same ground without any
imperative call, so reach for `setLang()` only when the locale does not live
somewhere the client can read on demand.

### Network helpers and ids

Pure helpers, no request. `VocdoniNetwork` is `'dev' | 'stg' | 'try' | 'prod'`, and
`VOCDONI_NETWORKS` maps each to its `gateway` and `explorer` URLs:

```ts
import {
  isVocdoniNetwork, networkFromChainId, resolveNetwork, explorerVoteUrl, explorerElectionUrl, explorerOrganizationUrl,
} from '@vocdoni/api-client'

networkFromChainId('vocdoni/LTS/1.3') // 'prod' (LTS → prod, STAGE/STG → stg, TRY → try, DEV → dev)
networkFromChainId('vocdoni/TEST/1')  // undefined: unknown chains never fall back to dev
resolveNetwork('stg')                 // 'stg': a network name wins over a chain id
isVocdoniNetwork(env.NETWORK)         // type guard for 'dev' | 'stg' | 'try' | 'prod' (case-sensitive)

// Link builders take a network name or a chain id; undefined when it does not resolve or the id is empty
explorerVoteUrl(process.chainId, voteId)        // {explorer}/verify/{voteId}
explorerElectionUrl(process.chainId, upstreamId) // {explorer}/process/{upstreamId}
explorerOrganizationUrl('prod', address)        // {explorer}/organization/{address}
```

`explorerUrl(networkOrChainId)` returns the bare explorer base URL. `client.network()`
resolves the network of the service's current chain (from `info()`), not of one
process: for links about a process, use `networkFromChainId(process.chainId)`.

Id predicates and address normalization:

- `isProcessId(v)`: a Mongo ObjectID, 24 hex chars, no `0x`.
- `isVochainElectionId(v)`: a question's `upstreamId`, 64 hex chars, optional `0x`.
- `isOrganizationAddress(v)`: 40 hex chars, optional `0x`.
- `normalizeOrganizationAddress(v)`: `0x` + lowercase hex. Idempotent; use it to compare addresses.

Ids interpolated into request paths are percent-encoded, so an id cannot add path
segments, a query or a fragment. An empty, `.` or `..` id throws a `TypeError` before any
request is sent.

---

## Voter CSP surface (`client.elections`)

The voter-facing CSP / two-factor auth flow, anchored directly to a voting
process. All routes are public: the voter is identified by the CSP
`authToken`, never by an API key.

These used to live on a separate `ProcessesCspClient` at `client.processes`,
which now aliases `client.elections` exactly and is **removed in the next major
version**.

Ids to keep straight: `processId` is the process's **Mongo id** (what
`elections.get` takes), and `electionId` in
`sign()` is the **question's** on-chain Vochain id (`question.upstreamId`).

`authStep0` and `resend` send the OTP email or SMS. Set `lang` (or call
`client.setLang(...)`) before step 0 to override the language; otherwise, the
voter receives the notification in the organization's default language.

To test SMS 2FA on dev or staging without a phone, give members a test number:
a backend with `VOCDONI_SMSTESTPREFIXES` set (never production) sends no SMS to
numbers starting with one of its prefixes, and the OTP is the number's last 6
digits (`+442079460123` → `460123`), like Stripe's 4242 card. Cooldowns, attempt
limits and code expiry apply as for real numbers.

Note the full process read (`client.elections.get`) is **public** for
published processes (saas-backend#599; drafts 404 to non-managers, and
`eligibleMemberIds` is stripped) — the voter app reads `chainId` and the
questions from it directly, then uses the CSP routes below.

```ts
// Public single-question read — no API key. Includes choices, ballotProtocol,
// census auth config and (for secretUntilTheEnd questions) encryptionKeys.
const question = await client.elections.getQuestion(processId, questionId)
// question.encryptionKeys — ABSENT until the keykeepers publish the keys;
//                           poll until present before building an encrypted ballot

// Auth step 0 — identify the voter.
// Pass all fields the census requires (see question.census.authFields)
const res0 = await client.elections.authStep0(processId, {
  memberNumber: '42',      // or: name, surname, birthDate, nationalId, email, phone, password
})
// A 'password' auth field takes the member password as its CLIENT HASH, never the
// plaintext: use hashMemberPassword(orgAddress, rawPassword) from @vocdoni/api-client.
// A wrong one fails like an unknown voter (401, error code 40802; see typed errors below).
// A census with `certAuth: true` takes no typed field: step 0 is
// authStep0(processId, { certCode, codeVerifier /*, email | phone when the census has 2FA */ }),
// with the single-use code the certificate gateway returned to the voting page and its PKCE verifier.
// The answer also carries `voterRef`, a stable reference of that voter on the process.
// res0.authToken — verified immediately if question.census.twoFaFields is empty (auth-only)
//               — pending verification otherwise (proceed to step 1)

// Auth step 1 — confirm the 2FA OTP (skip for auth-only censuses)
const res1 = await client.elections.authStep1(processId, {
  authToken: res0.authToken!,
  authData: ['123456'],    // OTP as first element
})

// Resend challenge
await client.elections.resend(processId, { authToken, email: 'voter@example.com' })

// Voter status — census membership, weight and PER-QUESTION eligibility in one
// call. Ineligibility is belongsToProcess=false with HTTP 200, not an error.
const { belongsToProcess, questions, weight } = await client.elections.check(processId, { authToken })
// questions[i] — { questionId, upstreamId, canVote, hasVoted, hasSigned?, votableNow?, reason? }
// hasVoted = the vote is on chain; hasSigned = the CSP authorized it (may not be
// on chain). An anonymous census always reports hasVoted=false: verify its
// nullifier with verifyVotes(). A backend that predates hasSigned omits it and
// reports "signed" as hasVoted.
// votableNow = a sign request made now would pass every CSP check. Absent on a
// backend that predates it (unknown, not false). reason is set only when it is
// false: not_in_census | not_eligible | zero_weight | not_published | canceled |
// closed | signature_limit_reached | not_started | paused | unavailable.

// Get CSP signature over an ephemeral voter address, per question.
// A question's signing slot is consumed on success — it cannot be signed twice.
const { signature, weight } = await client.elections.sign(processId, {
  authToken,
  electionId: question.upstreamId!, // the QUESTION's vochain id, NOT the processId
  payload: signer.address,          // hex Ethereum address from EphemeralSigner
})

// Same, but every question in ONE call — prefer this when casting a whole
// process. Per-question failures are reported inline with a stable `code`;
// the batch itself only rejects on a bad auth token or malformed request.
const { signatures } = await client.elections.signBatch(processId, {
  authToken,
  ballots: [{ upstreamId: question.upstreamId!, address: signer.address }],
})
// signatures[i] — { upstreamId, signature?, weight?, code?, error? }
// ⚠️ Match by `upstreamId`, do not zip: a dropped entry would silently shift
//    every signature onto the wrong question.
// A refused request (sign, sign-batch, blind-point, blind-sign) signs nothing and says why
// in err.data, read with signRefusal(err) → { reason? } | { ballots? } | undefined:
//   ballots — 401 40001, EVERY refused ballot { index, upstreamId, reason } in request order;
//             reason: a check reason (closed, paused, not_eligible…) or unknown_election
//   reason  — the whole request: not_in_census (401 40001 / 404 40018), zero_weight (401 40801),
//             unavailable (400 40037, anonymous voting switched off)
//   undefined — no data (an older backend) or no well-formed ballot: nothing says which was refused
// Malformed ballot entries are skipped; a missing upstreamId reads ''. It also reads a
// VocdoniApiError thrown by another copy of @vocdoni/api-client (matched by err.name).

// Voter's census weight
const { weight } = await client.elections.weight(processId, { authToken })

// Consumed sign info — per-question address/nullifier/timestamp for the
// questions the voter already cast (others omitted)
const { consumed } = await client.elections.signInfo(processId, { authToken })
// ⚠️ `address` and `nullifier` are OPTIONAL — an anonymous census reports
//    neither, because the CSP blind-signs and never learns the address.
```

**Typed voter errors.** A CSP route rejects with a `VocdoniApiError` carrying a stable
`code`. Narrow it with `isApiError`; `data` is typed per code:

```ts
import { ApiErrorCode, isApiError } from '@vocdoni/api-client'

try {
  await client.elections.authStep0(processId, { memberNumber })
} catch (err) {
  if (isApiError(err, ApiErrorCode.CspAuthFailed) || isApiError(err, ApiErrorCode.CensusParticipantNotFound)) {
    // 40802 (401): wrong credentials or unknown voter. Older backends answer 40029 for the unknown one.
  } else if (isApiError(err, ApiErrorCode.VerificationMaxAttempts)) {
    // 40017 (400): too many attempts. err.data?.retryAfter is in seconds.
  } else if (isApiError(err, ApiErrorCode.AttemptCooldown)) {
    // 40103 (401): wait before retrying. err.data.coolDownTime is in milliseconds.
  } else if (isApiError(err, ApiErrorCode.ZeroWeightVoter)) {
    // 40801 (401): the voter's census weight is zero. On a sign route err.data is { reason: 'zero_weight' }.
  } else if (isApiError(err, ApiErrorCode.NotSupported)) {
    // 40025 (400): the challenge can't be delivered: no SMS/email provider on this backend,
    // or this number isn't reachable (a non-test number on a test-prefix-only backend). See err.message.
  }
  throw err
}
```

The vote relay (`POST /vote` and the all-or-nothing batch `POST /votes`) answers 400 · 40187
(`ApiErrorCode.InvalidBallot`) when a plaintext ballot breaks its question's rules: a multichoice
pick count or value out of range, blank combined with another pick, or a singlechoice without exactly
one known value. The error's detail names the rule. Encrypted (`secretUntilTheEnd`) questions are
not checked, so the client's own checks still apply (and a blank vote there marks a whole blank
group to meet `minChoices`, see `references/voting.md`).

### Anonymous census: blind signing

When `process.census.anonymous` is `true`, `sign`/`signBatch` are replaced by
two rounds. Prefer `signBlindCspBallots()` from `@vocdoni/api-voting`, which
wraps both plus the client-side blinding — call these directly only for a
custom flow.

```ts
// Round 1 — one blind point per election. Atomic and idempotent: a repeat
// returns the same tokenR, so this round is safe to retry. Round 2 is not —
// a signed election has spent its nonce, and re-blinding under a fresh secret
// makes the signature you already hold the only usable one.
const { points } = await client.elections.blindPoint(processId, {
  authToken,
  electionIds: [question.upstreamId!],
})
// points[i] — { upstreamId, tokenR?, weight?, code?, error? }
//   tokenR — 33 bytes: X big-endian (32) then an oddness byte. NOT SEC1.
//   weight — pinned here and hashed into the signing key's salt; carry it verbatim.

// Round 2 — the CSP signs bytes it cannot read.
const { signatures } = await client.elections.blindSign(processId, {
  authToken,
  ballots: [{ upstreamId: question.upstreamId!, blindedMessage }],
})
// Same result shape as signBatch. A failed round 2 does not consume the
// election's one-time nonce; `already_consumed` is terminal.
```

`SignFailureCode` (the stable `code` on a failed `signatures[i]`, shared by
`signBatch` and `blindSign`): `already_consumed`, `already_signing`,
`auth_invalid`, `address_mismatch`, `sign_failed` (plus
`blind_request_missing` / `invalid_blinded_message`, which only the anonymous
blind-signing flow produces).

(The backend also exposes `GET /processes/{id}/participants/{participantId}`,
but it is a documented placeholder that always returns `null`, so the SDK does
not wrap it — voters check their own status via `check()`/`signInfo()`.)

**Census type detection** — check `census.twoFaFields` (on the public question
read's `question.census`, or on the integrator backend's process read):
- Empty or absent → auth-only census; step 0 returns a verified token, skip step 1.
- Non-empty → 2FA census; step 0 returns a pending token, confirm with step 1.

---

## ElectionsClient (`client.elections`) — process data & authoring

The voter CSP methods documented above are on this same class. Reads
(`get`, `list`, `getResults`) are **public** for published processes
(saas-backend#599): drafts 404 on `get` and are filtered from `list` unless the
caller is an org manager/admin or a scoped API key, and the PII
`eligibleMemberIds` lists are stripped for non-managers. Writes (create,
publish, status, census) require the API key / JWT.

```ts
// Fetch a process by Mongo id — per-question vochain data lives on questions[]
const election = await client.elections.get(mongoId)
// election.id              — Mongo id (admin endpoints)
// election.orgAddress      — owner org address, 0x-prefixed lowercase hex (the client
//                            normalizes the wire value on read; compare with normalizeOrganizationAddress).
// election.title           — MultiLangString ({ default, [lang]: string })
// election.census          — CensusSpec ({ weighted, authFields, twoFaFields, size?,
//                            totalWeight?, anonymous?, ... })
//   census.anonymous       — set at create time; the CSP then BLIND-signs, so it cannot
//                            link voter → vote. Round-trips on read, and is the only
//                            switch the voter side needs (see "Anonymous census" above).
//   census.size            — member count (response-only; omitted when 0). There is
//                            deliberately NO census type/uri/id over this API: the census
//                            "type" is inferred from authFields/twoFaFields (every
//                            new-model census is CSP-backed).
//   census.totalWeight     — whole-census total voting weight (response-only; equals
//                            size for a non-weighted census — use it for percentages)
// election.questions       — VotingProcessQuestion[]
//   question.upstreamId        — vochain hex id (voting; the `electionId` of CSP check/sign)
//   question.ballotProtocol    — { maxCount, maxValue, uniqueValues, ... }
//   question.secretUntilTheEnd — boolean
//   question.status            — QuestionStatus
//   question.encryptionKeys    — vote-encryption public keys (secretUntilTheEnd only;
//                                absent until the keykeepers publish — poll)
//   question.results           — live QuestionResults ({ voteCount, maxVoters,
//                                finalResults, results?: string[][] }) — single reads
//                                only; a secret question's matrix stays empty until
//                                the keys are revealed; `memos?: string[]` holds the
//                                `openValue` choice's voter memos (manager reads
//                                only, best effort, absent when none);
//                                `blankVotes?`, `totalCensus?`, `identifiedUsers?`,
//                                see QuestionResults below
// election.chainId         — vochain chain id votes are signed against (omitempty).
// election.results         — process-wide VotingProcessResults (published, single read only):
//                            { voteCount, totalCensus?, identifiedUsers? }

// List processes
const { processes, pagination } = await client.elections.list({ orgAddress, page, limit, status })
// List items never resolve question.results (N+1 guard) — use get()/getResults().
// Drafts filter (saas-backend#607): published: true → published only;
// published: false → drafts only (Manager/Admin REQUIRED, 401 otherwise);
// omitted → caller's default view (anonymous: published only; manager: all).
// Don't combine published: false with status — drafts have no on-chain
// question status yet, so that combination returns nothing.

// Get per-question results — public, LIVE tallies (finalResults marks live vs final)
const { voteCount, totalCensus, identifiedUsers, questions } = await client.elections.getResults(mongoId)
// Root: VotingProcessResults flattened (all absent on legacy processes). voteCount is the highest
// question voteCount (a lower bound); totalCensus/identifiedUsers are Manager/Admin-only.
// questions[i] — { questionId, upstreamId, voteCount, maxVoters, finalResults,
//                 results?: string[][] (raw histogram; see ballot protocol),
//                 blankVotes?: string, totalCensus?: number, identifiedUsers?: number,
//                 memos?: string[] (open-value voter memos; manager reads only,
//                                   see question.results above) }

// Admin: create a draft process → returns the draft id (Mongo hex string).
// Text fields (title/description, question & choice titles) may be a plain
// string or a { default, <lang> } language map — plain strings are normalized
// to { default } for you. Each question carries its own type/ballotProtocol.
const draftId = await client.elections.create({
  orgAddress,
  title: 'My election',
  // endDate is required; omit startDate to start immediately on publish.
  endDate: new Date(Date.now() + 2 * 3_600_000).toISOString(),
  // initialStatus: 'PAUSED',  // publish every question paused, to open one by one with
  //                           // status 'ready'. Default 'READY'. update() replaces it: omit it
  //                           // and the draft is back to READY. Reads carry only 'PAUSED'.
  questions: [
    {
      title: 'Approve?',
      // Lowercase only: 'singlechoice' | 'multichoice'. camelCase is rejected
      // (40037 unsupported type). Alternatively pass a raw ballotProtocol
      // (which wins when both are given); omitting both is an error.
      // 'multichoice' requires typeSetup ({ maxChoices, minChoices, uniqueChoices });
      // 'singlechoice' ignores typeSetup.
      // ⚠️ typeSetup.uniqueChoices MUST be false on 'multichoice' — the derived
      // dense 0/1 layout makes it unsatisfiable and the chain would discard
      // every ballot (rejected at submission; dropped at tally if encrypted). create/update reject it, as the API does, and
      // throw on a raw ballotProtocol whose uniqueValues cannot be satisfied.
      // A ranked ballot uses a ballotProtocol instead. See references/voting.md.
      // A choice with blank: true is the explicit blank vote (needs saas-backend#963; older
      // backends drop the flag). One per question (copies of its first blank aside), named types only, never with openValue,
      // never the only choice, and a multichoice needs maxChoices <= the non-blank choices. Its value
      // must be unique. On a secretUntilTheEnd multichoice it becomes a group, see below.
      type: 'singlechoice',
      choices: [{ title: 'No', value: 0 }, { title: 'Yes', value: 1 }],
    },
  ],
})

// Blank on a secretUntilTheEnd multichoice: create/update expand the one blank you send into a
// trailing group of max(minChoices, 1) blanks and drop that question's ballotProtocol when type and
// typeSetup derive it (one they can't express throws). Reads
// return the whole group, and sending it back is fine. See "Blank group" in references/voting.md.

// Admin: publish the draft on-chain. Async — returns { jobId } to poll (or
// { address, status } if already published). publishAndWait does the polling.
// It waits with NO deadline by default (a publish can take ~15 min, hours with many
// questions); pass timeoutMs or signal to bound it. Can reject with 402/409/422:
// see "Pay-per-process billing".
const published = await client.elections.publishAndWait(draftId)
// published.address — on-chain address from the publish job. The per-question
// vochain ids appear as questions[i].upstreamId on the next get(draftId).

// Admin: lifecycle — per-QUESTION status changes (the new model has no
// process-level status route). Async: each returns { jobId } to poll.
const { jobId: sjob } = await client.elections.bulkSetQuestionStatus(mongoId, {
  status: 'paused', // 'ready' | 'paused' | 'ended' | 'canceled'
  questions: process.questions.map((q) => ({ id: q.id })), // omit → all published questions
})
// The job may stay pending ~15 min when the chain drops the tx (up to ~30 min while the organization
// recovers a dropped publish tx), so pass jobs.waitFor a timeoutMs of at least 35 min.
await client.jobs.waitFor(sjob, { timeoutMs: 35 * 60_000 })
// Single question: setQuestionStatus(processId, questionId, status).
// Either may answer 409 · 40905 (ApiErrorCode.QuestionChangePending: a change of this question is
// still being confirmed; retry in a few seconds) and 503 · 50303 while the organization's txs are
// busy (retry after Retry-After). The end-date route answers them too.

// Admin: look up census members by credential, with per-question voted status.
// field is limited to 'email' | 'phone' | 'memberNumber' | 'nationalId'.
const { participants } = await client.elections.participants(mongoId, {
  field: 'memberNumber',
  value: '42',
})
// participants[i] — { memberId, name?, surname?, email?, memberNumber?,
//                     questions: [{ questionId, upstreamId?, hasVoted, hasSigned?, hasVotedUnknown? }] }
// hasSigned: the CSP signed the ballot; hasVoted: the vote is on chain; hasVotedUnknown: the chain
// could not be asked, so hasVoted=false does not mean "not voted".
// Same refusals as voters() below: 403 · 40049 for an anonymous census; 409 · 40915 while a
// secretUntilTheEnd question is published and not every published question has ended.

// Admin: who voted. One entry per member the CSP signed for on any published question, latest
// signature first (an overwrite moves the member back to the top), same entry shape as above with
// every question in scope. Manager/Admin, or an API key with both voting:write and members:write.
// page/limit (10, max 100) and an optional questionId (400 when it names no published question). A member deleted since keeps
// only memberId and questions.
// "Realtime" is polling: the backend caches nothing, so re-read page 1 every few seconds while the
// voting is open. Walking later pages during the voting can repeat or skip a member as new
// signatures reorder the list; pagination.totalItems is exact, and so is a re-read after the end.
const refresh = async () => {
  try {
    const { voters, pagination } = await client.elections.voters(mongoId, { page: 1, limit: 50 })
    render(voters, pagination.totalItems) // your UI
  } catch (err) {
    // an anonymous census is never listed; 40915 clears after the end, so polling goes on. Anything
    // else (a 401, a missing scope, a bug in render) is reported, and polling goes on for transient errors
    if (isApiError(err, ApiErrorCode.VotersListAnonymous)) clearInterval(timer)
    else if (!isApiError(err, ApiErrorCode.VotersListNotYetAvailable)) console.error(err)
  }
}
const timer = setInterval(refresh, 10_000) // clearInterval(timer) once the process ended
void refresh() // the first read, without waiting for the interval
// In React, with react-query:
//   useQuery({ queryKey: ['voters', mongoId], refetchInterval: 10_000,
//     queryFn: () => client.elections.voters(mongoId, { page: 1 }) })
// Refusals: 403 · 40049 (ApiErrorCode.VotersListAnonymous) for an anonymous census, never listed;
// 409 · 40915 (ApiErrorCode.VotersListNotYetAvailable) while a secretUntilTheEnd question is
// published and not every published question is ENDED/RESULTS/CANCELED — retry after the end.

// Admin: append org members to a PUBLISHED process's census (append-only;
// drafts 409 — edit those via update()). jobId tracks the async on-chain
// maxCensusSize bump when one is needed; absent when no election can grow
// (only READY/PAUSED questions are resized), so skip waitFor then.
// The resize job may stay pending ~15 min when the chain drops the tx (up to ~30 min while the
// organization recovers a dropped publish tx), so pass jobs.waitFor a timeoutMs of at least 35 min.
const { added, jobId } = await client.elections.addCensusMembers(mongoId, ['m-1', 'm-2'])
if (jobId) await client.jobs.waitFor(jobId, { timeoutMs: 35 * 60_000 })

// Admin: publish-readiness dry-run (GET /processes/{id}/validation).
const { valid, errors } = await client.elections.validate(mongoId)

// Admin: validate a census spec before wiring it to a process
// (POST /processes/census/validation; resolves an OK string, 400s with detail).
await client.elections.validateCensus({ orgAddress, census: { authFields: ['memberNumber'] } })
// A 400 with 40037 (ApiErrorCode.InvalidData) carries CensusValidationErrorData in err.data
// (typed as a union with SignRefusalData: narrow with 'duplicates' in err.data):
// memberIds (members that pass), duplicates, missingData, notFound, each string[] | null.

// Drafts: update(id, draft) PUTs the same shape as create and resolves void
// (re-get() for the stored shape; 409 once published). delete(id) removes it.
// The PUT replaces the whole draft, `addOns` and `initialStatus` included: resend them on every update.
// signInfo(id, { authToken }) → { consumed: [{ questionId, nullifier, … }] },
// one entry per question the voter already cast.

// Relay a vote (called internally by VotingClient — you rarely call this directly)
const { jobId } = await client.elections.vote({ txPayload })

// Relay a BATCH of signed votes in one call (POST /votes, saas-backend#610;
// used internally by ElectionProvider.vote()). At most 100; the backend
// validates the batch synchronously and accepts or rejects it AS A UNIT, so a
// rejection relays nothing — this closes the half-voted window of relaying a
// multi-question process envelope by envelope. One job covers the batch.
const { jobId } = await client.elections.voteBatch({ votes: [{ txPayload }, ...] })

// Is a vote on chain? POST /votes/verify (public), at most 100 nullifiers, one
// entry per nullifier in request order (echoed as bare lowercase hex). Unknown
// → verified=false; an unreachable chain throws (500) instead of "not voted".
// The nullifier of a vote you cast: voteNullifier(signer.address, upstreamId)
// from @vocdoni/api-voting.
const { votes } = await client.elections.verifyVotes([nullifier])
// votes[i] — { nullifier, verified, processId?, blockHeight?, date?, txHash? }
```

---

## OrganizationsClient (`client.organizations`)

The organizer-side surface used to set up an election before anyone votes. Only
relevant for admin/integrator flows (an API key with `managed:write` +
`members:write`); voter apps never touch these.

```ts
// Organizations: managed orgs, members, groups, and reads.
const org = await client.organizations.createManaged({ name: 'Acme', type: 'company', website })
// Member `weight` is a DECIMAL string ('2'), unlike the bare-hex `weight` of the
// CSP voter routes. A new member without one weighs 1. A JSON number is rejected
// with a 400. Weights only count in a census created with `weighted: true`,
// which needs a plan that allows weighted voting.
// Member `password` is write-only and takes the same client hash as auth step 0
// (never the plaintext, which is a 400); reads report `hasPassword` instead.
// `hashMemberPassword(orgAddress, password)` from @vocdoni/api-client produces that value.
const members = [{ memberNumber: '1', name: 'Alice', weight: '2' }]
const { jobId } = await client.organizations.addMembers(org.address, members, { async: true })
if (jobId) await client.jobs.waitFor(jobId) // progress in job.result.added/total/progress
const { groups } = await client.organizations.listGroups(org.address)         // auto "All members" group
// Create or update ONE member. A field left out of an update keeps its stored
// value (for `weight` only since saas-backend v3.1.2; earlier it resets to 1). Resolves to { id, censusJobIds?, errors? }, not the member.
const { id, censusJobIds } = await client.organizations.upsertMember(org.address, { id: memberId, weight: '3' })

// Census: there is no standalone census resource — a process embeds its CSP
// census on create, built from a member group (or explicit memberIds).
const draftId = await client.elections.create({
  orgAddress: org.address,
  census: { groupId: groups[0].id, authFields: ['memberNumber'] }, // + twoFaFields for OTP
  title: 'Board election',
  endDate,
  questions,
})

// Integrator status and usage (also callable with a scoped API key, scope quota:read).
const { enabled, usage } = await client.organizations.getIntegratorInfo()
// usage  — { managedOrgs, sentVotes, sentSMS, sentEmails }
// `limits` and `usage.managedProcesses` are gone; see "Pay-per-process billing".

// API keys (integrator-only, /integrator/organizations/{addr}/apikeys routes):
const key = await client.organizations.createApiKey(org.address, {
  label: 'ci', scopes: ['quota:read', 'managed:write'],
})
// key.secret — the vsk_-prefixed plaintext, returned ONCE and never retrievable again
// listApiKeys(addr) returns metadata only; revokeApiKey(addr, keyId) disables permanently.
```

`OrganizationsClient` also covers groups CRUD, meta, and
list-reads (censuses). `getSubscription` / `listPlans` are still exported, but the backend routes they call now return 404: do not use them. See `packages/api-client/src/organizations.ts`
for the full set — the live `integration/full-flow.itest.ts` drives the whole flow end to end.

---

## Pay-per-process billing

Each process is priced from its eligible voters and its `addOns`, and paid from a
prepaid wallet (EUR cents, VAT excluded). Drafts are free, and so is a process of up
to 25 voters with no add-ons. Quoting never charges. Only a verified Stripe top-up adds
money to a wallet; publishing or buying census headroom only debits one, and a paid draft
that is deleted, or a publish that fails for good, credits its payment back (`creditBack`). Above
50 000 voters a process is quote-only and cannot be paid self-service.

```ts
// Quote a process: { lines, totalCents, quoteRecommended, quoteRequired, currency, paymentStatus?,
// signedCertificatePaid, signedCertificateDueCents? }
const price = await client.elections.getPrice(draftId)

// Public calculator: no auth, no draft. Branding and customUrl are priced as requested.
const quote = await client.pricing({ voters: 1200, emailTwoFA: true })
```

**Publish refusals** (`publish` / `publishAndWait`), all `VocdoniApiError` with `code`:

| Status · code | Meaning | What to do |
|---|---|---|
| 402 · 40178 | Standard org's wallet is short; `data` is `PaymentRequiredData` (quote + `balanceCents`, `shortfallCents`) | `checkout(id, { returnURL })`: embedded Stripe top-up for the shortfall. The webhook credits the wallet and publishes the draft |
| 402 · 40175 | Managed org; its integrator's wallet is short; `data` `{ requiredCents, availableCents }` | The integrator tops up its own wallet (`topUpWallet`), then publishes again |
| 402 · 40183 | Managed org's spend cap reached; `data` `{ capCents, spentCents, requiredCents }` (may be absent) | Raise or lift it with `updateManaged` |
| 409 · 40177 | A top-up checkout is open for the draft | Pay it, or `cancelCheckout(id)` and publish again |
| 422 · 40176 | Census above 50 000: quote-only, no payment route | Handle out of band; the API cannot take payment |

```ts
import { ApiErrorCode, isApiError } from '@vocdoni/api-client'

try {
  await client.elections.publishAndWait(draftId)
} catch (err) {
  if (!isApiError(err, ApiErrorCode.PaymentRequired)) throw err
  // Standard org, wallet short: show the embedded checkout, the webhook publishes the draft
  const { clientSecret } = await client.elections.checkout(draftId, { returnURL })
}
```

- `checkout(id, { returnURL, locale? })` (Admin JWT only) opens or reuses a top-up for the
  shortfall (at least €1). It answers 400 when the process is free or the wallet already
  covers it (publish directly), 403 · 40181 for a managed org, 422 · 40176 above 50 000
  voters, and 409 · 40177 when the draft is already paid or its last checkout is being credited.
- `getCheckout(id)` reports the payment (`status`: `pending` | `paid` | `failed` | `refunded`,
  404 when none). Poll it for display only; the draft's published state is what matters.
- `cancelCheckout(id)` expires the open session. A repeat is a 404.
- **Census growth.** A census write that grows a paid process (`addCensusMembers`, or a
  member or group change that grows a group-backed census) is refused when the growth is
  not covered: a standard org, or a managed org whose integrator wallet covers `dueCents`,
  gets 402 · 40178 with a `CensusGrowthQuote` (`isCensusGrowthQuote(err.data)`; `dueCents`
  is the difference). A managed org whose integrator wallet is short gets 402 · 40175
  `{ requiredCents, availableCents }`. Past 50 000 voters it is 422 · 40176, and while the
  payment is in flight it is 409 · 40177.
- `censusCheckout(id, { censusSize, returnURL })` buys that difference. When the wallet
  covers it, the difference is debited at once: `amountCents` is what was debited and
  `sessionId`/`clientSecret` come back empty. Otherwise a standard org gets a top-up for
  `max(shortfall, €1)`; the headroom is debited when the webhook credits it, so retry the
  census write after. A managed org gets 402 · 40175, or 402 · 40183 at its spend cap. An
  API key may only take the debit path: its top-up branch is refused with 403 · 40157.
- **Draft `addOns`.** `{ signedCertificate?, customUrl?, branding? }` on `create` and
  `update`. The 2FA add-ons come from `census.twoFaFields`, not from here. Adding
  `branding` or `customUrl` to a draft already paid without it is 409 · 40177, unless the
  organization has already paid for that add-on.
- **Signed certificate after publishing.** `buySignedCertificate(id)` debits the signed results
  certificate of a published process, open or ended, from the wallet and returns
  `{ amountCents, currency }` (0 when already paid, so a retry is safe). Admin, or a
  `voting:write` key. It never opens a checkout: on 402 · 40178 top the wallet up by
  `data.shortfallCents` (`topUpWallet`, €1 minimum) and call again. A managed org gets
  402 · 40175 or 40183, and a draft 409 · 40910 (`ApiErrorCode.ProcessIsDraft`; select it with
  `addOns`). 503 · 50302 is busy: call again. 409 · 40901 is final: the organization is being deleted.
  Gate on `getPrice(id).signedCertificatePaid`, not on the quote's
  `signedCertificate` line; `signedCertificateDueCents` is the price while unpaid.

**Wallet** (`client.organizations`):

```ts
const { balanceCents, history, pagination } = await client.organizations.getWallet(orgAddress, { page, limit })
const { clientSecret, amountCents } = await client.organizations.topUpWallet(orgAddress, {
  amountCents: 5_000, // €1 to €100 000; Stripe adds VAT on top
  returnURL,
})
```

`getWallet` is for Admin/Manager, or a `quota:read` key of that same org. `topUpWallet` is
Admin JWT only, and the balance moves only when the webhook credits it. A managed org has no
wallet: both answer 403 · 40181 to a session. An API key of another org (e.g. the integrator's
key on a managed org) gets 403 · 40157 first.

**Spend caps** (integrator): `updateManaged(orgAddress, { spendCapCents })` sets the cap in
EUR cents, and `null` lifts it. It takes an admin JWT or a `managed:write` key, and answers 404
for an org this integrator does not manage. `listManaged()` items carry `spendCapCents` and
`spentCents`. A debit past the cap is refused with 402 · 40183 before anything is charged.

---

## JobsClient (`client.jobs`)

Async outcomes, unified: vote relays, publishes, status changes AND member/census
imports all return a `jobId` polled here (the old
`organizations.listJobs`/`getMembersJob`/`waitForMembersJob` methods and their
`/organizations/{addr}/…` routes are gone).

```ts
// One-shot status check
const job = await client.jobs.get(jobId)
// job.status  — 'pending' | 'completed' | 'failed'
// job.type    — 'relay_vote' | 'relay_votes' | 'publish_process' | 'set_process_status'
//               | 'set_process_census' | 'org_members' | 'census_participants'
//               | 'publish_voting_process'
// job.result?.voteID — vote nullifier (relay_vote jobs)
// job.result?.nullifier/processId — seeded at creation on relay jobs: readable while PENDING
// job.result?.votes — relay_votes only: per-envelope outcomes in request order, each
//   { processId, nullifier, status, voteID?, error? }. The job completes only when EVERY
//   envelope landed and fails otherwise — a failed job still carries the array.
// job.result?.added/total/progress — import counters (org_members / census_participants jobs)
// job.result?.questions — set_process_status/set_process_census: per-question { questionId, status?, error?, noOp? }
//   in target order; noOp = no tx sent. A census job fails if any resize failed; the rest still apply.
// job.errors — error detail lines (e.g. "line 3: invalid email" on imports)

// Poll until terminal state
const job = await client.jobs.waitFor(jobId, {
  intervalMs: 1000,        // default 1000: first wait, grows x1.5 per pending poll (up to 20% shorter, jitter)
  maxIntervalMs: 5000,     // default 5000 (or intervalMs when larger): cap of the wait
  timeoutMs: 300000,       // default 300000 (5 min); org-tx jobs (status change, census resize) can
                           //   stay pending ~15 min, ~30 while a dropped publish tx is recovered: pass >= 35 min
  maxFailingMs: 60000,     // default 60000: give up after polls fail this long in a row
  signal,                  // optional AbortSignal
  expectType: 'relay_vote', // optional: throw if the completed job.type differs
  onPoll: (j) => {},       // optional: observe every polled state (e.g. relay_votes
                           //   entries settling one by one while the job is pending)
})
// throws JobFailedError if job.status === 'failed'
// throws Error on timeout, or on job.type mismatch when expectType is set
// retries transient poll failures (network, 429, 502, 503, 504), waiting at least their
//   Retry-After, until the deadline or maxFailingMs since the last answered poll, then
//   rethrows the last one; any other poll error (e.g. 404, invalid URL) is thrown at once

// Admin: paginated org job history (GET /jobs — orgAddress is required)
const { jobs, pagination } = await client.jobs.list({
  orgAddress, type: 'org_members', page: 1, limit: 10,
})
```

`JobFailedError` carries the full `JobStatusResponse` on `error.job`; its message
joins `job.errors` when present.

---

## AuthClient (`client.auth`)

The **normal SaaS user** auth flow: a signed-up user logs in with email/password
to get a JWT, then drives the SDK under their own organization (create processes,
etc.). This is distinct from the **integrator** flow (a `vsk_…` API key passed as
the client's `authToken`, used to manage orgs), and from the **voter** CSP flow
(the CSP `authToken` routes on `client.elections`).

```ts
const session = await client.auth.login('user@example.com', 'secret')
// session.token   — JWT; feed it back as the client's Bearer to authenticate calls:
//                   new VocdoniApiClient({ apiUrl, authToken: () => session.token })
// session.expirity — expiry timestamp (the API's field spelling)

// Re-issue using the current token (no refresh token exists — the client must
// already be sending the JWT as Bearer).
const refreshed = await client.auth.refresh()

// Organizations the logged-in user belongs to:
const { addresses } = await client.auth.addresses()
```

---

## Vote and question state

Pure functions that derive what the statuses alone don't say. Both take a process
as `client.elections.get` returns it; a raw wire `READY` is accepted and reads as `ONGOING`.

```ts
import {
  deriveVoteState, deriveQuestionState, isQuestionByQuestion, isTerminalQuestion,
  type VoteState, type QuestionState,
} from '@vocdoni/api-client'

deriveVoteState(process, now?: Date, remembered?: ReadonlySet<string>): VoteState
// First match wins:
// 'draft'    — not published
// 'ready'    — published with no questions ('closed' after the scheduled end)
// 'canceled' — every question is CANCELED
// 'closed'   — every question is over (terminal status or an endedAt), or the scheduled
//              end (resolveEndDate) has passed, whatever the stored statuses say
// 'ready'    — before startDate
// 'live'     — a question is open
// 'paused'   — started and no question is open
// A question-by-question vote differs from 'ready' down:
// 'live'     — a question is open, or none is but one is already over (between questions)
// 'paused'   — started, none open, and a PAUSED question was open before: one of
//              `remembered` if any of those is paused, else any with votes
// 'ready'    — otherwise: no question opened yet

deriveQuestionState(question, process, now?: Date): QuestionState
// First match wins:
// 'canceled'  — status CANCELED
// 'notOpened' — the vote seems to have ended before this question opened (see below)
// 'closed'    — terminal status or an endedAt, or the process's scheduled end has passed
// 'open'      — ONGOING (startDate is not checked)
// 'paused'    — PAUSED with votes
// 'toOpen'    — anything else; a PAUSED question with no votes cannot be told from one never opened

isQuestionByQuestion(process): boolean   // process.initialStatus === 'PAUSED'; false for null/undefined
isTerminalQuestion(question): boolean    // status is ENDED, RESULTS or CANCELED (raw READY is not)
```

`now` defaults to `new Date()`; pass server time to stay off the local clock.

`notOpened` needs a question-by-question vote and a question with no votes
(`results.voteCount`). The question is then `notOpened` when its stored status is still
`PAUSED` past the scheduled end, or when the vote is over and it closed in the vote's last batch
with at least one other question: ending a vote closes its questions about a block
apart, so the batch is the latest `endedAt` plus every earlier one less than 25 s
from the next. A question that closed alone is `closed`.

Treat `notOpened` as a best guess, since the API keeps no opened-at time:

- A question that was open but got no votes reads `notOpened` if it closed in the last
  batch. So does one closed by hand within 25 s of another end (a canceled question
  counts too), and it can turn from `closed` to `notOpened` once the vote is over.
- A question never opened reads `closed` once the chain ends it on schedule and its
  stored status syncs to `ENDED` or `RESULTS` (no `endedAt` is recorded then), or when a
  resent transaction ends it more than 25 s from the rest of its batch.

Use `deriveQuestionState` for question-by-question votes only. In an all-at-once vote a
paused question with no votes reads `toOpen`, though it was open from the start.

Vote counts come with `results`, which only the single read carries, so a list item
looks as if nobody voted. Call `deriveQuestionState` on the single read: on a list
item it never gives `paused`, and gives `notOpened` for questions that had votes. The
single read also omits a question's `results` when its tally could not be read: then
its votes are unknown, not zero, so read again before trusting the state.
`deriveVoteState` works on list items, except that it reads a paused
question-by-question vote as `ready` or `live` unless `remembered` holds the ids of
the questions the caller paused.

### Settlement

```ts
import { resultsFinal, isSettledProcess } from '@vocdoni/api-client'

resultsFinal(process): boolean       // every question that is not CANCELED has results.finalResults === true
isSettledProcess(process): boolean   // every question is over and resultsFinal(process);
                                     // false for null/undefined or a process with no questions
```

A settled process will not change any more, so it is the point to stop polling. A
question is over with a terminal status or an `endedAt`. Neither function takes a `now`: the
scheduled end is ignored, so a device clock ahead of the server cannot settle a vote early.

`resultsFinal` skips `CANCELED` questions only, and is true when no other is left. A
question the vote ended before it opened is not skipped: the chain finalises it too, a block
or more after it ends.

A question without `results` is not final. Only the single read carries `results`,
so call both on the single read: a list item reads as not settled unless every question is
`CANCELED`.

---

## Key types from @vocdoni/api-types

```ts
import type { VotingProcessResponse, VotingProcessQuestion, BallotProtocol } from '@vocdoni/api-types'

// Discriminated union on `published`: drafts may lack both dates; published
// processes always carry endDate (startDate backfill merged in saas-backend#586;
// processes published before it may still lack startDate). Narrow before reading dates.
type VotingProcessResponse = DraftVotingProcessResponse | PublishedVotingProcessResponse

interface VotingProcessBase {
  id: string                          // Mongo ObjectID (admin endpoints, getResults) — never 0x-hex
  orgAddress: string                  // owner org address, 0x-prefixed lowercase hex (normalized by
                                      // the client on read; compare with normalizeOrganizationAddress)
  title: MultiLangString              // { default, [lang]: string }
  description?: MultiLangString
  census: CensusSpec                  // { weighted?, authFields?, twoFaFields?, ... }
  questions: VotingProcessQuestion[]
  endedAt?: string                    // when it really ended (early or cancelled); show endedAt ?? endDate
                                      // — resolveEndDate(process) from @vocdoni/api-client does this
                                      // (and ignores an endedAt before startDate).
                                      // ABSENT does not mean "ran to schedule": also omitted while any
                                      // question is open or before a historical process is backfilled
  initialStatus?: 'PAUSED'            // published with every question paused (question by question);
                                      // absent for the default. Set at publish: later status changes
                                      // don't move it
}
interface DraftVotingProcessResponse extends VotingProcessBase {
  published: false
  startDate?: string
  endDate?: string
}
interface PublishedVotingProcessResponse extends VotingProcessBase {
  published: true
  startDate: string
  endDate: string
  results?: VotingProcessResults      // process-wide counters; single read only (never on list items)
}

interface VotingProcessQuestion {
  id: string
  upstreamId?: string                 // on-chain vochain hex id (voting; `electionId` of CSP check/sign)
  title: MultiLangString
  choices: Choice[]                   // { title, value, meta? } — see "Extended choice info" below
  ballotProtocol: BallotProtocol
  type: string                        // 'singlechoice' | 'multichoice' when created with a named
                                      // type; empty for raw-ballotProtocol questions
  typeSetup?: QuestionTypeSetup       // { minChoices, maxChoices, uniqueChoices }
  secretUntilTheEnd: boolean
  endedAt?: string                    // when this question really ended (early or cancelled);
                                      // questionsEndedAt(qs) = latest of a set, once all have one
  status: QuestionStatus              // 'UPCOMING' | 'ONGOING' | 'ENDED' | 'CANCELED' | 'PAUSED' | 'RESULTS' | 'PROCESS_UNKNOWN'
                                      // wire may say 'READY' for live; the client normalizes it to 'ONGOING' on read
  metadata?: Record<string, unknown>  // free-form creator bag; its `choices` key is SDK-recognized
  encryptionKeys?: EncryptionKey[]    // secretUntilTheEnd only; ABSENT until keykeepers publish — poll
  results?: QuestionResults           // live tally — single reads only (never on list items)
}

// Live per-question tally (single reads + getResults; finalResults marks live vs final)
interface QuestionResults {
  voteCount?: number
  maxVoters?: number                  // on-chain maxCensusSize
  finalResults?: boolean
  results?: string[][]                // raw histogram; absent until a tally exists (secret
                                      // questions stay empty until key reveal)
  blankVotes?: string                 // blank choice's tally, same unit as results (weight on a
                                      // weighted census); absent with no blank or no tally yet
  totalCensus?: number                // min(maxVoters, census size, eligibility subset), in voters;
                                      // abstentions = max(totalCensus - voteCount, 0). Manager/Admin-only
  identifiedUsers?: number            // voters who logged in while eligible, frozen at close; can be
                                      // below voteCount. Manager/Admin-only, absent on legacy processes
  memos?: string[]                    // open-value voter memos; manager reads only, best effort
}

// Process-wide counters: `results` on a published single read, flattened (all optional) at the
// root of getResults(); absent on legacy processes
interface VotingProcessResults {
  voteCount: number                   // highest question voteCount: a lower bound on distinct voters;
                                      // questions may have different electorates, don't subtract it
  totalCensus?: number                // current census size; clamp differences at 0. Manager/Admin-only
  identifiedUsers?: number            // distinct voters who logged in while eligible for any question.
                                      // Manager/Admin-only
}

// Voter status for a process (client.elections.check)
interface ProcessCheckResponse {
  belongsToProcess: boolean
  questions: ProcessQuestionStatus[]  // { questionId, upstreamId?, canVote, hasVoted, hasSigned?, votableNow?, reason? }
                                      // reason: QuestionNotVotableReason | string, set only when votableNow is false
  weight?: string                     // hex census weight
}

interface BallotProtocol {
  maxCount: number          // ballot length (number of fields)
  maxValue: number          // max value per field
  uniqueValues: boolean     // values must be unique (ranked voting)
  maxTotalCost: number
  maxVoteOverwrites: number
  costExponent: number
  costFromWeight: boolean
}

interface CensusInfo {
  type?: string
  authFields?: string[]       // fields required at auth step 0
  twoFaFields?: string[]      // empty/absent → auth-only (no 2FA)
}
```

---

## Extended choice info (image + description)

A choice can carry an illustrative image and a longer description. The API has
nowhere to store this on a choice (`db.Choice` is `{Title, Value}`), so it lives
on the **parent question**, in its free-form `metadata` bag under `choices`,
keyed by choice `value`:

```ts
// What you WRITE (create/update): on the question, not the choice
{
  title: { default: 'How do you eat it?' },
  choices: [{ title: { default: 'With skin' }, value: 0 }, …],
  type: 'singlechoice',
  metadata: {
    choices: [
      { value: 0, description: 'Unpeeled', image: 'https://cdn.example/a.jpeg' },
      { value: 1, image: { default: 'https://…/full.jpg', thumbnail: 'https://…/t.jpg' } },
    ],
  },
}
```

On **read**, every question-bearing endpoint — `elections.get`,
`elections.list` and `elections.getQuestion` — folds those entries onto the
matching choice as `choice.meta`, so components read it straight off the
choice:

```ts
interface ChoiceMeta {
  description?: string
  image?: { default?: string; thumbnail?: string }
  [key: string]: unknown   // creator-defined keys ride along untouched
}

interface Choice {
  title: LocalizedInput
  value: number
  meta?: ChoiceMeta   // response-only, client-derived — writing it here is ignored
}
```

Rules:

- `image` is tolerated in both stored shapes — a plain URL string is normalized
  to `{ default: url }`, an object is passed through.
- `description` and `image` are the recognized keys and get validated (an
  unusable one is dropped). **Any other key on the entry is carried over
  verbatim**, so a custom `QuestionChoice` slot can read it off `choice.meta`.
  The `value` join key is the one thing stripped — it identifies the choice, it
  is not part of its meta.
- An entry carrying only creator-defined keys still produces a `choice.meta`;
  it just does not count as "extended" for presentation purposes.
- Entries whose `value` matches no choice are ignored; a question with no
  `metadata.choices` leaves every `choice.meta` undefined (and so renders the
  basic, non-extended presentation in `@vocdoni/react-components`).
- `ipfs://` URLs are stored as-is and resolved to a gateway URL by the display
  layer, not by the client. Empty and whitespace-only strings are likewise
  dropped by the display layer, not the client — `choice.meta` holds what was
  stored.
- The mapping is exported as `normalizeQuestionChoiceMeta(question)` for anyone
  normalizing raw wire data by hand (it also runs inside `normalizeVotingProcess`).

---

## Cross-references

- [[vocdoni-integrator-sdk]] — vote flow overview
- [[voting]] — `buildVoteTransaction`, `VotingClient`, choices format
- [[react]] — `ClientProvider` wraps `VocdoniApiClient` for React apps
