# @vocdoni/react-providers

## 4.6.1

### Patch Changes

- 58a8fe6: README examples use the production API address, `https://api.vocdoni.io`.

## 4.6.0

### Minor Changes

- 4fc1d00: CspAuth: server-driven resend countdown, the code step's own refusals, and es/ca translations

  - `auth0` and `resend` return the server's `coolDownTime` (ms); the code step counts down from it and
    disables the resend button (`resendDisabled` slot prop), also after a 40103 (`CspCooldownError`).
  - Words saas-backend's code refusals: 40104 wrong code, 40105 locked, 40106 expired (also on a resend),
    40107 a code from an earlier, expired message. 40001 stays for older backends.
  - A recognised refusal is thrown as `CspAuthError` and shown as worded, without the "Failed to resend
    code" prefix. A 40103 with a wait says the seconds left.
  - Adds Spanish (es) and Catalan (ca) translations for the CSP section.

## 4.5.1

## 4.5.0

### Minor Changes

- 0ac2d75: A refused `sign`, `sign-batch`, `blind-point` or `blind-sign` now says why (saas-backend#906). `@vocdoni/api-types` adds `SignRefusalData` (`{ reason?, ballots? }`, never both), `SignRefusal` (`{ index, upstreamId, reason }`) and `SignRefusalReason` (the check's reasons plus `unknown_election`), types the `data` of 40001, 40018 and 40801 as `SignRefusalData | undefined`, and adds `SignRefusalData` to the `data` of 40037. `@vocdoni/api-client` adds `signRefusal(err)`, which reads it from any `VocdoniApiError` (including the 400 40037 `unavailable` of a blind round, and one thrown by another copy of the package), skips malformed ballot entries, reads a missing `upstreamId` as `''`, and returns `undefined` when the error carries no reason and no well-formed ballot.

  `vote()` reads the refusal instead of re-checking. A sign batch refused with `data.ballots` drops exactly the refused questions, lists the ones given a ballot in `droppedQuestions` with the CSP's reason, and signs the rest once; it relays the stored txs alone when nothing else is left. With none stored, it throws `NoOpenQuestionError` (each refused question with its reason) when every reason says the question is not open (`closed`, `canceled`, `paused`, `not_started`, `not_published`), and rethrows the refusal otherwise. A ballot with no `upstreamId` maps by its index only outside an anonymous census, where a blind-sign index does not match the request. A whole-request `data.reason` (`not_in_census`, `zero_weight`, `unavailable`, even sent with `ballots`), a refused ballot outside the batch, or a second refusal is thrown with its `data`. A 401 with no `data` (an older backend), or with no well-formed ballot, keeps the re-check of the previous release.

  `<ElectionQuestions />` words a refusal by its reasons: closed, not open yet and ineligible ballots reuse those texts, `not_in_census` and `zero_weight` reuse the form and auth texts, and `unavailable` and `unknown_election` get `errors.vote_refused_unavailable` and `errors.vote_refused_unknown_election`.

  Org-key tx jobs can stay pending ~15 min when the chain drops a tx, up to ~30 min while the organization recovers a dropped publish tx (saas-backend#925). `ActionsProvider` now waits up to 35 min for its status job, and stops waiting when it unmounts or the election changes; `jobs.waitFor` keeps its 5 min default, so pass `timeoutMs` of at least 35 min to wait for `setQuestionStatus`, `bulkSetQuestionStatus` or `addCensusMembers` jobs. A status change may answer 409 40905, now `ApiErrorCode.QuestionChangePending` (a change of this question is still being confirmed; retry in a few seconds), and 503 50303 while the organization's txs are busy (retry after Retry-After).

- 0ac2d75: `useElection().vote()` takes an optional third argument, `VoteCallOptions` (exported), whose `only: readonly string[]` names the questions the call sends. An open question outside `only` gets no CSP signature, no tx, no `voteStatus` entry (any previous one is cleared) and no `droppedQuestions` entry, and stays answerable by a later call; the others keep reporting their usual status. Ballots (pass `[]`) and memos of questions outside `only` are ignored. `only` must be a non-empty array of the process's question ids, or `vote()` throws before anything is checked or signed. When every named question is already on chain it throws the new exported `QuestionsAlreadyVotedError` (`questions: {questionId}[]`, the named ones), even if an unrelated question is pending. A pending question (stored tx) outside `only` is re-sent only by a call that sends at least one named question; a call that can send none throws first and re-sends nothing (the next call or the connect re-sends it). The call returns, and sets `voteId` to, a named question's vote id; `voteIds` keeps every question it landed. If the re-send of a pending question outside `only` fails after the named ones landed, `vote()` throws `PartialVoteError` (`succeeded` holds the named ones, `failed` the outside one) and `useQuestionsForm().vote` returns `false` with a `root.vote` error: a step-by-step UI should read `succeeded` (or `voteIds`) before deciding not to advance. Repeating the same call then throws `QuestionsAlreadyVotedError`: the retry must name the failed question (or drop `only`); a connect also re-sends it. Without the option nothing changes.

  `useQuestionsForm().vote(values, { only })` (also a `readonly` array) treats the questions outside `only` like locked ones: left out of the confirmation, never encoded, sent `[]` and no memo, and calls `vote()` with `{ only }`. An invalid `only` (not an array, empty, or naming an unknown id) makes it throw before the confirmation, as a programming error, not a `root.vote` error. Without it the provider is called as before, except that a locked question's memo is no longer forwarded (the provider never sent it). The form words a `QuestionsAlreadyVotedError` as `errors.vote_already_voted_question` / `errors.vote_already_voted_questions`. `vote` now clears the previous cast's `root.vote` error itself, so it can be called outside `handleSubmit`: validate the subset with `fmethods.trigger(indexes)` and call `vote(fmethods.getValues(), { only })`.

## 4.4.2

## 4.4.1

## 4.4.0

### Minor Changes

- 8b29aef: `ProcessQuestionStatus`, the per-question entry of the check response, gains `votableNow?: boolean` and `reason?: QuestionNotVotableReason`: `votableNow: false` means a sign request made now would fail the CSP checks, and `reason` says why (`closed`, `paused`, `not_in_census`…; the union keeps newer reasons typed as strings). An absent `votableNow` is unknown, not `false`, so a backend that predates the field behaves as before.

  `vote()` no longer loses every vote when a question closes while the voter casts (vocdoni/vocdoni-app#2093). A question the fresh check reads `votableNow: false` is skipped, the rest are cast, and `droppedQuestions` lists the skipped ones with their reason. `NoOpenQuestionError` entries carry that `reason`, with a status that matches it: `closed` reads `ENDED`, `paused` reads `PAUSED`. A question with another reason, or none, keeps its wire status once the process runs, and reads `UPCOMING` before the start date. When the CSP refuses a whole sign batch with a 401, `vote()` re-checks once and signs the questions still votable, but only when the re-check leaves every question's state unchanged; otherwise the 401 is rethrown. A refused batch spends no signature.

  `<ElectionQuestions />` shows a notice for each dropped answer, hidden while a vote error is shown. A `closed` or `canceled` reason reads "Your answer to question 2 was not counted: it can no longer be voted." (`errors.vote_dropped_question`); any other reason, or none, reads "Your answer to question 2 was not counted: it cannot be voted right now." (`errors.vote_dropped_question_not_votable`). A `NoOpenQuestionError` that lists a question of a running process the check reads as not votable (a reason other than closed, canceled or not-open-yet, or none) reads "This question cannot be voted right now." (`errors.vote_not_votable_question`, plural `errors.vote_not_votable_questions`).

  Unchanged: `canVote: false` is still `ineligible` while the process runs, stored txs are re-sent whatever `votableNow` says, connect-time state does not read `votableNow`, and an older backend behaves as before.

## 4.3.0

### Minor Changes

- 44aafa3: `vote()` now skips the questions the voter is not eligible for (`canVote: false` in the CSP check, when the census is split into per-question eligibility subsets). They are never encoded, signed or relayed, so the CSP no longer refuses the whole sign batch over one ballot, and apps can pass `[]` for them instead of a placeholder answer. `voteStatus` gets `'ineligible'` for them, set on connect and not once the process has ended (nor in the last five minutes before its end date, when a voter with no votable question is not marked at all, since device clocks drift). `QuestionVoteStatus` gains that member, so an exhaustive `switch` over it needs a new case. A question the voter already voted or signed keeps its status. A secret question without published `encryptionKeys` blocks `vote()` only when this call would sign it, so an ineligible one no longer does.

  `hasVoted` is now true once every question is on chain or ineligible and at least one is on chain, so a voter with one ineligible question sees the voted view and an app keyed on `hasVoted` shows its success screen. Before, it needed every question on chain. After the process ends the check no longer tells an ineligible question from an unvoted one, so a session opened after the end reads `hasVoted` false for such a voter. A voter with nothing on chain and every question ineligible reads `hasVoted` false, and `vote()` throws the new `NoEligibleQuestionError` (`questions`) before signing anything. Once `hasVoted` is true, `vote()` throws the existing already-voted error.

  `vote()` re-checks eligibility on each call, and throws the new `EligibilityChangedError` (`questions`) before signing anything in both directions: a question that read `ineligible` and is eligible now, passed an empty ballot, and a question shown eligible that is ineligible now, passed a ballot. The form gets the fresh state first, so the question reads `ineligible` on the retry.

  `<ElectionQuestions />` shows the `vote.disabled.question_ineligible` notice on such a question, renders no fields for it, requires no answer and leaves it out of the confirmation. `<VoteButton />` gives the new `vote.disabled.ineligible` reason ("You are not eligible to vote on any question.") when the voter is in the census but eligible for no question. `describeVoteError` maps `NoEligibleQuestionError` to the new `errors.vote_ineligible_question` and `errors.vote_ineligible_questions` keys, and `EligibilityChangedError` to `errors.vote_eligibility_changed`.

### Patch Changes

- 648fa99: Refresh the package READMEs: add npm version badges and fix links that no longer worked.

  The license changes from GPL-3.0-or-later to LGPL-3.0-or-later.

## 4.2.0

### Minor Changes

- 92169ff: `vote()` now signs and relays only the questions that are open (`ONGOING`), leaving paused, upcoming or ended ones for a later call, so a voter can vote the open question of a question-by-question process (#111). `isAbleToVote` is false when no unvoted question is open, and `vote()` throws the new `NoOpenQuestionError` in that case. `voteStatus` gets no entry for a question `vote()` skips.

  `<ElectionQuestions />` locks a question that is not open while the process is, or is between two questions (`PROCESS_UNKNOWN`, e.g. one `ENDED` and the next `PAUSED`) (`vote.disabled.question_not_open`, also when its stored tx is pending: it is re-sent only once the question reopens) and a question already voted (`vote.disabled.question_voted`): they need no answer, get a placeholder ballot and are left out of the confirmation (new `skip` prop of `QuestionsConfirmation`). `lockedQuestionNotice` takes an optional `{ questionStatus, processStatus, voted }` (`voted`: the voter state's `hasVoted`, so a question voted in an earlier session stays locked). `<VoteButton />` explains a disabled button while no open question is left and the next one the voter can vote (`canVote`) is paused or upcoming, also between two questions (`vote.disabled.waiting_question` once the voter has voted a question, `vote.disabled.waiting_question_none` otherwise), and reads `vote.disabled.voted` when the voter voted the open questions and only ended ones are left. A `NoOpenQuestionError` reads by its `questions` (each with its own status): `errors.vote_no_open_question` for one question not open yet, `errors.vote_no_open_questions` for several, and `errors.vote_closed_question` / `errors.vote_closed_questions` when they have all ended or been canceled, since those never open again. A locked question with no inferable ballot type no longer blocks the vote on the open ones.

  `QuestionsConfirmationAnswerItem` gains `index` (its position in `election.questions`) and `questionId`, because `answersView` leaves out the skipped questions. `lockedQuestionNotice` treats a raw `READY` question status as `ONGOING`, and an absent one does not lock by status.

## 4.1.0

### Minor Changes

- 8e1b88f: Adds `challengePending` to the voter session (`useElectionAuth()` and `useElection()`): `true` after a 2FA `auth0()` until `auth1()` confirms the code, and back to `false` once connected or after `clear()`. Apps can use it to show the code step only while a code is due. A confirmed challenge is spent, so a second `auth1()` without a new `auth0()` throws. An `auth0()` or `auth1()` that settles after the process changed is ignored, and does not connect or identify the voter for the new process.
- ec078a9: `ElectionProvider` takes an optional `explorerUrl` (block-explorer base URL) and `useElection()` exposes `explorerUrl`, defaulting to the explorer of the process's own `chainId` (`null` for an unknown chain). `Voted` now links each vote id to `{explorerUrl}/verify/{voteId}` instead of a relative link that led nowhere, renders it as plain text when no explorer is known, and passes the link to slot overrides as `VotedVote.url`.

### Patch Changes

- 6705c31: Certificate voter authentication: `CensusSpec` and `OrganizationCensus` gain `certAuth`, `AuthRequest` gains `certCode` and `codeVerifier`, and `AuthResponse` gains `voterRef`. `auth0` binds the tab's pending votes to the step-0 `voterRef` when the backend returns one, so a certificate voter (whose step-0 payload changes on every login) gets their pending vote re-sent after a reload.
- 2be5f7e: `jobs.waitFor` waits up to 5 minutes by default (was 60 s), backs off from `intervalMs` to the new `maxIntervalMs` option (default 5 s) with jitter, and retries transient poll failures (network errors, 429, 502, 503, 504) for up to the new `maxFailingMs` (default 1 min) in a row, honouring `Retry-After`. A relayed vote that waits more than a minute for its block is no longer reported as failed while it is still being included. `VocdoniApiError` gains `retryAfterMs`.

## 4.0.2

## 4.0.1

## 4.0.0

### Major Changes

- cd15073: `ElectionProvider` reports a vote only on on-chain evidence, and recovers a signed vote that did not land.

  **Breaking**

  - `hasVoted`, `voterQuestions[].hasVoted` and `voteStatus` `confirmed` now mean "on chain": the relay job completed, `check()` reports `hasVoted`, or (anonymous census) `POST /votes/verify` confirms the vote's nullifier. A job-failed envelope is no longer marked confirmed because the CSP signed it, `PartialVoteError` never sets `hasVoted`, and `hasVoted` turns true only when every question is on chain.
  - `vote()` throws `Could not verify your voting status; try again` when its pre-flight `check()` (or the verification it needs) fails, instead of falling back to the last known state.
  - `QuestionVoteStatus` gains `'unconfirmed'` (signed, not on chain, nothing stored in this tab) and `'signed'` (anonymous census, not confirmable from this tab); both are also set on connect. `vote()` throws the new `UnconfirmedVoteError` when only such questions are left.
  - `isAbleToVote` also requires some eligible question that is not signed yet or is pending a re-send.
  - A vote id recovered without a job result is the vote's nullifier (bare hex), derived locally, instead of the sign-info lookup.
  - A successful `auth0()` now drops the previous voter's token: a connected session reads disconnected (vote state reset) until the new identity's `auth1()` completes, instead of staying connected as the previous voter in between.
  - The unknown-outcome reconciliation polls on-chain evidence and its default window grows from 8 to 48 polls (× 2.5 s), to cover the backend's retry and mined waits.

  **New**

  - Every signed tx is stored in the tab's `sessionStorage` (`vocdoni.pendingVote.<upstreamId>.<nullifier>`, bound to the voter's auth0 identity) before it is relayed. A question whose relay failed is exposed in `pendingVotes` and re-sent — the same tx, no new CSP signature — by the next `vote()` (its ballot is ignored) and once on connect while the process is `ONGOING`. `clearVoter()` keeps the entries; an ended process drops them.
  - `voterQuestions[]` carry `hasSigned` from backends that report it. Against an older backend (no `hasSigned`) the provider behaves as before.

## 3.0.4

## 3.0.3

## 3.0.2

### Patch Changes

- 6f3fa07: Disable voting before a process's scheduled start, and explain why the vote button is disabled.

  The chain rejects votes cast before a process's `startDate`, but the backend reports the questions of such a process as live (`READY`), so the public voting page let voters complete the whole flow and silently discarded the vote (#53). This restores the pre-refactor behaviour the old SDK provided:

  - `@vocdoni/api-client`: `computeProcessStatus(questions, { startDate, now })` reads a live question as `UPCOMING` while `startDate` is ahead; `isLive` / `isUpcoming` pass the process's own `startDate` and accept an optional `now`; new `isBeforeStart(startDate, now)` helper.
  - `@vocdoni/react-providers`: `useElection().status` honours the process's `startDate` and flips from `UPCOMING` to `ONGOING` on its own when the start passes, without a refetch. Everything that gates on `status === 'ONGOING'` (the vote button, the question fields) stays disabled until then.
  - `@vocdoni/react-components`: `<ElectionQuestions />` now renders a failed cast instead of dropping it. The form submits through react-hook-form, whose `handleSubmit` rejects when the handler throws; with nothing awaiting that promise the chain's rejection was lost and the page stayed silent. The failure is recorded as the form-level error `root.vote` and rendered through the `QuestionsError` slot with `variant='form'`, keeping the reason the chain reported (relayed verbatim by the backend as each envelope's `error`). New `errors.vote_failed`, `errors.vote_partial` and `errors.vote_failed_unknown` i18n keys. `useQuestionsForm().vote()` resolves `false` on a failed cast rather than rejecting; `useElection().vote()` still throws.
  - `@vocdoni/react-components`: `getElectionDate` now reports an unparseable date as absent (`undefined`) instead of returning a truthy `Invalid Date`, which threw inside date-fns `format` and could take a render down. The default `VoteButton` slot also no longer erases a `title` the caller passed when the SDK has no reason of its own to supply.
  - `@vocdoni/react-components`: `<VoteButton />` passes its slot a new `tooltip` prop naming why it is disabled ("Voting opens on …", "Voting not open yet", "Voting is paused", "Voting has ended", "Voting was canceled", "You have already voted", "Identify first to vote", "You are not eligible to vote in this process"); the default slot renders it as the button's `title`. New `vote.disabled.*` i18n keys.

## 3.0.1

### Patch Changes

- 49e57c8: Merge the voter CSP client into `ElectionsClient`; `client.processes` stays as a deprecated alias.

  `client.elections` (`ElectionsClient`) and `client.processes` (`ProcessesCspClient`) were never two resources. Both wrapped the same `/processes/{id}` endpoints through the same `up-fetch` instance — so they had identical auth behaviour — and two methods, `getQuestion` and `signInfo`, were duplicated verbatim between them. The "admin surface vs voter surface" split the docblocks claimed never held either: `vote`, `voteBatch`, `get`, `list`, `getResults` and `getQuestion` are all public voter calls that lived on `elections`, and a voter app built with no API key at all already had to call both properties. The split is a fossil — `ElectionsClient` was written against the old singular `/process/*` routes and kept its name when the resource moved to `/processes`, then `ProcessesCspClient` arrived later named after the route family. `react-providers` resolved its half of the same duplication when `ProcessProvider` was merged into `ElectionProvider`; this finishes the job one layer down.

  `ElectionsClient` now carries all 30 methods: the public process/question/results reads, the authenticated authoring writes, the voter CSP flow (`authStep0`, `authStep1`, `resend`, `check`, `sign`, `signBatch`, `blindPoint`, `blindSign`, `weight`), and the vote relay.

  **Nothing breaks at runtime.** `client.processes` is the very same instance as `client.elections`, and the exported `ProcessesCspClient` is an alias of `ElectionsClient` (`ProcessesCspClient === ElectionsClient`, so `instanceof` works either way). Both are deprecated and **will be removed in the next major version** — migrate by replacing `client.processes.` with `client.elections.`, which is a pure rename with no signature changes.

  In `@vocdoni/api-voting`, `BlindCspApiClient` accepts a client keyed by either `elections` or the deprecated `processes`, so clients written against api-client 2.x keep working — including a whole api-client 2.x `VocdoniApiClient`, where both keys exist but only `processes` carries the blind methods, so the endpoints are resolved by capability rather than by key name. The endpoint shape is now exported separately as `BlindCspEndpoints`. Note `BlindCspApiClient` is now a union type alias rather than an interface, so it can no longer be `extends`-ed or `implements`-ed — annotate the object instead. That fallback is removed in the next major too.

## 3.0.0

### Minor Changes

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

- 7492468: Sign every question of a process in one call via `POST /processes/{id}/sign-batch` (vocdoni/saas-backend#634).

  - `@vocdoni/api-types`: the `SignBatchRequest` / `SignBatchResponse` / `SignBatchResult` / `SignBatchBallot` shapes and the stable `SignFailureCode` union the backend reports per-ballot failures with.
  - `@vocdoni/api-client`: `processes.signBatch()` wraps the endpoint — one auth token, N ballots, one response, always in request order.
  - `@vocdoni/react-providers`: `useElectionAuth().signBatch()` signs every ballot in one round trip (matching results by `upstreamId`, so a dropped entry can never shift a signature onto the wrong question), and `vote()` now uses it instead of looping `processes.sign` per question — even for a single question. Per-question sign refusals are reported inline: the questions that DID sign are still built and relayed (a CSP signature is one-shot — discarding it would strand those questions forever), surfacing as `PartialVoteError`; when nothing signs at all the call throws a plain, fully-retryable error and relays nothing.

### Patch Changes

- Updated dependencies [e6ff0b2]
- Updated dependencies [833a472]
- Updated dependencies [7492468]
  - @vocdoni/api-types@2.0.0
  - @vocdoni/api-client@2.0.0

## 2.2.0

### Minor Changes

- 5c805d3: `vote()` no longer reports failure for votes that actually landed on chain. The relay pipeline previously trusted every negative signal as definitive: a lost `POST /votes` response (network error, proxy 502/504) marked the whole batch failed even when the backend had accepted and enqueued it, a job-reported per-envelope failure ("nullifier already exists") surfaced as a `PartialVoteError` even when the vote was recorded, and a relay job outliving the wait window silently closed the flow with statuses stuck at `confirming`. All three paths now reconcile against the authoritative voter state (`check()` + `sign-info`) before declaring anything failed, recovering the vote ids of whatever landed. Overlapping `vote()` calls are refused while a relay is in flight — a resubmit during the confirmation window would race the pending batch with a fresh ephemeral signer. New `voteOptions` prop on `ElectionProvider` tunes the reconciliation window and the job wait timeout.

## 2.1.1

### Patch Changes

- 242f6f0: Promote `@vocdoni/ballot` and `@vocdoni/api-voting` to 1.0.0.

  No API changes in either package — this is a versioning fix.

  While they sat on `0.x`, every additive change forced a **major** on the React
  packages. `^0.1.2` means `>=0.1.2 <0.2.0`, so a minor (`0.1.2` → `0.2.0`) is
  _out of range_ for a caret dependent and gets majored. That defeats the
  `onlyUpdatePeerDependentsWhenOutOfRange` fix, which only helps when the bump is
  genuinely in range — and for a `0.x` package a minor never is. The practical
  effect was that adding an export to `@vocdoni/ballot` had to ship as a `patch`
  just to avoid gratuitously majoring `@vocdoni/react-components`.

  At `1.x`, `^1.0.0` covers every later minor, so additive changes cascade as
  patches and can be declared honestly.

  The React packages take only a **patch**: their peer ranges on these two
  packages widen from `workspace:^` to `workspace:>=0.1.2 <2`, which spans both
  the old and new majors. That is accurate rather than a workaround — 1.0.0
  changes no API, so `react-components` really does work with both. Consumers on
  `@vocdoni/react-components@^2` keep working with no range change.

## 2.1.0

### Minor Changes

- 26228bf: Surface every question's vote id, not just the first one.

  **`@vocdoni/react-providers`:** `useElection()` gains `voteIds: Record<questionId, string>` — every nullifier the voter holds for the process. It is populated from the outcomes of `vote()`, from the questions that _did_ land when `vote()` throws `PartialVoteError` (a partial cast no longer loses the ids it produced), and, on connect, recovered from `POST /processes/{id}/sign-info` when the membership check reports something voted — so a voter returning after a page reload still sees all of their ids instead of none. A sign-info failure is swallowed and leaves membership resolved. `voteId` keeps working unchanged and is now marked `@deprecated`: votes are relayed per question, so it only ever exposes one of them.

  **`@vocdoni/react-components`:** `<Voted />` now renders one entry per voted question, pairing each question's title with its vote id (still link-ified), in process order. The `Voted` slot gains an additive `votes: VotedVote[]` prop (`{ questionId, questionTitle, voteId, description }`); the existing `description` prop now carries every line joined, so slot overrides written against the old single-string API keep showing all of the ids. A single voted question still renders the exact `vote.voted_description` sentence it did before; multiple questions use the new `vote.voted_question_description` key.

### Patch Changes

- 3e867d2: Publish internal peer dependencies as caret ranges instead of exact pins.

  `workspace:*` peers resolve to the exact version at publish time, so every
  release of a peer forced a lockstep major on its dependents and pinned
  consumers to one precise version. Peers now use `workspace:^`, which publishes
  as `^x.y.z`, and changesets is configured with
  `onlyUpdatePeerDependentsWhenOutOfRange` so an in-range peer bump cascades as
  a patch (via `updateInternalDependents: 'always'`) rather than a major.

## 2.0.1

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
  - @vocdoni/api-client@1.1.1
  - @vocdoni/api-types@1.1.1
  - @vocdoni/api-voting@0.1.2

## 2.0.0

### Major Changes

- dac953d: Merge `ProcessProvider` into `ElectionProvider`. The CSP voter session (auth0/auth1/resend/check/sign) and the election data + vote flow always target the same voting process, so the two-provider split bought no real composability — one provider now does everything, matching the pre-migration SDK's mental model.

  - `useElection()` additionally exposes the session: `authToken`, `auth0`, `auth1`, `resend`, `check`, `sign`, plus `chainId`. `clearVoter()` clears the session and the vote state.
  - New `useElectionAuth()` hook reads the session from its own context, so auth-only widgets (identify forms, OTP inputs, logout buttons) don't re-render on election data/results updates. Its `clear()` also resets the vote state (`hasVoted`, `voteId`, `isInCensus`).
  - BREAKING: `ProcessProvider`, `useProcess`, `useProcessOptional`, `ProcessContextValue`, `ProcessProviderProps` and `ProcessSignResult` are removed. Replace `<ProcessProvider id><ElectionProvider id>` nesting with a single `<ElectionProvider id>`; replace `useProcess()` with `useElectionAuth()` (session) or `useElection()` (everything). `ProcessSignResult` is now `ElectionSignResult`.
  - BREAKING: `processQueryKeys` is renamed to `electionQueryKeys` (`.process(id)` → `.election(id)`; key shapes are unchanged, so seeded caches keep working).

- 80bef5b: Migrate the React voter flow to the process-scoped CSP routes (the backend dropped the bundle routes):

  - `BundleProvider`/`useBundle` removed; the voter session is anchored to the voting process Mongo id and exposes `auth0`/`auth1`/`resend`/`check`/`sign` — one verified token covers every question of the process.
  - `ElectionProvider`: new `voterQuestions` (per-question `canVote`/`hasVoted` from the CSP check); `hasVoted` derives as "every question voted"; read-only use (results, status) needs no auth session at all.
  - `vote()` signs via `processes.sign` and seals `secretUntilTheEnd` ballots with `question.encryptionKeys` — encrypted voting now works in React. A secret question with unpublished keys throws before the CSP sign is consumed (never casts cleartext).

- bf2f39e: Complete rewrite for the Vocdoni SaaS API. Both packages are rebuilt on `@vocdoni/api-client`/`@vocdoni/api-voting` (the SaaS multi-question `/processes` model) instead of `@vocdoni/sdk` and direct chain access: one `ElectionProvider` per voting process drives election data, the CSP voter auth session (`useElectionAuth`) and the phased multi-question vote flow (`vote()`, `PartialVoteError`, per-question `voteStatus`), with `ClientProvider`/`AuthProvider`/`OrganizationProvider`/`ActionsProvider` around it and react-query as the fetching layer. Peer dependencies change accordingly: `@vocdoni/sdk`, `@ethersproject/*` and `react-router` are gone; `@tanstack/react-query` and the `@vocdoni/api-*` workspace packages are required. APIs kept from the old packages keep their names and props (`id`/`election` prefetching, `queryOptions`, `useElection`, the `<Election* />` components); anything tied to the legacy single-election/bundle model is removed.
- 80bef5b: React layer of the `Election` → `VotingProcessResponse` per-question migration.

  **Breaking (`@vocdoni/react-providers`):** `useElection()` returns
  `election: VotingProcessResponse | null`, `status: QuestionStatus | null`
  (computed via `computeProcessStatus`), and
  `results: VotingProcessResultsResponse | null`. `vote()` signature changed from
  `vote(choices: number[])` to `vote(encodedBallots: number[][])` — one encoded
  ballot array per question.

  **`@vocdoni/react-components`:** components updated for the new process model.
  `QuestionStatus` values now use `ONGOING` (replaces `READY`).

### Minor Changes

- 80bef5b: Expose session expiry and external token injection from `AuthProvider` / `useAuth`.

  `useAuth()` now returns `expiry` (the current token's expiry timestamp, read from
  `AuthToken.expirity`) and `setSession(session)`, which stores a token obtained
  out-of-band (e.g. OAuth or an app's own login mutation) without calling the API.
  `login()` and `refresh()` now capture and persist the expiry and return the full
  `AuthToken` (awaiting them for side effects only remains backwards compatible).
  Expiry is persisted to `localStorage` under `${storageKey}.expiry` alongside the
  token, and `logout()` clears both. No auto-refresh timers are added — the
  consuming app owns its renew policy.

- 180a9b3: `ElectionProvider.vote()` now relays every question's envelope in ONE batch call (`POST /votes`) instead of one relay per question. The backend accepts or rejects the batch as a unit, so a rejection (bad payload, full queue…) relays nothing and surfaces as a plain, fully-retryable error — never a partial vote; `PartialVoteError` keeps its exact shape but is now only thrown for chain-level failures reported by the batch job's per-envelope outcomes. New `voteStatus` on `useElection()`: per-question progress of the current/last `vote()` call (`signing` → `submitting` → `confirming` → `confirmed` | `failed`, with already-voted questions as `confirmed`), updated live while the batch job settles — drive per-question spinners with it. `vote()` also refuses more than 100 questions per call (the relay cap) before consuming any CSP signature. Requires a backend with saas-backend#610.
- 3dc0a36: Restore `ElectionProvider`'s `election` prop for prefetched data. The provider again accepts a `VotingProcessResponse` (e.g. from SSR or a list view) and renders it immediately with no loading state, seeding it into the react-query cache as `initialData` — so it still refetches by id once the data goes stale. `id` is now optional and derived from `election.id` when omitted; the props type requires at least one of the two. A prefetched election whose id mismatches an explicit `id` prop is ignored rather than seeded under the wrong cache entry.
- 80bef5b: Pagination and cache-control surface (previously uncovered by any changeset):

  **Breaking (`@vocdoni/react-components`):** pagination is always 1-based — the
  `initialPage` abstraction was dropped from `PaginationProvider` /
  `RoutedPaginationProvider` and the `Pagination` components. The
  `RoutedPagination` component is exported from the package root again.

  **`@vocdoni/react-providers` / `@vocdoni/react-components`:** both packages
  export `electionQueryKeys` (the TanStack Query keys `ElectionProvider` uses for
  its election and results fetches) so host apps can invalidate or prefetch that
  cached state.

- f7b332f: Restore per-provider react-query configuration and the organization prefetch prop, matching the old ui-components API. `ElectionProvider` accepts `queryOptions` (the election read) and `resultsQueryOptions` (the results read — e.g. `refetchInterval` for live tallies); `OrganizationProvider` accepts `queryOptions` and an `organization` prop for prefetched data (seeded as `initialData`, with `id` derived from `organization.address` when omitted). As in the old API, `queryKey`/`queryFn`/`enabled`/`initialData` stay provider-owned. `OrganizationProvider`'s fetch prop is `id` (the org address), and `organizationQueryKeys` is exported for cache pre-seeding/invalidation, mirroring `electionQueryKeys`.
- fa7c1be: Expose the vote-in-flight state. `useElection()` gains `voting: boolean`, true exactly while a `vote()` call runs — from entry until it settles, on both success and error — for "processing your vote" overlays. `<VoteButton />` now disables itself and reports `loading` while a vote is in flight, closing the double-submit window (previously it stayed clickable with `loading` hardcoded to `false`).
- 80bef5b: Per-question vote memos in React (`VoteEnvelope.memo`, proto 1.15.13):

  - `ElectionProvider.vote(encodedBallots, memos?)` — optional per-question
    memo strings, validated pre-flight (memo count and the chain's 256
    UTF-8-byte cap are checked before any one-shot CSP signature is consumed).
  - `react-components`: reserved `memo.{index}` form fields (`memo.0`, …) in
    the questions form are collected as per-question memos; empty strings are
    dropped. No memo input is rendered by default — register one in the form
    slot to collect it.
  - Memos ride the vote envelope in cleartext, even on `secretUntilTheEnd`
    elections — only the vote package is encrypted.

- 80bef5b: `ElectionProvider.vote()` can no longer half-vote a multi-question process silently (#5). Casting is now phased: every question is pre-flight-validated (upstreamId, published encryption keys) and every transaction CSP-signed and built **before** anything is relayed — a failure in those phases aborts with zero votes on chain. A fresh `processes.check()` on entry skips questions already voted, so calling `vote()` again after a failure resumes the remaining questions instead of failing on a double-vote. When some questions land and others fail at relay/confirmation, `vote()` refreshes the voter state to the on-chain truth and throws the new `PartialVoteError` (exported), which names `succeeded` (with per-question vote ids) and `failed` (with per-question errors) so UIs can offer a retry.

  Note: the vochain has an ordered batch-submit endpoint (`POST /chain/transactions/batch`, vocdoni-node#1420), but saas-backend does not expose it to voters yet — `POST /vote` takes one signed envelope. Until it does, the relay phase is one call per question; once a SaaS batch relay exists, the already-built transactions can go out in a single call and shrink the partial window to nothing.

### Patch Changes

- 80bef5b: ElectionProvider: treat a 404 from `GET /processes/{id}/results` as "no results yet". The results query now resolves to `null` on 404 instead of erroring, so react-query no longer retries an endpoint that legitimately 404s before results exist.
- 80bef5b: `ElectionProvider.vote()` fails fast — before consuming any one-shot CSP
  signature — when the encoded-ballot count doesn't match the question count or
  the process has no questions. Previously a missing ballot was silently cast as
  an empty one (`?? []`), and a zero-question process "succeeded" with
  `hasVoted = true` and an empty voteId.
- Updated dependencies [180a9b3]
- Updated dependencies [41497df]
- Updated dependencies [8212fcd]
  - @vocdoni/api-types@1.1.0
  - @vocdoni/api-client@1.1.0
  - @vocdoni/api-voting@0.1.1
