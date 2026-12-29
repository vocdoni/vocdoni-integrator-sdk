# @vocdoni/api-client

## 2.13.0

### Minor Changes

- e35378a: Buy the signed results certificate after publishing with `elections.buySignedCertificate(processId)`. `ProcessPriceResponse` gains `signedCertificatePaid` and `signedCertificateDueCents`, and `ApiErrorCode` gains `ProcessIsDraft` (40910).
- ebd2311: List the voters of a voting process (vocdoni/saas-backend#1028).

  - `@vocdoni/api-client`: `elections.voters(id, { page?, limit?, questionId? })` reads `GET /processes/{id}/voters`: the members the CSP signed a ballot for, latest signature first, with each question's `hasSigned` / `hasVoted` / `hasVotedUnknown`. Manager/Admin, or an API key with both `voting:write` and `members:write`. The backend caches nothing, so polling page 1 follows the voting. `elections.participants` now gets the same refusals: 403 · 40049 for an anonymous census, 409 · 40915 while a secret-until-the-end question is published and not every published question has ended.
  - `@vocdoni/api-types`: `ProcessVotersParams`, `ProcessVotersResponse`, `hasVotedUnknown?` on `ProcessParticipantQuestionVote` (also sent by `/participants`), and `ApiErrorCode.VotersListAnonymous` (40049, 403: anonymous census) and `ApiErrorCode.VotersListNotYetAvailable` (40915, 409: a secret-until-the-end question is published and not every published question has ended).

### Patch Changes

- 58a8fe6: README examples use the production API address, `https://api.vocdoni.io`.
- Updated dependencies [e35378a]
- Updated dependencies [ebd2311]
- Updated dependencies [5c51cc1]
  - @vocdoni/api-types@2.12.0
  - @vocdoni/ballot@1.7.2

## 2.12.0

### Minor Changes

- cba8636: Support the scheduled maintenance window (vocdoni/saas-backend#872).

  - `@vocdoni/api-types`: `InfoResponse` gains `maintenance?: { from: string; until: string }` (present until the window ends); `ApiErrorCode.Maintenance` (50304) is exported.
  - `@vocdoni/api-client`: `VocdoniApiError.maintenance` carries the `X-Maintenance-Window` a refused write announced (`parseMaintenanceWindow` is exported too), next to the existing `retryAfterMs`. `jobs.waitFor` reads the window from every poll and, when it starts before the deadline, waits `timeoutMs` past its end, so jobs the backend holds through the window (votes relayed by `ElectionProvider` included) no longer time out. No option to pass. The window is compared against the server clock when the poll's `Date` header is readable (browsers need the API to expose it through CORS), so a skewed device clock does not cancel the extension.

### Patch Changes

- Updated dependencies [22f841f]
- Updated dependencies [4fc1d00]
- Updated dependencies [cba8636]
  - @vocdoni/api-types@2.11.0
  - @vocdoni/ballot@1.7.1

## 2.11.1

### Patch Changes

- bb5f9d5: Add `totalCensus` and `identifiedUsers` to `QuestionResults`, and a process-wide `VotingProcessResults` (`voteCount`, `totalCensus`, `identifiedUsers`), flattened at the root of `VotingProcessResultsResponse` and as `results` on a published process read. `QuestionResults.abstentions` is removed, as the backend no longer sends it. Its replacement means something different: `max(totalCensus - voteCount, 0)` counts every eligible voter who didn't vote and changes live (a revocation lowers `totalCensus`), while the old field counted only voters who logged in without voting, frozen at close. For that meaning, start from `identifiedUsers`, which can be below `voteCount`.
- Updated dependencies [a0ce355]
- Updated dependencies [bb5f9d5]
  - @vocdoni/api-types@2.10.0
  - @vocdoni/ballot@1.7.0

## 2.11.0

### Minor Changes

- c4e1b66: Send a secret-until-the-end multichoice blank as the K = max(minChoices, 1) trailing blank choices the backend stores. `elections.create` and `elections.update` build the group from the one blank sent, and drop that question's `ballotProtocol` when type and typeSetup derive it; a `ballotProtocol` they can't express throws. The blank-choice checks now refuse a group larger than `maxChoices`. On singlechoice and plaintext multichoice, a trailing run of copies of the first blank collapses to that one blank, and a typed question's `ballotProtocol` is dropped with it. A different second blank is refused on every question type. `Choice.blank` documents the group.
- 0ac2d75: A refused `sign`, `sign-batch`, `blind-point` or `blind-sign` now says why (saas-backend#906). `@vocdoni/api-types` adds `SignRefusalData` (`{ reason?, ballots? }`, never both), `SignRefusal` (`{ index, upstreamId, reason }`) and `SignRefusalReason` (the check's reasons plus `unknown_election`), types the `data` of 40001, 40018 and 40801 as `SignRefusalData | undefined`, and adds `SignRefusalData` to the `data` of 40037. `@vocdoni/api-client` adds `signRefusal(err)`, which reads it from any `VocdoniApiError` (including the 400 40037 `unavailable` of a blind round, and one thrown by another copy of the package), skips malformed ballot entries, reads a missing `upstreamId` as `''`, and returns `undefined` when the error carries no reason and no well-formed ballot.

  `vote()` reads the refusal instead of re-checking. A sign batch refused with `data.ballots` drops exactly the refused questions, lists the ones given a ballot in `droppedQuestions` with the CSP's reason, and signs the rest once; it relays the stored txs alone when nothing else is left. With none stored, it throws `NoOpenQuestionError` (each refused question with its reason) when every reason says the question is not open (`closed`, `canceled`, `paused`, `not_started`, `not_published`), and rethrows the refusal otherwise. A ballot with no `upstreamId` maps by its index only outside an anonymous census, where a blind-sign index does not match the request. A whole-request `data.reason` (`not_in_census`, `zero_weight`, `unavailable`, even sent with `ballots`), a refused ballot outside the batch, or a second refusal is thrown with its `data`. A 401 with no `data` (an older backend), or with no well-formed ballot, keeps the re-check of the previous release.

  `<ElectionQuestions />` words a refusal by its reasons: closed, not open yet and ineligible ballots reuse those texts, `not_in_census` and `zero_weight` reuse the form and auth texts, and `unavailable` and `unknown_election` get `errors.vote_refused_unavailable` and `errors.vote_refused_unknown_election`.

  Org-key tx jobs can stay pending ~15 min when the chain drops a tx, up to ~30 min while the organization recovers a dropped publish tx (saas-backend#925). `ActionsProvider` now waits up to 35 min for its status job, and stops waiting when it unmounts or the election changes; `jobs.waitFor` keeps its 5 min default, so pass `timeoutMs` of at least 35 min to wait for `setQuestionStatus`, `bulkSetQuestionStatus` or `addCensusMembers` jobs. A status change may answer 409 40905, now `ApiErrorCode.QuestionChangePending` (a change of this question is still being confirmed; retry in a few seconds), and 503 50303 while the organization's txs are busy (retry after Retry-After).

### Patch Changes

- Updated dependencies [c4e1b66]
- Updated dependencies [7c5a2e9]
- Updated dependencies [c4e1b66]
- Updated dependencies [0ac2d75]
  - @vocdoni/ballot@1.6.0
  - @vocdoni/api-types@2.9.0

## 2.10.0

### Minor Changes

- 75d12ea: Add `Choice.blank` for the explicit blank-vote choice, and have `elections.create` and `elections.update` reject misplaced blank choices before sending them. The vote relay's refusal of a plaintext ballot that breaks its question's rules is now `ApiErrorCode.InvalidBallot` (40187).

### Patch Changes

- Updated dependencies [75d12ea]
- Updated dependencies [75d12ea]
  - @vocdoni/ballot@1.5.0
  - @vocdoni/api-types@2.8.0

## 2.9.0

### Minor Changes

- 232a4c3: Add the `try` network: `VocdoniNetwork` gains `'try'`, `VOCDONI_NETWORKS.try` points at `https://api-try.vocdoni.net/v2` and `https://try.explorer.vote`, and `networkFromChainId` maps the `TRY` chain segment (`vocdoni/TRY/1`) to it, so explorer links resolve on that chain.

## 2.8.2

### Patch Changes

- Updated dependencies [8b29aef]
  - @vocdoni/api-types@2.7.0
  - @vocdoni/ballot@1.4.2

## 2.8.1

### Patch Changes

- 648fa99: Refresh the package READMEs: add npm version badges and fix links that no longer worked.

  The license changes from GPL-3.0-or-later to LGPL-3.0-or-later.

- Updated dependencies [648fa99]
  - @vocdoni/api-types@2.6.1
  - @vocdoni/ballot@1.4.1

## 2.8.0

### Minor Changes

- 2be5f7e: `jobs.waitFor` waits up to 5 minutes by default (was 60 s), backs off from `intervalMs` to the new `maxIntervalMs` option (default 5 s) with jitter, and retries transient poll failures (network errors, 429, 502, 503, 504) for up to the new `maxFailingMs` (default 1 min) in a row, honouring `Retry-After`. A relayed vote that waits more than a minute for its block is no longer reported as failed while it is still being included. `VocdoniApiError` gains `retryAfterMs`.
- ec078a9: New network helpers: the `VocdoniNetwork` type (`'dev' | 'stg' | 'prod'`) and the `VOCDONI_NETWORKS` table of gateway and explorer URLs, `isVocdoniNetwork`, `networkFromChainId(chainId)` (`undefined` for an unknown chain, no silent fallback to dev), `resolveNetwork`, `explorerUrl`, and the link builders `explorerVoteUrl`, `explorerElectionUrl` and `explorerOrganizationUrl`. `client.network()` derives the network from `info().chainId`. New id predicates `isProcessId`, `isVochainElectionId`, `isOrganizationAddress`, and `normalizeOrganizationAddress`.

  **Behaviour change:** `normalizeVotingProcess`, and so `elections.get()` and `elections.list()`, now return `orgAddress` `0x`-prefixed and lowercase, as the organization routes use it. Code that compared it to the unprefixed wire value, or prefixed it itself (`'0x' + orgAddress`), must drop that; compare addresses through `normalizeOrganizationAddress`.

### Patch Changes

- ec078a9: Ids interpolated into request paths are now percent-encoded, so an id containing `/`, `?` or `#` can no longer reach another endpoint. An empty, `.` or `..` id rejects with a `TypeError` before any request is sent.
- Updated dependencies [ec078a9]
- Updated dependencies [6705c31]
- Updated dependencies [ec078a9]
  - @vocdoni/ballot@1.4.0
  - @vocdoni/api-types@2.6.0

## 2.7.0

### Minor Changes

- 7c9908a: Add `hashMemberPassword(orgAddress, password)` to compute the client hash expected by `OrgMember.password` and `AuthRequest.password`, so integrators no longer copy the formula. The `AuthRequest.password` docs now give the correct wrong-password error (401, code 40802) instead of 40029.

### Patch Changes

- Updated dependencies [7c9908a]
  - @vocdoni/api-types@2.5.1
  - @vocdoni/ballot@1.3.4

## 2.6.0

### Minor Changes

- 88f1444: Pay-per-process billing methods: `elections.getPrice`, `checkout`, `getCheckout`, `cancelCheckout` and `censusCheckout`, `organizations.getWallet`, `topUpWallet` and `updateManaged`, and `client.pricing()`. `VocdoniApiError` carries the error `data`, with `isApiError` and `isCensusGrowthQuote` to narrow it. `publishAndWait` no longer times out after 60 s by default.

### Patch Changes

- Updated dependencies [88f1444]
  - @vocdoni/api-types@2.5.0
  - @vocdoni/ballot@1.3.3

## 2.5.0

### Minor Changes

- cd15073: Add `elections.verifyVotes(nullifiers)` (`POST /votes/verify`): checks vote nullifiers against the chain, one `{ nullifier, verified, … }` per nullifier in request order. An unreachable chain throws instead of reporting "not voted".

### Patch Changes

- 5dd0cf4: Census updates report per question. `QuestionJobResult` is new and `JobResult` gains `questions`, the per-question outcomes of `set_process_status` and `set_process_census` jobs in target order. On a census update, `noOp: true` means no transaction was sent because the election was no longer open on chain or already had the room, and a job fails if any attempted resize failed while the other resizes still apply. `UpdateProcessCensusResponse` and `elections.addCensusMembers` document that `jobId` is absent when no election can grow (only READY/PAUSED questions are resized), so callers must skip `jobs.waitFor` then.
- Updated dependencies [5dd0cf4]
- Updated dependencies [9d81ed8]
- Updated dependencies [cd15073]
  - @vocdoni/api-types@2.4.0
  - @vocdoni/ballot@1.3.2

## 2.4.0

### Minor Changes

- 87e1df7: `OrgMember.weight` is now typed as a decimal `string` (e.g. `'2'`), matching what `POST` and `PUT /organizations/{address}/members` decode and what member reads return. It was typed as `number`, so `organizations.addMembers` and `organizations.upsertMember` sent a JSON number that the backend rejected with a 400, and setting a weight from TypeScript needed a cast. `OrgMember` also gains the write-only `password` field the backend accepts.

  `organizations.upsertMember` now resolves to `UpsertOrgMemberResponse` (`{ id, censusJobIds?, errors? }`), which is what the route returns. It was typed as the member, but only `id` was ever set. `AddMembersResponse` gains `censusJobIds`, and its `errors` admits the `null` the backend sends. `DeleteMembersResponse` gains `censusJobIds` and `errors`, and `updateGroup`/`deleteGroup` resolve to the new `UpdateGroupResponse` when the backend reports census resize jobs or errors.

  **Why a minor.** The type corrections above are fixes: on their own they would be a patch. The bump is minor because this also adds public API surface: the new `UpsertOrgMemberResponse` and `UpdateGroupResponse` types, and the `OrgMember.password` and `censusJobIds`/`errors` fields.

  **Why not a major.** The corrections break compilation for some callers, but no working runtime behaviour:

  - Writing a numeric weight already failed with a 400.
  - Reading `weight` always returned a string, so code typed against `number` was reading a value the type misdescribed. Comparisons such as `(m.weight ?? 1) > 1` worked by coercion and now need `Number(m.weight)`. Arithmetic such as `m.weight + 1` concatenated strings and was already wrong.
  - Of `upsertMember`'s result, only `id` was ever set, and it still is.

  To migrate, write weights as decimal strings (`weight: 2` → `weight: '2'`), drop any `as unknown as number` cast, convert weights you read with `Number(...)` (or `BigInt(...)` above 2^53), and read only `id`/`censusJobIds`/`errors` from `upsertMember`.

- 81e69c3: Add `resolveEndDate(process)` (`endedAt ?? endDate`, ignoring an unparseable `endedAt` or one before `startDate`) and `questionsEndedAt(questions)` (the latest `endedAt` once every question has one) to `@vocdoni/api-client`, so consumers outside the React components can show when a vote really stopped. `ElectionSchedule` and `ElectionResults` now use them, and `@vocdoni/react-components` re-exports both. This adds `@vocdoni/api-client` (>= 2.4.0) as a peer dependency of `@vocdoni/react-components`; it is already required by `@vocdoni/react-providers`.

### Patch Changes

- Updated dependencies [d4b49e7]
- Updated dependencies [87e1df7]
- Updated dependencies [95afadb]
  - @vocdoni/api-types@2.3.0
  - @vocdoni/ballot@1.3.1

## 2.3.0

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

### Patch Changes

- 7e0fbb9: Infer the ballot type from the protocol first and use a declared type name (SaaS `type`, legacy `metadata.type.name` / `meta.type.name`) only to break ties the protocol can't resolve. A name picks among the layouts the shape admits; a name the shape rules out is now ignored instead of overriding it — e.g. an approval ballot over three options labelled `single-choice-multiquestion` decodes as approval, and a `ranked` name on `maxCount: 1` is single-choice. Questions with no `ballotProtocol` are still typed by name alone. The same rule applies at election level against `voteType`. `declaresRanked`, `isPickSlotLayout`, `questionSelectionRange` and the creation-time checks in `@vocdoni/api-client` follow the same answer. A question declared `ranked` with `maxValue: 0` is still refused at creation and encode time, but now decodes as budget. When the choices are known, a `ranked` name also needs `maxCount` to equal the option count, and the legacy `multiple-choice` name stays pick-slot over two options with more repeatable slots than options (`{maxCount: 3, maxValue: 1}` over 2 choices). A `ranked` name doesn't need `uniqueValues`, so ranked questions created without it keep decoding as ranked. A legacy `multiple-choice` question with a single pick and abstain enabled stays pick-slot, so its abstentions keep being counted and cast.
- Updated dependencies [7e0fbb9]
- Updated dependencies [e9b8476]
- Updated dependencies [8781d04]
  - @vocdoni/ballot@1.3.0
  - @vocdoni/api-types@2.2.0

## 2.2.0

### Minor Changes

- 6f3fa07: Disable voting before a process's scheduled start, and explain why the vote button is disabled.

  The chain rejects votes cast before a process's `startDate`, but the backend reports the questions of such a process as live (`READY`), so the public voting page let voters complete the whole flow and silently discarded the vote (#53). This restores the pre-refactor behaviour the old SDK provided:

  - `@vocdoni/api-client`: `computeProcessStatus(questions, { startDate, now })` reads a live question as `UPCOMING` while `startDate` is ahead; `isLive` / `isUpcoming` pass the process's own `startDate` and accept an optional `now`; new `isBeforeStart(startDate, now)` helper.
  - `@vocdoni/react-providers`: `useElection().status` honours the process's `startDate` and flips from `UPCOMING` to `ONGOING` on its own when the start passes, without a refetch. Everything that gates on `status === 'ONGOING'` (the vote button, the question fields) stays disabled until then.
  - `@vocdoni/react-components`: `<ElectionQuestions />` now renders a failed cast instead of dropping it. The form submits through react-hook-form, whose `handleSubmit` rejects when the handler throws; with nothing awaiting that promise the chain's rejection was lost and the page stayed silent. The failure is recorded as the form-level error `root.vote` and rendered through the `QuestionsError` slot with `variant='form'`, keeping the reason the chain reported (relayed verbatim by the backend as each envelope's `error`). New `errors.vote_failed`, `errors.vote_partial` and `errors.vote_failed_unknown` i18n keys. `useQuestionsForm().vote()` resolves `false` on a failed cast rather than rejecting; `useElection().vote()` still throws.
  - `@vocdoni/react-components`: `getElectionDate` now reports an unparseable date as absent (`undefined`) instead of returning a truthy `Invalid Date`, which threw inside date-fns `format` and could take a render down. The default `VoteButton` slot also no longer erases a `title` the caller passed when the SDK has no reason of its own to supply.
  - `@vocdoni/react-components`: `<VoteButton />` passes its slot a new `tooltip` prop naming why it is disabled ("Voting opens on …", "Voting not open yet", "Voting is paused", "Voting has ended", "Voting was canceled", "You have already voted", "Identify first to vote", "You are not eligible to vote in this process"); the default slot renders it as the button's `title`. New `vote.disabled.*` i18n keys.

- 7165b53: Send the configured language to the API. `new VocdoniApiClient({ apiUrl, lang })` now appends `?lang=<value>` to every request, so the OTP email/SMS triggered by `elections.authStep0()` and `elections.resend()` reaches the voter in the language they are actually reading — until now those always came out in the backend's fallback language, whatever the UI showed.

  `lang` accepts a string or a sync/async getter (`lang: () => i18n.language`), matching `authToken`, and the new `client.setLang(lang)` changes it after construction for the voter who switches locale mid-session — the next request carries the new value, with no need to rebuild the client. Leave `lang` unset, or `setLang(undefined)`, and no param is sent at all. Per-call params are untouched: `lang` is a default, so an explicit param of the same name still wins. A `lang` getter that throws degrades to sending nothing rather than failing the request — a locale is cosmetic, the call it rides on is not.

  One behaviour change worth knowing about: the client now keeps its own snapshot of the config fields you pass in (including inherited properties), so setters never mutate yours. Mutating that object after construction — `config.authToken = next` — no longer affects the client; use the getter form for values that change, or update credentials with `client.setAuthToken(...)`.

  Add `client.setAuthToken(authToken?)` to replace the default Bearer token after construction. It accepts a string or sync/async getter, just like the constructor option; call `setAuthToken()` or `setAuthToken(undefined)` to clear the default Authorization header. Token getter failures continue to reject requests.

### Patch Changes

- Updated dependencies [7165b53]
  - @vocdoni/api-types@2.1.0
  - @vocdoni/ballot@1.2.1

## 2.1.0

### Minor Changes

- 49e57c8: Merge the voter CSP client into `ElectionsClient`; `client.processes` stays as a deprecated alias.

  `client.elections` (`ElectionsClient`) and `client.processes` (`ProcessesCspClient`) were never two resources. Both wrapped the same `/processes/{id}` endpoints through the same `up-fetch` instance — so they had identical auth behaviour — and two methods, `getQuestion` and `signInfo`, were duplicated verbatim between them. The "admin surface vs voter surface" split the docblocks claimed never held either: `vote`, `voteBatch`, `get`, `list`, `getResults` and `getQuestion` are all public voter calls that lived on `elections`, and a voter app built with no API key at all already had to call both properties. The split is a fossil — `ElectionsClient` was written against the old singular `/process/*` routes and kept its name when the resource moved to `/processes`, then `ProcessesCspClient` arrived later named after the route family. `react-providers` resolved its half of the same duplication when `ProcessProvider` was merged into `ElectionProvider`; this finishes the job one layer down.

  `ElectionsClient` now carries all 30 methods: the public process/question/results reads, the authenticated authoring writes, the voter CSP flow (`authStep0`, `authStep1`, `resend`, `check`, `sign`, `signBatch`, `blindPoint`, `blindSign`, `weight`), and the vote relay.

  **Nothing breaks at runtime.** `client.processes` is the very same instance as `client.elections`, and the exported `ProcessesCspClient` is an alias of `ElectionsClient` (`ProcessesCspClient === ElectionsClient`, so `instanceof` works either way). Both are deprecated and **will be removed in the next major version** — migrate by replacing `client.processes.` with `client.elections.`, which is a pure rename with no signature changes.

  In `@vocdoni/api-voting`, `BlindCspApiClient` accepts a client keyed by either `elections` or the deprecated `processes`, so clients written against api-client 2.x keep working — including a whole api-client 2.x `VocdoniApiClient`, where both keys exist but only `processes` carries the blind methods, so the endpoints are resolved by capability rather than by key name. The endpoint shape is now exported separately as `BlindCspEndpoints`. Note `BlindCspApiClient` is now a union type alias rather than an interface, so it can no longer be `extends`-ed or `implements`-ed — annotate the object instead. That fallback is removed in the next major too.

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

### Patch Changes

- 833a472: Read a ranking back out of a ranked election.

  A ranked question could be encoded but not decoded: its results were only ever readable as
  "how many voters ranked each option", which is the same number for every option and
  therefore useless. The winner was unrecoverable through the SDK, and any UI built on
  `inferQuestionBallotType` rendered a checkbox group for it.

  The obstacle is that a ranked `ballotProtocol` is **byte-identical** to a pick-slot
  multichoice whose voters fill every slot, while meaning the transpose of it — ranked reads
  the field index as the _option_ and its value as the _rank_; pick-slot reads the field
  index as a _slot_ and its value as the _chosen option_. No shape rule can separate them, so
  this plugs into the declared-name channel instead:

  ```ts
  // creation — the raw protocol alone is ambiguous, the metadata bag is not
  {
    choices: [/* … */],
    ballotProtocol: { maxCount: 4, maxValue: 3, uniqueValues: true, /* … */ },
    metadata: { type: { name: 'ranked' } },
  }
  ```

  The backend's own `type` vocabulary is `['singlechoice', 'multichoice']` and rejects
  anything else, but it stores and echoes the creator metadata bag verbatim — the same route
  the legacy `multiple-choice` name already uses — so no backend change is involved.
  `type: 'ranked'` is read too, for callers keeping their own record of the kind.

  **`@vocdoni/ballot`**

  - `BallotType.Ranked`, selected only by that declaration. It is never inferred from the
    protocol, because nothing in the protocol distinguishes it.
  - `decodeQuestionResults` / `decodeResults` aggregate ranked questions with **Borda**
    (`Σ count × rank`) — the only method the tally can express, since it is a per-field
    histogram with the individual ballots already discarded, and what `saas-integrator-demo`
    computes. `votes` is therefore **points, not voters**, and percentages are each option's
    share of the total points. **No `abstain` bucket**: those sentinel columns are a pick-slot
    device for unfilled slots, and a ranking has none.
  - `rankedOrderToScores(question, order)` turns the voter's ordering (choice values, best
    first) into the wire ballot, applying the canonical **highest = best** orientation. Use it
    rather than building the array by hand: the decode is an index-weighted sum, so a ballot
    ranked with `0` as "best" is perfectly valid and elects the loser, with nothing on either
    side able to notice. It throws on a ranking that repeats a choice, names an unpublished
    one, or leaves any option unranked.
  - `encodeQuestionSelections(question, selections)` encodes what a voter-facing form
    collects, for **any** ballot type: the ordering for a ranked question (transposed for
    you), the raw selections for everything else. The per-type branch lives here rather than
    at every call site, where writing it the wrong way round produces a valid ballot that
    elects the loser. Prefer it over `encodeQuestionBallot` in UI code.
  - `encodeQuestionBallot` / `encodeBallot` keep passing a ranking straight through, and still
    refuse a duplicated rank or one above `maxValue`. They now also refuse a ranking that is
    not **one rank per option** — previously a short slate encoded fine while
    `validateSelections` rejected the identical input, so a UI gating its submit button on the
    validator disagreed with the codec. `validateSelections` gained the matching ranked rules,
    `questionSelectionRange` reports `{min: n, max: n}` (a partial ranking cannot be counted),
    and `declaresRanked(question)` exposes the check — resolving the declared name exactly as
    `inferQuestionBallotType` does, so the two can never disagree in either direction.
  - Two more ranked defects are refused for every voter and at creation, because no individual
    ballot shows either: **two choices sharing a `value`** (the ballots stay well-formed, but
    the decoded rows are keyed by choice value, so two options return under one id and a
    ranking cannot order them), and an election-level `ranked` declaration carrying **more than
    one question** — a ranking fills the whole ballot, so `inferBallotType` now throws rather
    than let `encodeBallot` put only `questions[0]` on the wire and `decodeResults` report
    `questions[0]`'s scores for every question.
  - `unrankableProtocolReason(numChoices, maxValue)` catches the one protocol a ranking can
    never survive: `maxValue: 0`. That means "no upper bound" for every other type, but on
    chain it switches the scrutinizer to discrete aggregation — one column per option instead
    of a histogram — so the Borda index-weighted sum scores every option zero however anyone
    votes, and the result is indistinguishable from an election nobody voted in. Folded into
    `unsatisfiableQuestionReason` (whose parameter type gained `metadata`, needed to see the
    declaration) and refused up front by both encoders and `validateSelections`, so the three
    cannot drift apart.

  **`@vocdoni/react-components`**

  - Ranked questions render a **rank widget** — one position control per option, through a new
    `QuestionRankChoice` slot — instead of the checkbox group they used to get. Assigning an
    option a position another holds swaps the two. The default slot is a `<select>`; override
    it for drag-and-drop.
  - `QuestionSelectionMode` gained `'ranked'` alongside `'single'` / `'multiple'`.
  - The form collects the voter's ordering and `QuestionsFormProvider` encodes it with
    `encodeQuestionSelections`; submitting is blocked until every option is placed. Assigning
    a position held by another option when the moved one was unranked now **reseats** the
    displaced option in the first free place instead of silently dropping it.
  - `<QuestionsTypeBadge />` and `<QuestionTip />` label and count ranked questions.

  **`@vocdoni/api-client`**

  - `elections.create` / `update` validate each question's ballot config with the
    _question_-level rule instead of the protocol-level one, so a question declared `ranked`
    with `maxValue: 0` — or with duplicate choice values — is refused at the one moment it can
    still be fixed. The protocol-level rule waves both through by design: it mirrors the
    backend, which has no concept of a ranked question.

  The integration suite now casts a real ranked vote and asserts the recovered ordering plus
  the raw matrix the chain produced, replacing the placeholder that had to enshrine a
  meaningless tally.

  Closes #22.

- Updated dependencies [e6ff0b2]
- Updated dependencies [833a472]
- Updated dependencies [7492468]
  - @vocdoni/api-types@2.0.0
  - @vocdoni/ballot@1.2.0

## 1.2.1

### Patch Changes

- fbe32bf: Refuse questions that publish an option no voter can cast.

  A ballot config can be perfectly satisfiable and still carry a choice that is dead on
  arrival. That failure is nastier than an all-zero tally: the election runs, most votes
  count, and the unreachable option quietly polls zero while `voteCount` keeps rising.
  Confirmed against a live chain (`integration/value-skew.itest.ts`) — the API accepts the
  config, the relay accepts the ballot, the chain counts the envelope, and the scrutinizer
  discards it at aggregation with no error on any surface:

  ```
  API ACCEPTED the malformed election (values 1/2/3 under maxValue 2)
  member 1 → wire [1] relay=completed
  member 2 → wire [3] relay=completed
  voteCount  = 2
  raw matrix = [["0","1","0"]]     ← C1 counted, C3 lost
  ```

  - New `uncastableChoicesReason(question)` / `hasUncastableChoices(question)` explain
    the defect, or return `null`/`false` when every choice is reachable. The rule follows
    how each layout addresses its fields:
    - **single-choice** is _value_-addressed (the field carries `choice.value` and the
      results row is indexed by it), so every value must fit `0..maxValue` and no two
      choices may share a value — duplicates read the same column, so one vote is counted
      for both and the percentages sum past 100. Sparse values are legal and deliberate;
      `maxValue` is derived from the highest value, not the option count, and unused
      columns simply stay empty. `maxValue: 0` means unbounded, not a ceiling of zero.
    - **pick-slot multichoice** shares one value space with the abstain sentinels
      (`choices.length`, `+1`, …, and decode claims every column `>= choices.length`), so
      its values must be exactly the _set_ `0..choices.length-1` — in any order, since
      nothing in that layout is positional — and `maxValue` must still clear the highest
      of them.
    - **approval / dense multichoice / budget / quadratic** are position-addressed, where
      `choice.value` is a display label the wire never sees, and carry no constraint.
  - `client.elections.create/update` rejects the config at creation, where it is still
    fixable; after publish the only remedy is a new election. This is a gap the backend
    does not cover — `VoteTypeFromQuestion` passes a raw `ballotProtocol` straight through
    without ever comparing it to the question's own choice values.
  - At **encode** time the two halves of the rule are treated differently, because they
    fail differently:
    - A value above `maxValue` is already caught per ballot by `assertEncodedBallot`, so
      only the voter picking the unreachable option is refused. The live run above shows
      why the line is drawn there: on such an election the in-range votes are still
      tallied correctly, and refusing everybody would discard ballots the chain records
      fine. `encodeBallot` / `encodeQuestionBallot` now explain _why_ when this happens,
      replacing the wire-level "field 0 is 3, above maxValue 2" with the election-level
      diagnosis. Failure path only — a healthy vote pays nothing for it.
    - A pick-slot value colliding with the abstain sentinels has no per-ballot backstop:
      the colliding values are _within_ `maxValue`, so no individual ballot is wrong while
      abstentions and real picks are being conflated. That one is refused up front, for
      every voter.
  - `validateSelections` mirrors the same split, so a UI gating its submit button on it no
    longer enables a vote that `encodeBallot` then refuses.
  - `isPickSlotLayout(question)` is now the single home for the pick-slot/dense
    discrimination, replacing three hand-written copies (one of them a de Morgan'd
    negation) in encode, decode and the reachability check.
  - `@vocdoni/react-components` no longer renders the encoder's creator-facing explanation
    as a voter's field error. A question that cannot accept votes shows a voter-appropriate
    message (`errors.question_not_votable`); the technical detail goes to the console.

  Only reachable through a raw `ballotProtocol`: the named types either derive their bounds
  _from_ the values (`singlechoice`) or ignore them entirely (`multichoice`). Decoding is
  unchanged — single-choice results are read by `choice.value`, which is the backend
  contract (saas-backend `account/ballot.go` and `db/types.go`) and is now pinned by unit
  tests and a live round-trip (`raw matrix = [["0","1","1","1"]]` for values 1/2/3, column 0
  empty) so it is not "fixed" into positional indexing. See integrator-sdk#28.

- Updated dependencies [d9212f0]
- Updated dependencies [a5f94b1]
- Updated dependencies [4491324]
- Updated dependencies [fbe32bf]
  - @vocdoni/api-types@1.2.0
  - @vocdoni/ballot@1.1.0

## 1.2.0

### Minor Changes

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

### Patch Changes

- Updated dependencies [e7a7dae]
- Updated dependencies [e7a7dae]
- Updated dependencies [242f6f0]
  - @vocdoni/ballot@1.0.0
  - @vocdoni/api-types@1.1.2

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

- Updated dependencies [f84bf33]
  - @vocdoni/api-types@1.1.1

## 1.1.0

### Minor Changes

- 180a9b3: Support the batch vote relay (`POST /votes`, saas-backend#610). New `RelayVotesRequest` and per-envelope `VoteJobResult` types, the `relay_votes` job type, and `JobResult` gains `nullifier`/`processId` (seeded at job creation on relay jobs — readable while pending) plus `votes` (batch outcomes in request order; present on failed jobs too). `elections.voteBatch()` relays up to 100 signed envelopes in one call that the backend accepts or rejects as a unit, and `jobs.waitFor()` gains an `onPoll` callback to observe intermediate job states (e.g. batch entries settling one by one). Also documents that `CensusSpec.groupId` round-trips on process reads since saas-backend#606 (and that org-wide censuses no longer report an all-zeros `groupID` on the org censuses list).

### Patch Changes

- 8212fcd: Normalize the wire question status `READY` to `ONGOING` at the read boundary. The backend emits `READY` for a live question — semantically identical to `ONGOING`, the only name `QuestionStatus` declares — which leaked through `elections.get`/`list`/`getQuestion` and broke every `status === 'ONGOING'` comparison downstream (e.g. `VoteButton` disabling itself on a live process). All process/question reads now map it via the exported `normalizeQuestionStatus`/`normalizeVotingProcess`, and `computeProcessStatus` also normalizes defensively so raw wire data that skipped the client (e.g. SSR payloads passed to `<ElectionProvider election>`) derives correctly too. The lowercase `ready` of the write API (`SetElectionStatusRequest`, bulk question status) is unchanged.
- Updated dependencies [180a9b3]
- Updated dependencies [41497df]
- Updated dependencies [8212fcd]
  - @vocdoni/api-types@1.1.0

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

- f6ed4f3: Remove `BundleClient.getParticipant()` (breaking). The by-id participant reads
  — bundle-scoped and the process-scoped equivalent — were backend placeholders
  that always returned `null` (pending a CSP indexer lookup that never landed),
  no frontend ever called them, and the backend is removing the endpoints from
  the API. Voter status checks go through `check()` / `signInfo()` /
  `participantsCheck()`; admin member lookups through `elections.participants()`.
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

- b3dd6b9: `jobs.waitFor` accepts a new optional `expectType` in `WaitForJobOptions`; when set, a completed job with a different type now throws instead of resolving silently.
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

### Patch Changes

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

- Updated dependencies [915f278]
- Updated dependencies [d65439b]
- Updated dependencies [9bb1937]
- Updated dependencies [a280996]
- Updated dependencies [7801e6d]
- Updated dependencies [0d630b3]
- Updated dependencies [19a0b09]
- Updated dependencies [0f27337]
- Updated dependencies [0b4c33b]
- Updated dependencies [2a0cbed]
  - @vocdoni/api-types@1.0.0

## 0.0.1

### Patch Changes

- Initial release
- Updated dependencies
  - @vocdoni/api-types@0.0.1
