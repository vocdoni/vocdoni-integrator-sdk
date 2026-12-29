# @vocdoni/api-types

## 2.12.0

### Minor Changes

- e35378a: Buy the signed results certificate after publishing with `elections.buySignedCertificate(processId)`. `ProcessPriceResponse` gains `signedCertificatePaid` and `signedCertificateDueCents`, and `ApiErrorCode` gains `ProcessIsDraft` (40910).
- ebd2311: List the voters of a voting process (vocdoni/saas-backend#1028).

  - `@vocdoni/api-client`: `elections.voters(id, { page?, limit?, questionId? })` reads `GET /processes/{id}/voters`: the members the CSP signed a ballot for, latest signature first, with each question's `hasSigned` / `hasVoted` / `hasVotedUnknown`. Manager/Admin, or an API key with both `voting:write` and `members:write`. The backend caches nothing, so polling page 1 follows the voting. `elections.participants` now gets the same refusals: 403 · 40049 for an anonymous census, 409 · 40915 while a secret-until-the-end question is published and not every published question has ended.
  - `@vocdoni/api-types`: `ProcessVotersParams`, `ProcessVotersResponse`, `hasVotedUnknown?` on `ProcessParticipantQuestionVote` (also sent by `/participants`), and `ApiErrorCode.VotersListAnonymous` (40049, 403: anonymous census) and `ApiErrorCode.VotersListNotYetAvailable` (40915, 409: a secret-until-the-end question is published and not every published question has ended).

## 2.11.0

### Minor Changes

- 22f841f: `ApiErrorCode.NotSupported` (40025): CSP auth step 0 and resend answer it when the challenge can't be delivered, instead of accepting a code that is never sent: the backend has no SMS or email provider, or it can't reach this number (a non-test number on a backend that only sends to SMS test prefixes). `err.message` says which. It is the same code a backend without certificate gateway keys returns for certificate auth.
- 4fc1d00: CspAuth: server-driven resend countdown, the code step's own refusals, and es/ca translations

  - `auth0` and `resend` return the server's `coolDownTime` (ms); the code step counts down from it and
    disables the resend button (`resendDisabled` slot prop), also after a 40103 (`CspCooldownError`).
  - Words saas-backend's code refusals: 40104 wrong code, 40105 locked, 40106 expired (also on a resend),
    40107 a code from an earlier, expired message. 40001 stays for older backends.
  - A recognised refusal is thrown as `CspAuthError` and shown as worded, without the "Failed to resend
    code" prefix. A 40103 with a wait says the seconds left.
  - Adds Spanish (es) and Catalan (ca) translations for the CSP section.

- cba8636: Support the scheduled maintenance window (vocdoni/saas-backend#872).

  - `@vocdoni/api-types`: `InfoResponse` gains `maintenance?: { from: string; until: string }` (present until the window ends); `ApiErrorCode.Maintenance` (50304) is exported.
  - `@vocdoni/api-client`: `VocdoniApiError.maintenance` carries the `X-Maintenance-Window` a refused write announced (`parseMaintenanceWindow` is exported too), next to the existing `retryAfterMs`. `jobs.waitFor` reads the window from every poll and, when it starts before the deadline, waits `timeoutMs` past its end, so jobs the backend holds through the window (votes relayed by `ElectionProvider` included) no longer time out. No option to pass. The window is compared against the server clock when the poll's `Date` header is readable (browsers need the API to expose it through CORS), so a skewed device clock does not cancel the extension.

## 2.10.0

### Minor Changes

- a0ce355: Carry the ballot protocol minimums `minValue` and `minTotalCost` (optional, absent means no minimum) on `BallotProtocol` and `VoteType`, and refuse a ballot below them before it is encoded: `encodeBallot`, `encodeQuestionBallot` and `validateSelections` throw a `BallotMinimumError`, and `questionSelectionRange` raises a dense multichoice's minimum picks to `minTotalCost`. The chain drops an encrypted ballot below a minimum at tally without telling the voter, so this check is what protects secret elections.
- bb5f9d5: Add `totalCensus` and `identifiedUsers` to `QuestionResults`, and a process-wide `VotingProcessResults` (`voteCount`, `totalCensus`, `identifiedUsers`), flattened at the root of `VotingProcessResultsResponse` and as `results` on a published process read. `QuestionResults.abstentions` is removed, as the backend no longer sends it. Its replacement means something different: `max(totalCensus - voteCount, 0)` counts every eligible voter who didn't vote and changes live (a revocation lowers `totalCensus`), while the old field counted only voters who logged in without voting, frozen at close. For that meaning, start from `identifiedUsers`, which can be below `voteCount`.

## 2.9.0

### Minor Changes

- 7c5a2e9: `QuestionResults` (and so `VotingProcessQuestionResults`) declares `blankVotes?: string`, the tally of the question's blank choice in the same unit as `results`, and `abstentions?: number`, the voters who logged in while eligible for the question and haven't voted it, frozen when it ends. Both are absent when the backend can't give them: no blank choice or no tally yet, and for abstentions a transient count failure or a legacy process. Needs saas-backend#973.
- 0ac2d75: A refused `sign`, `sign-batch`, `blind-point` or `blind-sign` now says why (saas-backend#906). `@vocdoni/api-types` adds `SignRefusalData` (`{ reason?, ballots? }`, never both), `SignRefusal` (`{ index, upstreamId, reason }`) and `SignRefusalReason` (the check's reasons plus `unknown_election`), types the `data` of 40001, 40018 and 40801 as `SignRefusalData | undefined`, and adds `SignRefusalData` to the `data` of 40037. `@vocdoni/api-client` adds `signRefusal(err)`, which reads it from any `VocdoniApiError` (including the 400 40037 `unavailable` of a blind round, and one thrown by another copy of the package), skips malformed ballot entries, reads a missing `upstreamId` as `''`, and returns `undefined` when the error carries no reason and no well-formed ballot.

  `vote()` reads the refusal instead of re-checking. A sign batch refused with `data.ballots` drops exactly the refused questions, lists the ones given a ballot in `droppedQuestions` with the CSP's reason, and signs the rest once; it relays the stored txs alone when nothing else is left. With none stored, it throws `NoOpenQuestionError` (each refused question with its reason) when every reason says the question is not open (`closed`, `canceled`, `paused`, `not_started`, `not_published`), and rethrows the refusal otherwise. A ballot with no `upstreamId` maps by its index only outside an anonymous census, where a blind-sign index does not match the request. A whole-request `data.reason` (`not_in_census`, `zero_weight`, `unavailable`, even sent with `ballots`), a refused ballot outside the batch, or a second refusal is thrown with its `data`. A 401 with no `data` (an older backend), or with no well-formed ballot, keeps the re-check of the previous release.

  `<ElectionQuestions />` words a refusal by its reasons: closed, not open yet and ineligible ballots reuse those texts, `not_in_census` and `zero_weight` reuse the form and auth texts, and `unavailable` and `unknown_election` get `errors.vote_refused_unavailable` and `errors.vote_refused_unknown_election`.

  Org-key tx jobs can stay pending ~15 min when the chain drops a tx, up to ~30 min while the organization recovers a dropped publish tx (saas-backend#925). `ActionsProvider` now waits up to 35 min for its status job, and stops waiting when it unmounts or the election changes; `jobs.waitFor` keeps its 5 min default, so pass `timeoutMs` of at least 35 min to wait for `setQuestionStatus`, `bulkSetQuestionStatus` or `addCensusMembers` jobs. A status change may answer 409 40905, now `ApiErrorCode.QuestionChangePending` (a change of this question is still being confirmed; retry in a few seconds), and 503 50303 while the organization's txs are busy (retry after Retry-After).

### Patch Changes

- c4e1b66: Send a secret-until-the-end multichoice blank as the K = max(minChoices, 1) trailing blank choices the backend stores. `elections.create` and `elections.update` build the group from the one blank sent, and drop that question's `ballotProtocol` when type and typeSetup derive it; a `ballotProtocol` they can't express throws. The blank-choice checks now refuse a group larger than `maxChoices`. On singlechoice and plaintext multichoice, a trailing run of copies of the first blank collapses to that one blank, and a typed question's `ballotProtocol` is dropped with it. A different second blank is refused on every question type. `Choice.blank` documents the group.

## 2.8.0

### Minor Changes

- 75d12ea: Add `Choice.blank` for the explicit blank-vote choice, and have `elections.create` and `elections.update` reject misplaced blank choices before sending them. The vote relay's refusal of a plaintext ballot that breaks its question's rules is now `ApiErrorCode.InvalidBallot` (40187).

## 2.7.0

### Minor Changes

- 8b29aef: `ProcessQuestionStatus`, the per-question entry of the check response, gains `votableNow?: boolean` and `reason?: QuestionNotVotableReason`: `votableNow: false` means a sign request made now would fail the CSP checks, and `reason` says why (`closed`, `paused`, `not_in_census`…; the union keeps newer reasons typed as strings). An absent `votableNow` is unknown, not `false`, so a backend that predates the field behaves as before.

  `vote()` no longer loses every vote when a question closes while the voter casts (vocdoni/vocdoni-app#2093). A question the fresh check reads `votableNow: false` is skipped, the rest are cast, and `droppedQuestions` lists the skipped ones with their reason. `NoOpenQuestionError` entries carry that `reason`, with a status that matches it: `closed` reads `ENDED`, `paused` reads `PAUSED`. A question with another reason, or none, keeps its wire status once the process runs, and reads `UPCOMING` before the start date. When the CSP refuses a whole sign batch with a 401, `vote()` re-checks once and signs the questions still votable, but only when the re-check leaves every question's state unchanged; otherwise the 401 is rethrown. A refused batch spends no signature.

  `<ElectionQuestions />` shows a notice for each dropped answer, hidden while a vote error is shown. A `closed` or `canceled` reason reads "Your answer to question 2 was not counted: it can no longer be voted." (`errors.vote_dropped_question`); any other reason, or none, reads "Your answer to question 2 was not counted: it cannot be voted right now." (`errors.vote_dropped_question_not_votable`). A `NoOpenQuestionError` that lists a question of a running process the check reads as not votable (a reason other than closed, canceled or not-open-yet, or none) reads "This question cannot be voted right now." (`errors.vote_not_votable_question`, plural `errors.vote_not_votable_questions`).

  Unchanged: `canVote: false` is still `ineligible` while the process runs, stored txs are re-sent whatever `votableNow` says, connect-time state does not read `votableNow`, and an older backend behaves as before.

## 2.6.1

### Patch Changes

- 648fa99: Refresh the package READMEs: add npm version badges and fix links that no longer worked.

  The license changes from GPL-3.0-or-later to LGPL-3.0-or-later.

## 2.6.0

### Minor Changes

- 6705c31: Certificate voter authentication: `CensusSpec` and `OrganizationCensus` gain `certAuth`, `AuthRequest` gains `certCode` and `codeVerifier`, and `AuthResponse` gains `voterRef`. `auth0` binds the tab's pending votes to the step-0 `voterRef` when the backend returns one, so a certificate voter (whose step-0 payload changes on every login) gets their pending vote re-sent after a reload.
- ec078a9: `ApiErrorCode` gains the CSP voter codes `CensusParticipantNotFound` (40029), `CspAuthFailed` (40802), `VerificationMaxAttempts` (40017), `AttemptCooldown` (40103) and `ZeroWeightVoter` (40801), plus `InvalidData` (40037). `ApiErrorDataByCode` types their data, so `isApiError` narrows it: `RateLimitedData` (`retryAfter`, seconds) for 40017, `AttemptCooldownData` (`coolDownTime`, ms) for 40103, and `CensusValidationErrorData` (`memberIds`, `duplicates`, `missingData`, `notFound`) for the 40037 of `elections.validateCensus`.

## 2.5.1

### Patch Changes

- 7c9908a: Add `hashMemberPassword(orgAddress, password)` to compute the client hash expected by `OrgMember.password` and `AuthRequest.password`, so integrators no longer copy the formula. The `AuthRequest.password` docs now give the correct wrong-password error (401, code 40802) instead of 40029.

## 2.5.0

### Minor Changes

- 88f1444: Pay-per-process billing types: process quotes, checkouts, add-ons, wallet ledger and managed-org spend caps. `ApiErrorCode` names the billing error codes, and `ApiErrorDataByCode` types the `data` each one carries. `IntegratorLimits`, `IntegratorInfo.limits` and `IntegratorUsage.managedProcesses` are deprecated: saas-backend no longer returns them, and spending is bounded by the integrator's wallet and per-org spend caps.

## 2.4.0

### Minor Changes

- 5dd0cf4: Census updates report per question. `QuestionJobResult` is new and `JobResult` gains `questions`, the per-question outcomes of `set_process_status` and `set_process_census` jobs in target order. On a census update, `noOp: true` means no transaction was sent because the election was no longer open on chain or already had the room, and a job fails if any attempted resize failed while the other resizes still apply. `UpdateProcessCensusResponse` and `elections.addCensusMembers` document that `jobId` is absent when no election can grow (only READY/PAUSED questions are resized), so callers must skip `jobs.waitFor` then.
- 9d81ed8: Member passwords as a voter credential. `OrgMemberAuthField` gains `'password'`, so a process census can require the member password next to its other auth fields, and `AuthRequest` gains `password` for auth step 0. `OrgMember` gains the read-only `hasPassword`, since reads never return the password itself.

  The password always travels as a client hash, never as plaintext: `lowercase_hex(SHA-256("vocdoni-member-password:" + canonicalAddress(orgAddress) + ":" + trim(password).normalize("NFC")))`, where `canonicalAddress` is `0x` plus the lowercase address without any `0x`. The `AuthRequest.password` JSDoc has the full rule and a test vector. Use the same value for `OrgMember.password` when setting a member's password and for `AuthRequest.password` when the member logs in.

- cd15073: Add `hasSigned?: boolean` to `ProcessQuestionStatus` and `ProcessParticipantQuestionVote`, and document `hasVoted` as "the vote is on chain" (a backend without `hasSigned` still reports "the CSP signed" there). Add `VerifyVotesRequest`, `VerifyVotesResponse` and `VerifiedVote` for `POST /votes/verify`.

## 2.3.0

### Minor Changes

- d4b49e7: `ElectionSchedule` now shows the real end of a process that was ended early (`endedAt ?? endDate`), and the `ElectionResults` secret-until-the-end placeholder shows the real end of the secret questions. `endedAt` is typed on the process and on each question.
- 87e1df7: `OrgMember.weight` is now typed as a decimal `string` (e.g. `'2'`), matching what `POST` and `PUT /organizations/{address}/members` decode and what member reads return. It was typed as `number`, so `organizations.addMembers` and `organizations.upsertMember` sent a JSON number that the backend rejected with a 400, and setting a weight from TypeScript needed a cast. `OrgMember` also gains the write-only `password` field the backend accepts.

  `organizations.upsertMember` now resolves to `UpsertOrgMemberResponse` (`{ id, censusJobIds?, errors? }`), which is what the route returns. It was typed as the member, but only `id` was ever set. `AddMembersResponse` gains `censusJobIds`, and its `errors` admits the `null` the backend sends. `DeleteMembersResponse` gains `censusJobIds` and `errors`, and `updateGroup`/`deleteGroup` resolve to the new `UpdateGroupResponse` when the backend reports census resize jobs or errors.

  **Why a minor.** The type corrections above are fixes: on their own they would be a patch. The bump is minor because this also adds public API surface: the new `UpsertOrgMemberResponse` and `UpdateGroupResponse` types, and the `OrgMember.password` and `censusJobIds`/`errors` fields.

  **Why not a major.** The corrections break compilation for some callers, but no working runtime behaviour:

  - Writing a numeric weight already failed with a 400.
  - Reading `weight` always returned a string, so code typed against `number` was reading a value the type misdescribed. Comparisons such as `(m.weight ?? 1) > 1` worked by coercion and now need `Number(m.weight)`. Arithmetic such as `m.weight + 1` concatenated strings and was already wrong.
  - Of `upsertMember`'s result, only `id` was ever set, and it still is.

  To migrate, write weights as decimal strings (`weight: 2` → `weight: '2'`), drop any `as unknown as number` cast, convert weights you read with `Number(...)` (or `BigInt(...)` above 2^53), and read only `id`/`censusJobIds`/`errors` from `upsertMember`.

- 95afadb: `Choice` now declares `openValue?: boolean`, which marks the choice that collects free-text voter memos. `QuestionResults` (and so `VotingProcessQuestionResults`) declares `memos?: string[]`, the memos of the votes that selected that choice. The API returns them only to an org manager/admin or a `voting:write` API key, on a best-effort basis, and omits the field when it has none to return, so absence does not mean no memos were cast. The memos themselves are cleartext on-chain.

## 2.2.0

### Minor Changes

- e9b8476: Remove the wrappers for the legacy SaaS routes that saas-backend#722 retires (`/census`, `/process`, `/process/bundle`, `/transactions`, plus `/organizations/{address}/processes/drafts` and `POST /organizations/{address}/groups/{groupId}/validate`). Once that backend change is deployed they all return 404.

  Removed from `@vocdoni/api-client`:

  - `CensusClient` and `client.census` (`get`, `create`, `addParticipants`, `getParticipants`, `publish`, `publishGroup`). A process now embeds its CSP census on create: pass `census: { groupId, authFields, twoFaFields? }` (or `memberIds` instead of `groupId`) to `client.elections.create()`. Use `client.elections.addCensusMembers()` to grow a published process's census, and `client.elections.validateCensus()` for a pre-flight check. The census is published together with its process (`client.elections.publishAndWait()`); read it back from `(await client.elections.get(id)).census`, or list the organization's censuses with `client.organizations.listCensuses()`. There is no census member listing anymore: `client.elections.participants(id, { field, value })` looks members up by credential.
  - `client.elections.getMetadata()`: read `title`/`description`/`header` from `client.elections.get()`.
  - `client.elections.setStatus()` / `setStatusAndWait()`: use `setQuestionStatus()` / `bulkSetQuestionStatus()` with the same wire status names (`ready`, `paused`, `ended`, `canceled` — not the read-side `ONGOING`; omit `questions` to target every published question), then `client.jobs.waitFor(jobId)` on the returned job.
  - `client.organizations.validateGroup()`: use `client.elections.validateCensus({ orgAddress, census: { groupId, authFields } })`.
  - `client.organizations.listProcessDrafts()`: use `client.elections.list({ orgAddress, published: false })` with a manager/admin session or a scoped API key (drafts only; without `published: false` a manager gets drafts and published processes together).

  Removed from `@vocdoni/api-types`, which only those wrappers used: `CreateCensusRequest`, `CreateCensusResponse`, `PublishCensusRequest`, `PublishCensusGroupRequest`, `PublishedCensusResponse`, `AddCensusParticipantsRequest`, `CensusParticipantsResponse`, `ElectionMetadata`, `ConsumedAddressResponse`, `ValidateGroupRequest` and `OrganizationProcessDraftsResponse`. `OrganizationCensus` stays: `organizations.listCensuses()` still returns it. `SetElectionStatusRequest` stays too, now documented as the writable status vocabulary of `setQuestionStatus` / `bulkSetQuestionStatus`, which consumers use to type those calls.

  **Why this is a minor and not a major.** Removing exported members is nominally breaking, but once the backend change deploys every removed method can only 404: the routes behind them are gone. A sweep of the known consumers (this SDK, `vocdoni-app`) found no caller of any of them, so anyone still referencing one holds a call that cannot work, and the migration above replaces it. This follows the `@vocdoni/api-types` 1.2.0 precedent.

## 2.1.0

### Minor Changes

- 7165b53: Add an optional `lang` field to `ApiClientConfig`. It takes the same shapes as `authToken` — a string, or a sync/async getter re-read on every request — and tells the SaaS API which language to render anything it produces on the caller's behalf, above all the 2FA OTP email/SMS. Purely additive; existing configs are unaffected.

## 2.0.0

### Major Changes

- e6ff0b2: Support anonymous (blind CSP) voting end to end.

  A census can now be created with `anonymous: true` (vocdoni/saas-backend#641). Such a process publishes under the `OFF_CHAIN_CA_V2` census origin (vocdoni/vocdoni-node#1434) with the CSP's _blind_ public key as census root: the CSP signs a ballot it cannot read, so it can no longer link the authorization it granted to the vote that appears on chain. Until now every SaaS process was CSP-based but linkable — the CSP signed a `CAbundle` carrying the voter's plaintext ephemeral address.

  The blind and unblind operations are the voter's, by construction, so they have to live in the SDK. This adds them:

  - **`@vocdoni/api-types`** — `CensusSpec.anonymous` and the `BlindPoint*` / `BlindSign*` request and response types. Both blind rounds reuse the batch sign's `SignBatchResult` and `SignFailureCode`, which the sign-batch release adds; the two blind-only codes are `blind_request_missing` and `invalid_blinded_message`.
  - **`@vocdoni/api-client`** — `processes.blindPoint()` and `processes.blindSign()`, the two rounds. There is no single-election blind endpoint: authorization is checked once per batch.
  - **`@vocdoni/api-voting`** — `signBlindCspBallots()` runs both rounds and the client-side blinding in one call, returning the same result shape as the plain batch sign. The primitives (`blind`, `unblind`, `decompressBlindPoint`, `serializeBlindSignature`, `blindMessageFromBundle`) are exported for custom flows; they are built on the already-present `@noble/curves`, add no dependency, and their encodings are pinned byte-for-byte against Go-generated fixtures from `arnaucube/go-blindsecp256k1`. `buildCaBundle` / `encodeCaBundle` are now exported so the bundle that gets blinded and the bundle that goes on chain are built at one site and cannot drift apart.
  - **`@vocdoni/react-providers`** — `useElectionAuth().signBatch()` picks the plain or blind flow itself from `census.anonymous`, and `ElectionProvider.vote()` tags anonymous ballots `ProofCA_Type.ECDSA_BLIND_PIDSALTED`. Nothing to configure — an anonymous process votes anonymously.

  This is a blind signature, not zero-knowledge: `EnvelopeType.Anonymous` stays `false` and `@vocdoni/api-voting-zk` remains a separate, unrelated path.

  **BREAKING CHANGE:** `QuestionConsumedAddress.address` and `.nullifier` are now optional (`string` → `string | undefined`). An anonymous census reports neither — the CSP never learns the address — so the backend omits them, and the type has to admit it. TypeScript code that reads either field unconditionally stops compiling; the fix is a guard:

  ```ts
  // before
  const nullifier = entry.nullifier.toLowerCase();
  // after
  const nullifier = entry.nullifier?.toLowerCase();
  ```

  Runtime behaviour on a non-anonymous process is unchanged: both fields are still populated on every `sign-info` entry. `@vocdoni/api-client` majors with the types it re-exports. The practical consequence is that vote ids on an anonymous process exist only for the session that cast them: `useElection().voteIds` cannot be recovered from `sign-info` after a reload.

  `@vocdoni/proto` is bumped `1.15.13` → `1.15.14` in the packages that pin it exactly. The published diff is one additive line (`CensusOrigin.OFF_CHAIN_CA_V2`); nothing here needs it to build, but the pin is the version of the protocol the SDK claims to speak.

### Minor Changes

- 7492468: Sign every question of a process in one call via `POST /processes/{id}/sign-batch` (vocdoni/saas-backend#634).

  - `@vocdoni/api-types`: the `SignBatchRequest` / `SignBatchResponse` / `SignBatchResult` / `SignBatchBallot` shapes and the stable `SignFailureCode` union the backend reports per-ballot failures with.
  - `@vocdoni/api-client`: `processes.signBatch()` wraps the endpoint — one auth token, N ballots, one response, always in request order.
  - `@vocdoni/react-providers`: `useElectionAuth().signBatch()` signs every ballot in one round trip (matching results by `upstreamId`, so a dropped entry can never shift a signature onto the wrong question), and `vote()` now uses it instead of looping `processes.sign` per question — even for a single question. Per-question sign refusals are reported inline: the questions that DID sign are still built and relayed (a CSP signature is one-shot — discarding it would strand those questions forever), surfacing as `PartialVoteError`; when nothing signs at all the call throws a plain, fully-retryable error and relays nothing.

## 1.2.0

### Minor Changes

- d9212f0: Remove the organization `active` flag from `Organization` and `CreateOrganizationRequest`. The SaaS backend drops the field entirely (vocdoni/saas-backend#626), so it no longer exists on organization responses or on the create/update request bodies.

  The flag was never honoured: no handler, middleware or subscription check gated on it, and both creation paths hardcoded it to `true` while discarding whatever the request body sent. It was also actively harmful — `PUT /organizations/{address}` is a partial update, but `active` was the one field opted out of zero-value protection, so a request body that merely _omitted_ it decoded to `false` and was force-persisted, silently deactivating the organization.

  **Why this is a minor and not a major.** Removing an exported property is nominally breaking, but nothing could have depended on this one: reads returned a value the backend hardcoded, and writes were discarded. There is no behaviour to migrate and no value to preserve — a sweep of the known consumers found no reader of `organization.active`. Anyone still referencing it can delete the reference outright, since whatever it returned was meaningless.

  `SubscriptionDetails.active` is unrelated (Stripe-driven) and is unchanged.

## 1.1.2

### Patch Changes

- e7a7dae: Stop creating multichoice elections whose votes are silently discarded at tally.

  The backend derives the **dense** layout for `type: 'multichoice'` (one 0/1 field per
  choice, `maxTotalCost = typeSetup.maxChoices`) while also mapping
  `typeSetup.uniqueChoices` onto the on-chain `voteMode.uniqueValues`. The scrutinizer
  applies `uniqueValues` to the raw field values, so a 0/1 vector over more than two
  choices always repeats one — even a single pick, `[1, 0, 0, 0]`, repeats `0`. Every
  ballot was rejected during aggregation while the vote still counted towards
  `voteCount`, producing elections that reported an all-zero tally with
  `finalResults: true`.

  - `@vocdoni/api-client`: `elections.create` / `elections.update` now reject
    `typeSetup.uniqueChoices` on `multichoice` questions, and reject a raw
    `ballotProtocol` that is unsatisfiable, instead of publishing an election that cannot
    be tallied. Both checks mirror what the API itself enforces, so this fails fast and
    locally without masking the server's answer — a ranked ballot is expressed as a raw
    `ballotProtocol` instead. Adds `@vocdoni/ballot` as a dependency.
  - `@vocdoni/ballot`: new `unsatisfiableProtocolReason`, `unsatisfiableQuestionReason`,
    `isUnsatisfiableProtocol`, `isUnsatisfiableQuestion`, `voteTypeBounds`,
    `assertEncodedBallot` and the `ProtocolBounds` type, plus `isDenseBallotProtocol` is
    now exported. `encodeBallot`, `encodeQuestionBallot` and `validateSelections` throw
    on an unsatisfiable config rather than encoding a ballot that will never count.
    `unsatisfiableQuestionReason` works off `type` + `typeSetup` too, so a UI can flag an
    already-created broken question from a public read (which omits the derived protocol).

    The guard covers the _product_ as well as the config: both encoders now run
    `assertEncodedBallot` on every ballot they build and throw when a field exceeds
    `maxValue` or repeats a value the protocol requires unique (duplicate ranks on a
    ranked ballot, both picks of a two-field dense unique layout, an out-of-range
    single-choice value) — a satisfiable config still admits ballots the chain accepts,
    counts in `voteCount`, and silently drops during aggregation, and a vote must either
    count or fail loudly. `validateSelections` mirrors the same rules on raw selections
    (duplicate unique picks, repeated amounts on a legacy unique budget shape), and
    `unsatisfiableProtocolReason` returns `null` on malformed bounds instead of a
    NaN-laden reason.

  - `@vocdoni/api-types`: documents the constraint on `BallotProtocol.uniqueValues` and
    `QuestionTypeSetup.uniqueChoices`.
  - `@vocdoni/react-components`: the vote form catches these encode-time rejections and
    marks the offending question invalid instead of letting them escape `handleSubmit`
    as an unhandled promise rejection on an already-broken election.

  Already-published elections with this config cannot be repaired — their votes are on
  chain but were never aggregated. The derivation bug itself is upstream
  (vocdoni/saas-backend#619), so processes created outside this SDK are still affected.

## 1.1.1

### Patch Changes

- f84bf33: Surface extended choice info (per-choice image and description) on process reads

  The API stores a choice's image/description on its **parent question**, under
  `metadata.choices` keyed by choice `value` — `db.Choice` is `{Title, Value}` and
  has nowhere to put it. The display components have always read it off
  `choice.meta`, and nothing mapped between the two, so images and descriptions
  were stored correctly and dropped on read: every question rendered
  `basic`/`list`.

  - `@vocdoni/api-types`: `Choice` gains a `meta?: ChoiceMeta`
    (`{ description?, image?: { default?, thumbnail? } }`), plus a
    `ChoiceMetadataEntry` type documenting the storage form. Both are open bags —
    creator-defined keys are part of the contract, not stripped.
  - `@vocdoni/api-client`: `elections.get`, `elections.list`,
    `elections.getQuestion` and `processes.getQuestion` now fold
    `metadata.choices` onto the matching choice as `choice.meta`. Both stored
    image shapes are tolerated — a plain URL string is normalized to
    `{ default: url }`, an object is passed through — and entries matching no
    choice are ignored. `description`/`image` are validated; every other key on
    the entry rides along untouched, so custom `QuestionChoice` slots keep seeing
    the open bag they saw when meta lived on the choice directly. The `value` join
    key is stripped. Exported as `normalizeQuestionChoiceMeta` for hand-normalizing
    raw wire data.
  - `@vocdoni/react-providers`: `<ElectionProvider election>` runs a prefetched
    process through the same normalization, so extended choices (and normalized
    statuses) are right on the first paint instead of only after the refetch.
  - `@vocdoni/react-components`: questions with extended choice info render the
    `extended` presentation again, and the `grid` layout when a choice has an
    image. `ipfs://` URLs and empty descriptions keep behaving as before.

  Two rendering fixes ride along, where the layout and `compact` checks read
  `choice.meta.image.default` raw while the presentation check read it through
  `getQuestionChoiceMeta`:

  - A whitespace-only image URL no longer flips a question to the `grid` layout
    with nothing to show in it — it is trimmed away like every other empty-ish
    string, and the question stays `basic`/`list`.
  - A thumbnail-only image now counts for the layout too. The default choice
    renderer resolves `image.thumbnail ?? image.default`, so such a choice did
    render an image, but inside a control styled as image-less.

  No stored data is migrated — both image shapes are tolerated on read.

  Released as a patch across the board on purpose. `api-types`/`api-client` are
  additive (a new optional field and a new export), which would normally be a
  minor — but `react-components`/`react-providers` **peer**-depend on them, and
  Changesets bumps a peer dependent to _major_ on any peer bump. That would push
  them to `3.0.0` and out of the `^2.0.0` range the consuming app pins, for what
  is a read-side bug fix.

## 1.1.0

### Minor Changes

- 180a9b3: Support the batch vote relay (`POST /votes`, saas-backend#610). New `RelayVotesRequest` and per-envelope `VoteJobResult` types, the `relay_votes` job type, and `JobResult` gains `nullifier`/`processId` (seeded at job creation on relay jobs — readable while pending) plus `votes` (batch outcomes in request order; present on failed jobs too). `elections.voteBatch()` relays up to 100 signed envelopes in one call that the backend accepts or rejects as a unit, and `jobs.waitFor()` gains an `onPoll` callback to observe intermediate job states (e.g. batch entries settling one by one). Also documents that `CensusSpec.groupId` round-trips on process reads since saas-backend#606 (and that org-wide censuses no longer report an all-zeros `groupID` on the org censuses list).
- 41497df: Add the `published?: boolean` drafts filter to `ElectionListParams` (saas-backend#607). `true` lists published processes only; `false` lists drafts only and requires Manager/Admin (401 otherwise); omitted keeps the caller's default view. Combining `published: false` with `status` returns nothing — drafts have no on-chain question status yet. `elections.list` already forwards the param; `published: false` is verified to serialize as `published=false` on the wire.

### Patch Changes

- 8212fcd: Normalize the wire question status `READY` to `ONGOING` at the read boundary. The backend emits `READY` for a live question — semantically identical to `ONGOING`, the only name `QuestionStatus` declares — which leaked through `elections.get`/`list`/`getQuestion` and broke every `status === 'ONGOING'` comparison downstream (e.g. `VoteButton` disabling itself on a live process). All process/question reads now map it via the exported `normalizeQuestionStatus`/`normalizeVotingProcess`, and `computeProcessStatus` also normalizes defensively so raw wire data that skipped the client (e.g. SSR payloads passed to `<ElectionProvider election>`) derives correctly too. The lowercase `ready` of the write API (`SetElectionStatusRequest`, bulk question status) is unchanged.

## 1.0.0

### Major Changes

- a280996: Drop the legacy bundle flow (breaking): the backend removed every
  `/process/bundle/*` route — all voter logic is process-scoped now.

  - **api-client**: `BundleClient` and `client.bundle` are gone (auth, check,
    sign, weight, participantsCheck, create, get); `organizations.listBundles()`
    removed (its route no longer exists — list processes via `elections.list()`).
  - **api-types**: removed `Bundle`, `CreateProcessBundleRequest/Response`,
    `BundleParticipantsCheckRequest/Entry/Response`, `OrganizationBundle`,
    `OrganizationBundlesResponse`, `CheckMembershipResponse`, and the deprecated
    `BundleAuthRequest`/`BundleAuthChallengeRequest` aliases.
    `CheckMembershipRequest` stays — the process check (`POST
/processes/{id}/check`) shares that wire shape.

  Migration: replace `bundle.authStep0/1/check/sign(bundleId, …)` with
  `client.processes.authStep0/1/check/sign(processId, …)` (the check reports
  every question at once), and read `chainId` from the public
  `elections.get(processId)` instead of the bundle info.

- 19a0b09: Align process types with the real backend contract.

  **Breaking changes (`@vocdoni/api-types`):**

  - `VotingProcessResponse` is now a discriminated union on `published`:
    `DraftVotingProcessResponse` (dates optional — drafts legitimately lack them) |
    `PublishedVotingProcessResponse` (dates required). Narrow on `published` before
    reading `startDate`/`endDate`. Note: the published `startDate` guarantee lands
    with saas-backend#586; stay defensive about it until that deploys.
  - `VotingProcessQuestionRequest.type` is now `'singlechoice' | 'multichoice'`
    (new `VotingProcessQuestionType` union / `VOTING_PROCESS_QUESTION_TYPES` const)
    instead of `string`. The backend only accepts these lowercase names — camelCase
    (`'singleChoice'`) is rejected with error 40037, and `'approval'` never existed.

  **Doc fixes (`@vocdoni/api-types`):**

  - Process reads return `orgAddress` as UNPREFIXED lowercase hex, while other
    endpoints (`auth/addresses`, `organizations/{address}`) return the same value
    `0x`-prefixed — never compare the raw strings across endpoints. The create
    request tolerates the `0x`-prefixed form (asymmetry documented).
  - Question `type`/`typeSetup`/`ballotProtocol` contract documented: each question
    needs a named `type` or a raw `ballotProtocol` (the latter wins when both are
    given); `'multichoice'` requires `typeSetup`, `'singlechoice'` ignores it.

- 2a0cbed: Migrate from monolithic `Election` to `VotingProcessResponse` with per-question model.

  **Breaking changes:**

  - `@vocdoni/api-types`: Introduces `VotingProcessResponse`, `VotingProcessQuestion`, `BallotProtocol`, `QuestionStatus`, and `VotingProcessResultsResponse`. The old `Election` type is removed.
  - `@vocdoni/api-client`: `elections.get()` now returns `VotingProcessResponse` (hits `GET /processes/{id}`). New `elections.getResults()` method (`GET /processes/{id}/results`). Exports `computeProcessStatus(questions)` which derives a top-level `QuestionStatus` from all question statuses.

  **New features:**

  - `@vocdoni/ballot`: New exports `inferQuestionBallotType`, `encodeQuestionBallot`, `decodeQuestionResults`, `questionReservesAbstain`, `questionSelectionRange` — per-question ballot helpers based on `BallotProtocol`.

  (The react-providers/react-components side of this migration is tracked in a
  separate changeset, held back until the React packages release.)

### Minor Changes

- 915f278: Align with the saas-backend `/processes` migration cleanup (saas-backend#582:
  jobs/apikeys consolidation) and fill audited coverage gaps.

  Breaking (routes the backend removed — the old methods 404ed against a current
  backend anyway):

  - API keys moved under `/integrator`: `organizations.listApiKeys` /
    `createApiKey` / `revokeApiKey` now call
    `/integrator/organizations/{addr}/apikeys[/{keyId}]`.
  - `organizations.listJobs`, `organizations.getMembersJob` and
    `organizations.waitForMembersJob` (and `WaitForMembersJobOptions`,
    `AddMembersJobResponse`, `JobInfo`) are removed. Jobs are unified: list org
    jobs via the new `jobs.list({ orgAddress, type?, page?, limit? })`
    (`GET /jobs`), and poll member/census imports with `jobs.waitFor(jobId)` —
    import progress now lives in `job.result.added/total/progress`.
  - `JobStatusResponse.error` (string) is now `errors?: string[]`;
    `JobFailedError` joins them into its message. `JobType` gains
    `set_process_census` and `publish_voting_process`.
  - Integrator quota types match the backend again: `IntegratorLimits` is
    `{ maxManagedOrgs, maxManagedProcesses, maxVotes, maxSMS, maxEmails }`
    (0 = unlimited), `IntegratorUsage` is
    `{ managedOrgs, managedProcesses, sentVotes, sentSMS, sentEmails }`, and
    `IntegratorInfo.limits` is optional (omitted when `enabled` is false).
    `CreateManagedOrganizationRequest` is now `CreateOrganizationRequest &
{ ownerEmail?: string }` (gains `name`, `integrator`, etc.).

  New:

  - `client.info()` — public `GET /info` (`{ chainId, version, goVersion }`;
    the chainId is the service's current chain, not a per-process value).
  - `elections.validateCensus(...)` — `POST /processes/census/validation`.
  - `organizations.addMembers(..., { async: true })` — opt into background
    import, returning a `jobId` for `jobs.waitFor`.

- d65439b: Align with saas-backend #595, #596 and #599 (public draft-gated process reads,
  live per-question results, census totalWeight):

  - New `QuestionResults` type (`voteCount`, `maxVoters`, `finalResults`,
    `results?: string[][]`) — the live on-chain tally resolved on the single
    reads (`GET /processes/{id}` and the public question read) for any published
    question; list items never resolve it (N+1 avoidance).
  - `VotingProcessQuestion.results?` and `PublicQuestionResponse.results?` typed
    accordingly.
  - `VotingProcessQuestionResults` (the `GET /processes/{id}/results` entry)
    reshaped to `QuestionResults` + `questionId`/`upstreamId` — the old
    `status`/`startDate`/`endDate` fields are gone from the backend response and
    `voteCount`/`finalResults` are now optional.
  - `CensusSpec.totalWeight?` (saas-backend#595): whole-census total voting
    weight, response-only; equals `size` for a non-weighted census.
  - `GET /processes` and `GET /processes/{id}` are now **public and draft-gated**
    (saas-backend#599): published processes — including their `chainId` — are
    readable without auth, drafts 404 to non-managers, and `eligibleMemberIds`
    is stripped for non-managers. `elections.get`/`list`/`getResults` docs
    updated; voter apps no longer need an integrator-backend `chainId` handoff.

- 9bb1937: Census surface aligned with the backend's "no census identity" design: the
  process read already carries everything clients need, and the new
  process-scoped admin routes replace the legacy census workarounds.

  **`@vocdoni/api-types`:**

  - `CensusSpec.size` — member count, response-only (`omitempty`; for published
    processes it equals the on-chain `maxCensusSize`). `groupId`/`memberIds`
    documented as create/update inputs that are not returned on reads.
  - `VotingProcessBase.chainId` — the Vochain chain id votes are signed against
    (previously unavailable on process reads).
  - New `ProcessParticipantsResponse` / `ProcessParticipantEntry` /
    `ProcessParticipantQuestionVote` / `ProcessParticipantLookupField` /
    `UpdateProcessCensusResponse` types.

  **`@vocdoni/api-client`:**

  - `elections.participants(id, { field, value })` — admin census-member lookup
    (`GET /processes/{id}/participants`) with per-question voted status.
  - `elections.addCensusMembers(id, memberIds)` — append org members to a
    published process's census (`PUT /processes/{id}/census`); the returned
    `jobId` tracks the async on-chain `maxCensusSize` bump.
  - Fix: `elections.validate()` now targets the real dry-run route
    `GET /processes/{id}/validation` — it previously hit
    `/processes/{id}/check`, which is the public POST CSP voter-eligibility
    route and always failed with a method mismatch.

- 7801e6d: Process listing and status helpers (previously uncovered by any changeset):

  - `elections.list({ orgAddress, page?, limit?, status? })` now targets the
    new-model `GET /processes` route and returns `VotingProcessListResponse`
    (`{ processes, pagination }`). List items carry no tallies — fetch
    `elections.getResults(id)` per process when you need vote counts.
  - New status predicates exported from `@vocdoni/api-client` alongside
    `computeProcessStatus`: `isLive`, `isUpcoming`, `hasResults`,
    `isSecretUntilTheEnd`, and `processVoteCount(results)` (derives a
    process-level ballot count from a results response).

- 0d630b3: Expand `Organization` to faithfully match the SaaS `apicommon.OrganizationInfo`
  schema returned by `GET /organizations/{address}`.

  **Breaking:** `Organization.name`, `description`, and `logo` are now
  `MultilingualText` (locale maps, e.g. `{ default: 'Acme' }`) instead of plain
  `string`s — they are shorthands for `meta["name"]` / `meta["description"]` /
  `meta["logo"]`. Resolve `.default` (or the first value) when displaying them.

  New `MultilingualText` type (`Record<string, string>`). `Organization` now also
  carries `color`, `size`, `type`, `country`, `timezone`, `subdomain`, `active`,
  `communications`, `integrator`, `createdAt`, `managedBy`, `meta`, `counters`
  (`SubscriptionUsage`), `subscription` (`SubscriptionDetails`), and a recursive
  `parent`. `address` stays a hex `string` (the swagger models it as a byte array).
  `SubscriptionUsage` gains `sentVotes`. The standalone `OrganizationInfo` interface
  is now a type alias of `Organization` (same schema, used by managed-org flows).

  `CreateOrganizationRequest` accepts `string | MultilingualText` for `name` /
  `description` / `logo` (a plain string is stored as `{ default: value }`) and gains
  the writable profile fields; `provisionAccount` is unchanged.

- 0f27337: Bundle-less voter CSP flow: new `ProcessesCspClient` exposed as `client.processes`,
  wrapping the process-scoped CSP routes (`/processes/{processId}/auth/{step}`,
  `auth/resend`, `check`, `sign`, `weight`, `sign-info`, and the public
  `questions/{questionId}` read). A voter flow now needs only the process's Mongo
  id — auth tokens are anchored to the process, `chainId` comes from the process
  read, and `sign()` takes each question's `upstreamId` as `electionId`.

  api-types:

  - New `ProcessCheckResponse` / `ProcessQuestionStatus` — the process check
    returns `belongsToProcess` plus per-question `canVote`/`hasVoted` entries
    (one call reports every question).
  - `encryptionKeys?: EncryptionKey[]` added to `VotingProcessQuestion` and
    `PublicQuestionResponse` (absent until the keykeepers publish — poll before
    building an encrypted ballot).
  - Auth request shapes exposed as `AuthRequest` /
    `AuthChallengeRequest` (the shapes are shared by both CSP flows); the old
    names remain as deprecated aliases.

- 0b4c33b: Confirmed-review fixes across the per-question model surface.

  **`@vocdoni/api-client` (breaking):**

  - `elections.update()` now resolves `void` — the backend answers a bare
    `200 OK` with no body, so the previous `Promise<string>` never carried the
    process id it claimed to. Re-`get()` the process if you need the updated shape.
  - `elections.delete()` now targets the new-model `DELETE /processes/{id}` route.
  - `elections.signInfo()` migrated to `POST /processes/{id}/sign-info` and now
    returns the per-question `ProcessSignInfoResponse` (`{ consumed: [...] }`)
    instead of the legacy single-election `ConsumedAddressResponse`.
  - `setStatus()`/`setStatusAndWait()` and `getMetadata()` are documented as
    legacy-only (single-election model, vochain ids); new-model lifecycle goes
    through `setQuestionStatus()`/`bulkSetQuestionStatus()`.
  - Fix: the client's response parser no longer throws `SyntaxError` on the bare
    `200 OK` (`"\n"`) bodies the backend writes for update/delete/status
    endpoints — blank bodies now resolve as empty instead of failing JSON.parse.

  **`@vocdoni/api-types`:** new `ProcessSignInfoResponse` /
  `QuestionConsumedAddress` types; `QuestionStatusID` JSDoc corrected (it is the
  per-question entry of `SetQuestionsStatusRequest`, not a request body).

  **`@vocdoni/ballot`:** the per-question helpers no longer guess.
  `inferQuestionBallotType()` falls back to the named question `type`
  (`singlechoice`/`multichoice`) when `ballotProtocol` is missing and throws
  instead of silently assuming single-choice; `encodeQuestionBallot()` throws on
  more than one selection for single-choice questions (previously extras were
  silently dropped) and on multichoice questions lacking a `ballotProtocol`.

## 0.0.1

### Patch Changes

- Initial release
