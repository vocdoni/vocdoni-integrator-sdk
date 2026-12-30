# Reference: @vocdoni/react-providers + @vocdoni/react-components

Two packages that work together. `react-providers` is the headless logic layer (context + hooks); `react-components` is the unstyled UI layer built on top of it.

The voter flow is process-scoped and lives in ONE provider: `ElectionProvider`
fetches the voting process, drives the per-question vote AND holds the voter's
CSP auth session (`client.elections`). `useElection()` exposes everything;
`useElectionAuth()` exposes just the session (for auth-only widgets that
shouldn't re-render on data/results updates). Query keys are exported as
`electionQueryKeys` for cache pre-seeding/invalidation.

```bash
pnpm add @vocdoni/react-providers @vocdoni/react-components
# peer deps:
pnpm add react @tanstack/react-query
```

---

## Provider tree

Providers must be nested in this order. Inner providers consume context from outer ones.

```tsx
<ClientProvider apiUrl="..." authToken={...}>
  <AuthProvider storageKey="vocdoni-auth">   {/* optional — for admin flows */}
    <OrganizationProvider id={orgAddress}>   {/* optional — for org management */}
      <ElectionProvider id={processMongoId}> {/* data + auth session + voting */}
        <ActionsProvider>                    {/* optional — pause/end/cancel */}
          <YourVotingUI />
        </ActionsProvider>
      </ElectionProvider>
    </OrganizationProvider>
  </AuthProvider>
</ClientProvider>
```

For read-only views (results, status) just render `ElectionProvider` and never call the auth methods — nothing else is required.

---

## ClientProvider / useClient

Creates and owns the `VocdoniApiClient` instance. All other providers consume it.

```tsx
import { ClientProvider, useClient } from '@vocdoni/react-providers'

// Setup
<ClientProvider
  apiUrl="https://api.vocdoni.io"
  authToken={() => myStore.getJwt()}  // optional; re-evaluated per request
>
  ...
</ClientProvider>

// Inside any child
const { client, apiUrl } = useClient()
// client — VocdoniApiClient (fully typed, all sub-clients available)
```

`ClientProvider` takes no `lang` prop yet, so the client's language — the one
that decides which language the 2FA OTP email/SMS arrives in — has to be set on
the instance itself. Once i18n is initialized, synchronize it below
`ClientProvider` and above request-starting descendants. Use a layout effect so
it runs before descendant passive (`useEffect`) effects, including automatic
OTP requests on mount, and updates again whenever the locale changes:

```tsx
import { useLayoutEffect } from 'react'

const { client } = useClient()
const { i18n } = useTranslation()
useLayoutEffect(() => client.setLang(i18n.language), [client, i18n.language])
```

A parent `useEffect` is too late for a child's mount effect. This layout-effect
pattern covers descendant passive effects and subsequent user interactions,
not requests started during render, descendant layout effects, or SSR. If
requests can start earlier, gate those descendants until language setup has
completed; configure server-side clients with `lang` at construction.

---

## AuthProvider / useAuth

Normal-SaaS-user session management — a signed-up user logging in with
email/password to drive the SDK under their own organization. Not the integrator
API-key flow, and not the voter CSP flow (that's `ElectionProvider`'s session,
read via `useElectionAuth`). Persists the JWT to `localStorage` when
`storageKey` is provided.

```tsx
import { AuthProvider, useAuth } from '@vocdoni/react-providers'

<AuthProvider storageKey="vocdoni-auth">...</AuthProvider>

const { token, isAuthenticated, login, logout, refresh } = useAuth()

await login('user@example.com', 'secret')  // email + password → JWT
logout()
await refresh()                            // re-issues the JWT using the current token
```

For authenticated calls to actually carry the JWT, wire the same token into
`ClientProvider` (e.g. `authToken={() => readTokenFromStorage()}`) so the client
sends it as Bearer.

---

## ElectionProvider / useElection

Fetches the voting process and exposes its data, results, the full vote flow AND the voter's CSP auth session. The process read is PUBLIC for published processes (drafts 404), so no API key is involved anywhere in the voter path.

```tsx
import { ElectionProvider, useElection } from '@vocdoni/react-providers'

<ElectionProvider id="<processMongoId>">...</ElectionProvider>

// Or with prefetched data (e.g. from SSR or a list view). Rendered instantly —
// no loading state — and seeded into the react-query cache as initialData, so
// the provider still refetches when the data goes stale. `id` is optional here
// (derived from election.id); at least one of the two props is required.
<ElectionProvider election={prefetchedProcess}>...</ElectionProvider>

// Tune the underlying react-query reads: `queryOptions` (election read) and
// `resultsQueryOptions` (results read). queryKey/queryFn/enabled/initialData
// are provider-owned.
<ElectionProvider
  id="<processMongoId>"
  queryOptions={{ refetchInterval: 30_000 }}        // poll for status changes
  resultsQueryOptions={{ refetchInterval: 10_000 }} // live tallies
>...</ElectionProvider>

// Block-explorer base URL for the vote-id links (trailing slashes are stripped; empty falls
// back). Defaults to the explorer of the process's own chainId, so pass it only to override that.
<ElectionProvider id="<processMongoId>" explorerUrl="https://explorer.example">...</ElectionProvider>

const {
  // data
  election,      // VotingProcessResponse | null — full process with questions[]
  status,        // QuestionStatus | null — derived from all question statuses; ENDED once endedByServer
  chainId,       // string | null — Vochain chain id votes are signed against
  explorerUrl,   // string | null — explorer base: the explorerUrl prop, else the explorer of
                 //   chainId; null when neither resolves (an unknown chain)
  results,       // VotingProcessResultsResponse | null — per-question results
  loading,       // boolean
  error,         // Error | null
  // voter auth session (also available standalone via useElectionAuth())
  authToken,     // string | null — verified CSP token; null until authenticated
  connected,     // boolean — true once the voter holds a verified authToken
  challengePending, // boolean — true after a 2FA auth0() until auth1() confirms it (or clear() drops it)
  weight,        // number | null — census weight (decoded from hex)
  auth0,         // (participant: AuthRequest) => Promise<void>
  auth1,         // (solution: string | string[]) => Promise<void> — confirm 2FA OTP
  resend,        // ({ email?, phone? }) => Promise<void>
  check,         // () => Promise<ProcessCheckResponse> — per-question canVote/hasVoted
  sign,          // (electionId, address) => Promise<ElectionSignResult> — electionId = question.upstreamId
                 //   throws on an anonymous census: that proof would be rooted at the
                 //   wrong key, and asking would spend the one-shot authorization
  signBatch,     // (ballots: ElectionSignBatchBallot[]) => Promise<ElectionSignBatchResult[]>
                 //   ballot = {electionId, address}. All questions in ONE call — what vote()
                 //   uses; picks the plain (POST /sign-batch) or blind CSP flow itself from
                 //   census.anonymous. Results are in request order, one per ballot, with
                 //   per-question failures reported inline ({code, error}) rather than thrown.
  // voting
  isInCensus,    // boolean — true if voter belongs to this process's census
  voterQuestions,// ProcessQuestionStatus[] — per-question canVote/hasVoted/hasSigned/votableNow/reason (empty until connected);
                 //   hasVoted = on chain (an anonymous question verified via /votes/verify reads true);
                 //   canVote false with reason not_in_census/not_eligible = not this voter's question
                 //   (its voteStatus reads 'ineligible' while isInCensus); canVote false with reason closed = the process
                 //   is over; votableNow false = not votable right now (reason says why), skipped by
                 //   vote() and not read at connect. See "Voter check reasons"
  hasVoted,      // boolean — true once every question is on chain or ineligible, and at least one is on chain,
                 //   also for a session opened after the end. A backend that sends no reason cannot tell an
                 //   ineligible question from an unvoted one after the end, so such a session reads false there
  endedByServer, // boolean — the voter check said the process is past its end by the server's clock.
                 //   Kept across logout for this process and end date; dropped when the end date changes
                 //   or a check reads a question canVote: true
  zeroWeight,    // boolean — the last check reports the voter's census weight as zero
                 //   (reason zero_weight). False once any question is voted or signed, and
                 //   once the process ended
  voterLoaded,   // boolean — a voter check has been applied for this session. False until then,
                 //   after clearVoter(), and when another voter's session replaces this one
  voterError,    // Error | null — why the last voter check outside vote() failed (a
                 //   VocdoniApiError keeps its status); one inside vote() throws instead.
                 //   Kept until any check succeeds
  refreshVoter,  // () => void — reads the voter check again and applies it; never signs or
                 //   re-sends a stored tx. No-op when disconnected
  pendingVotes,  // Record<questionId, true> — signed txs stored in this tab, not on chain yet;
                 //   re-sent on connect and by the next vote() while the question is open (process
                 //   and question ONGOING), so it waits while paused/upcoming/ended; render those
                 //   questions read-only
  droppedQuestions, // DroppedQuestion[] — {questionId, reason?}: questions the last vote() skipped because
                 //   the fresh check read votableNow: false, or the CSP refused to sign them (reason may
                 //   then be unknown_election), though the call passed a ballot for them.
                 //   Reset by the next vote() and by clearVoter(). DroppedQuestion is exported from
                 //   @vocdoni/react-providers
  isAbleToVote,  // boolean — connected && isInCensus && !hasVoted && some eligible, open (ONGOING)
                 //   question is not signed yet or pending a re-send
  vote,          // (encodedBallots: number[][], memos?, { only?: readonly string[] }?) => Promise<string> — per-question ballots
                 //   (with only, just the named question ids are signed and relayed; see "Casting a subset")
                 //   (a pending question's ballot is ignored: its stored tx is re-sent). Only open
                 //   (ONGOING) questions are signed and relayed; the ballots of paused/upcoming/ended
                 //   ones are ignored and can be voted by a later call once they open. Questions the
                 //   voter is not eligible for (canVote false) are skipped too: never encoded, signed
                 //   or relayed, so their ballot can be []. Questions the check reads votableNow false
                 //   are skipped the same way (listed in droppedQuestions). A sign batch the CSP refuses
                 //   (401) with data.ballots drops exactly the refused questions (listed in droppedQuestions
                 //   with the CSP's reason) and signs the rest once; a whole-request data.reason, a second
                 //   refusal or a ballot outside the batch is thrown. A 401 with no data (older backend)
                 //   gets one re-check and a re-sign of what is still votable, only if the re-check
                 //   leaves every question's state unchanged (else the 401 is thrown). Throws NoOpenQuestionError
                 //   (`questions: {questionId, status, reason?}[]`) when unvoted questions remain but none is
                 //   open (e.g. between questions of a question-by-question vote), and
                 //   NoEligibleQuestionError (`questions: {questionId}[]`) before signing anything when
                 //   none is on chain and every question left is ineligible (with one on chain the voter
                 //   is done: the already-voted error); EligibilityChangedError (`questions: {questionId}[]`)
                 //   before signing anything when eligibility changed since the form showed the question:
                 //   an ineligible one now canVote: true and passed [], or an eligible one now ineligible and passed a ballot
  voting,        // boolean — true while vote() or the re-send on connect is in flight
  voteStatus,    // Record<questionId, 'signing'|'submitting'|'confirming'|'confirmed'|'failed'
                 //   |'unconfirmed'|'signed'|'ineligible'> — per-question progress of the current/last
                 //   vote() (already-voted → 'confirmed'); 'unconfirmed'/'signed'/'ineligible' also set
                 //   on connect ('ineligible' = the check's reason is not_in_census or not_eligible,
                 //   before and after the end, for a voter in the census; see "Voter check reasons")
  voteIds,       // Record<questionId, string> — EVERY vote id (nullifier) the voter holds
  voteId,        // string | null — DEPRECATED: only ever one of them; read voteIds
  clearVoter,    // () => void — clears the auth session and vote state
} = useElection()
```

**One vote id per question.** Votes are relayed per question, so a voter who
answered 5 questions holds 5 nullifiers. `voteIds` carries all of them keyed by
question id; the legacy `voteId` exposes just the first and is deprecated.
`voteIds` is filled from three places:

- the outcomes of a successful `vote()`;
- the questions that **did** land when `vote()` throws `PartialVoteError` — a
  partial cast never loses the ids it produced;
- on connect, `POST /processes/{id}/sign-info` (only when the check reports
  something voted), so a voter returning after a reload still sees every id.
  A failure there is swallowed: membership stays resolved, `voteIds` stays empty.

**Exception — anonymous census.** A process whose `census.anonymous` is `true`
returns no nullifiers from `sign-info`, because the CSP blind-signs and never
learns the address, and `check()` never reports `hasVoted` there. The provider
keeps each confirmed nullifier in the tab's `sessionStorage` and re-verifies it
on connect (`client.elections.verifyVotes`), so a reload of the same tab
recovers `hasVoted` and `voteIds`. A new tab or device has nothing to verify:
the question reads `signed` (authorized, not confirmable from here).

### Verified vote status and the pending-vote store

A question counts as voted only on on-chain evidence: the relay job said
`completed`, `check()` reports `hasVoted` (plain census), or
`POST /votes/verify` confirms the stored nullifier (anonymous census).
`hasSigned` alone never confirms anything. Every signed tx is written to
`sessionStorage` under `vocdoni.pendingVote.<upstreamId>.<nullifier>` before it
is relayed, as `{ owner, nullifier, txPayload?, savedAt, confirmedAt? }`, where
`owner` is the sha256 of the voter's canonical `auth0()` payload, or the step-0
`voterRef` when the backend returns one (certificate censuses, `census.certAuth`,
where the payload is a fresh `{ certCode, codeVerifier }` on every login). So:

- a relay that fails or never answers leaves the question `failed` and in
  `pendingVotes`; the next `vote()` — or the next connect in the same tab —
  re-sends the same bytes (no new CSP signature; idempotent on chain) once the
  process and that question are both `ONGOING`, and waits while either is not.
  A question or process status change during a `vote()` also re-sends, once it settles,
  the stored tx of a question that just failed;
- a question signed but not on chain with nothing stored reads `unconfirmed`
  (plain census) or `signed` (anonymous), cannot be voted again, and makes
  `vote()` throw `UnconfirmedVoteError` (`questions: {questionId, status}[]`)
  once nothing else is left;
- entries of another voter in the same tab are never relayed, verified or
  deleted; `clearVoter()` keeps the entries; a process `ENDED`/`RESULTS`/
  `CANCELED` drops them; the store dies with the tab;
- a backend without `hasSigned` keeps the old behaviour: `hasVoted` is trusted
  as on chain and `verifyVotes` is never called.

```tsx
const { election, voteIds } = useElection()
election.questions
  .filter((q) => voteIds[q.id])
  .map((q) => `${q.title.default}: ${voteIds[q.id]}`)
```

### Voter check reasons

The provider reads the `reason` the voter check gives for each question. For a voter in the
census, on a question not already voted, pending or signed:

| Check answer | `voteStatus` | Other effect |
|---|---|---|
| `canVote: false`, `not_in_census` or `not_eligible` | `ineligible`, before and after the end, whatever the device clock says | none |
| `canVote: false`, `closed` | no entry | the server ended the process: `endedByServer`. `vote()` skips it like any `votableNow: false` question |
| `canVote: false`, no reason (older backend) or an unknown one | `ineligible` only while another question reads `canVote: true`, or while the process status is not `ENDED`, `RESULTS` or `CANCELED` and the device clock is more than five minutes before the end date | none |
| `canVote: true`, `zero_weight` | no entry | `zeroWeight` is true; `vote()` skips the question |
| `canVote: true`, any other reason | no entry | `vote()` skips it (`droppedQuestions` / `NoOpenQuestionError`) |

A voter outside the census (`isInCensus` false) gets no `ineligible` entry at all, so a question is
the voter's to answer when `voterLoaded && isInCensus && voteStatus[id] !== 'ineligible'`.

**`endedByServer`.** A check with any `canVote: false` + `closed` question means the process
is over by the server's clock, which is the end date plus a one-minute grace, so it turns true
about a minute after the end date. `status` then reads `ENDED` even if the question statuses
and the device clock still say it runs (`RESULTS` and `CANCELED` are kept). The check needs a
voter session, so the provider remembers the answer per process and end date:

- `clearVoter()` and a logout keep it, and so does a session that cannot tell (every question
  `not_eligible`, a voter outside the census, a backend without `reason`);
- a check with any `canVote: true` question releases it;
- a changed end date releases it once the process read shows the new date;
- it lives in memory: a reload starts from false until the next check.

Once `endedByServer` is true, the connect check and later `vote()` calls do not re-send stored
signed txs, and `vote()` throws `NoOpenQuestionError`: no question is open, so none is listed in
`droppedQuestions`. The one `vote()` whose own check first reads the end still re-sends them. They
are deleted only when the question statuses say the process finished, never on `endedByServer` alone.

**`zeroWeight`** is true when the last check carries `zero_weight` on any question and reads no
question `hasVoted` or `hasSigned`: a vote or a signature proves the voter had weight. `closed`
replaces `zero_weight` after the end, so it reads false then.

**The check's lifecycle.** The provider keeps the check fresh by itself, so an app needs no
focus listener or retry of its own:

| When | Re-sends stored signed txs |
|---|---|
| on connect, on a process or question status change, and when the end date moves | yes, while the process and the question are `ONGOING` |
| inside every `vote()` | yes, under the same condition (with `only`, when it sends a named question) |
| when the tab becomes visible again and on network reconnect (react-query's `focusManager` and `onlineManager`) | no |
| after a failed check: 5 s doubling to 60 s, with ±20 % jitter per tab, and no sooner than a `Retry-After` | no |
| on `refreshVoter()` | no |

The last three only read: they never sign or relay. `refreshVoter()` called while one of
them is running checks once more after it, and does nothing when disconnected. During a `vote()`
or a re-send none of the three sends a request: a fresh check follows within about six seconds of
it settling, unless `vote()`'s own check already covered it. The provider
does not retry after a 401 or a 4xx other than 408 and 429, nor while the tab is hidden or
offline; the next focus, reconnect or `refreshVoter()` still checks.

`voterLoaded` says a check has been applied; a failure does not change it, and the state
already applied stays. `voterError` holds the last failure until any check succeeds (a failed
check inside `vote()` makes `vote()` throw instead). When the connect check fails, the retry
that succeeds does not re-send a stored tx: it goes out with the next `vote()`, status change
or connect. The same holds when a read releases `endedByServer`. If `sign-info` or
`/votes/verify` fails after a check outside `vote()`, `voterError` is a plain `Could not verify
your voting status` error, the votes already shown stay, and the provider retries. `voterLoaded`,
`voterError` and `zeroWeight` reset on disconnect, on `clearVoter()`, and when another voter's
session replaces the current one.

```tsx
import { useEffect } from 'react'
import { VocdoniApiError } from '@vocdoni/api-client'
import { useElection } from '@vocdoni/react-providers'

// Inside a component below <ElectionProvider>:
const { connected, voterLoaded, voterError, clearVoter } = useElection()

// A 401 means the session is lost: back to identify.
useEffect(() => {
  if (voterError instanceof VocdoniApiError && voterError.status === 401) clearVoter()
}, [voterError, clearVoter])

const checking = connected && !voterLoaded && !voterError
```

### Votable questions

`useVotableQuestionIds(now?)` returns the ids, in process order, of the questions this voter can
vote on now, ready to pass to `vote(…, { only })`. `votableQuestionIds(voter, now?)` is the same
as a pure function that takes the `useElection()` value (`VotableQuestionsInput`, the fields it
reads). All three are exported from `@vocdoni/react-providers`, and `@vocdoni/react-components`
re-exports them. A question is votable when:

- `deriveQuestionState` (from `@vocdoni/api-client`) reads `open`;
- the voter is eligible for it;
- it is not a secret question still waiting for its encryption keys (`vote()` would reject the whole call;
  see "Waiting for the encryption keys" below);
- the voter has no vote on it on chain, signed, being relayed or in `pendingVotes` (`voteStatus` `signing` still counts
  as votable: no vote exists yet).

A question whose vote failed with no stored tx (the CSP did not sign it, say) is votable again.
One that failed after its tx was stored is in `pendingVotes`, so it is not: its ballot is fixed,
and the stored tx is re-sent on connect and by a `vote()` without `only` or one that names the
question (see "Retrying a failed vote" below). One limit: a session with no Web Crypto (an insecure context) and no
`voterRef` stores nothing, so a signed vote that failed to relay stays listed until the next check
(`refreshVoter()`); voting it again throws `UnconfirmedVoteError`.

The array is empty unless `status` is `ONGOING` (so before the start date and once
`endedByServer` is true), and also until `voterLoaded`, for a voter outside the census and with
`zeroWeight`. Before `voterLoaded` an empty array means "not known yet", not "nothing to vote".
`vote()` throws on an empty `only`, so check the length first. `now` defaults to the device
clock: pass server time when you have it. It corrects the scheduled end only: the start follows
`status`, on the device clock, as in `vote()`. Without `now` the hook also updates by itself at the
end date; with it, your renders do. The hook returns the same array while the ids do not
change.

A question the last check read as over on its own (`canVote: true`, `votableNow: false`, reason
`closed` or `canceled`) is in none of the lists here, even if the process read still has it open.
One it read as `canVote: false` stays out of all but the resendable list until a check reads it
`canVote: true`. Any other `votableNow: false` is ignored, as it may have changed: `vote()` runs its
own check and lists what it skipped in `droppedQuestions`.

```tsx
import { useElection, useVotableQuestionIds } from '@vocdoni/react-providers'

// Inside a component below <ElectionProvider>:
const { election, vote } = useElection()
const votable = useVotableQuestionIds()

// answers: encoded ballots by question id. A question may open after the voter answered:
// send only the answered ones, or the signature is spent on an empty vote.
const castVotable = async (answers: Record<string, number[]>) => {
  const only = votable.filter((id) => answers[id]?.length)
  if (!election || !only.length) return
  const ballots = election.questions.map((q) => (only.includes(q.id) ? answers[q.id] : []))
  await vote(ballots, undefined, { only })
}
```

**Retrying a stored vote.** `useResendableQuestionIds(now?)`, and the pure
`resendableQuestionIds(voter, now?)`, return the open questions with a stored vote (in
`pendingVotes`) that nothing is sending, in process order: its relay failed, or was never tried
again. The two lists never overlap. Pass these ids in `only` to send the same signed tx again: no
new signature, and their entries in `encodedBallots` are ignored, so keep their ballots read-only.
It is empty while `voting` is true (a `vote()` or the re-send on connect), and in the cases above
except `zeroWeight`. So while a cast runs, a stored vote that is not part of it is in neither list.

```tsx
const { election, vote } = useElection()
const resendable = useResendableQuestionIds()

const tryAgain = async () => {
  if (!election || !resendable.length) return
  await vote(election.questions.map(() => []), undefined, { only: resendable })
}
```

**Waiting for the encryption keys.** `useAwaitingKeysQuestionIds(now?)`, and the pure
`awaitingKeysQuestionIds(voter, now?)`, return the secret questions that would be votable if their
encryption keys were published, in process order. Use it to explain the wait. They move to the
votable list once a process read brings the keys, so keep refetching (`queryOptions`).

### Voter authentication

For a ready-made UI, `<CspAuth />` from `@vocdoni/react-components` runs this whole flow (fields, one-time code, resend, logout); see "CSP voter identify" below. The calls here are what it uses, for a custom flow.

**Auth-only census** (no 2FA): `election?.census?.twoFaFields` is empty/absent. `auth0()` sets `connected = true` immediately; skip `auth1`.

**2FA census**: `auth0()` sends the challenge; call `auth1(otp)` to confirm. `connected` becomes `true` after `auth1`. While the challenge awaits, `challengePending` is `true`; `clear()` drops it, so a code step must go back to identify.

A successful `auth0()` replaces the current session: an already connected voter is disconnected (`authToken` null, vote state reset) until the new identity's `auth1()` completes (auth-only census: at once), so the previous voter's token is never used for the new identity.

```tsx
// Auth-only flow
await auth0({ memberNumber: '42' })
// connected === true

// 2FA flow
await auth0({ email: 'voter@example.com' })
// Show OTP input...
await auth1('123456')
// connected === true
```

`useElectionAuth()` returns just the session slice (`authToken`, `connected`, `challengePending`, `weight`, `auth0`, `auth1`, `resend`, `check`, `sign`, `signBatch`, `clear`) from its own context — auth-only widgets (identify forms, OTP inputs, logout buttons) using it don't re-render when election data or results update. Its `clear()` is equivalent to `clearVoter()`: clearing the session also resets the vote state.

`vote(encodedBallots, memos?)` takes one pre-encoded `number[]` per question (plus optional per-question memo strings — free-text notes like an open "Other" answer, max 256 UTF-8 bytes each, validated pre-flight; ⚠️ memos ride the envelope in cleartext even for secret questions), casts a separate Vochain vote for each, and returns the first nullifier cast by the call. In `react-components`, registering reserved `memo.{index}` fields (`memo.0`, `memo.1`, …) in the questions form collects memos automatically.

**Casting a subset.** `vote(encodedBallots, memos, { only: questionIds })` (`VoteCallOptions`, exported from `@vocdoni/react-providers`) signs and relays only the named questions; an open question outside `only` gets no CSP signature, tx, `voteStatus` entry (any previous one is cleared) or `droppedQuestions` entry and stays answerable by a later call, while the others keep reporting their usual status (`hasVoted` stays false until every question is done). `encodedBallots` still has one entry per question: pass `[]` for the others, whose entries and memos are ignored (memos are not even size-checked). `only` must be a non-empty array of this process's question ids, else `vote()` throws before anything is checked or signed; it is copied on entry. A named question that is not signable now (on chain, ineligible, not open, not votable) is handled as without `only`, and when every named one is already on chain `vote()` throws `QuestionsAlreadyVotedError` (`questions: {questionId}[]`, exported from `@vocdoni/react-providers`), even if an unrelated question is pending. A pending question (stored tx) outside `only` is re-sent only by a call that sends at least one named question; a call that can send none throws first and re-sends nothing (the next call or a connect re-sends it). The call returns a named question's vote id (the first in question order) and sets `voteId` to it, never a re-sent outside question's; `voteIds` holds every question the call landed. `useQuestionsForm().vote(values, { only })` throws the same invalid-`only` error before opening the confirmation, instead of showing it as `root.vote`. A 401 refusal never widens the set: both the named-refusal and the re-check paths sign only questions in `only`. Without `only`, nothing changes. For the ids this voter can vote on now, use `useVotableQuestionIds()`, and for the stored votes to send again `useResendableQuestionIds()` (see "Votable questions").

Casting is **phased** so a failure can never half-vote silently:

1. **Pre-flight** — every question is validated up front (`upstreamId` present). Any problem throws before anything is consumed.
2. **Resume check** — a fresh `elections.check()` (plus `verifyVotes` for an anonymous census) decides each question: on chain → skipped; pending → its stored tx is reused (only while the question is open; otherwise it waits); `unconfirmed`/`signed` → left alone; `votableNow: false` on an open question → skipped, and listed in `droppedQuestions` when the call passed a non-empty ballot for it (a question with no ballot is skipped silently; a stored tx is still re-sent); `canVote: false` → skipped: `ineligible` when its reason is `not_in_census` or `not_eligible`, not votable now when it is `closed` (the process is over: listed in `droppedQuestions` with reason `closed` when the call passed a ballot for it, until `endedByServer` turns `status` `ENDED` and nothing is open), and by the older-backend rule when it has none (see "Voter check reasons"; only for a voter in the census, on a question not already voted, pending or signed); otherwise signed below. If that check fails, `vote()` throws `Could not verify your voting status; try again` without signing or relaying anything. Every question this call will sign (open, eligible, not already signed or voted) must have published `encryptionKeys` if it is `secretUntilTheEnd` — cleartext is never cast — so a secret question without them throws here, after the fresh state is applied to `voteStatus`, while an ineligible or already-voted one cannot block. Nothing left to sign: `NoOpenQuestionError` wins while an eligible question is not open yet, `UnconfirmedVoteError` while one is `unconfirmed`/`signed`, and the "already voted" error when every question is on chain or ineligible and at least one is on chain (this wins over `EligibilityChangedError`: a question shown eligible that now reads ineligible with an answer, next to one on chain, gets the already-voted error, nothing signed); otherwise, when no question is on chain and every one left is ineligible, `vote()` throws `NoEligibleQuestionError` here, before anything is signed. Then, if this call would sign or re-send more than 100 questions (the batch relay cap), it throws before signing. A question that read `ineligible` but is eligible now, with an empty ballot `[]`, makes `vote()` throw `EligibilityChangedError` (`questions: {questionId}[]`) before signing anything, and only when the fresh check says the voter can vote it now (`canVote: true`); its `voteStatus` is no longer `ineligible`, so the form shows its fields. A non-empty ballot for it is cast normally. The reverse, a question the form showed eligible that now reads `ineligible` and got a non-empty ballot, throws `EligibilityChangedError` too, before anything is signed, and its `voteStatus` reads `ineligible` from then on; a retry with `[]` (or the same ballot, which is ignored for it) signs only the eligible questions. Before the first fresh state of a session has been applied (a `vote()` sent while connect's check is still pending), nothing was shown yet, so that reverse case is not refused.
3. **Sign + build** — every open question the voter is eligible for gets an ephemeral signer (an ineligible one is never signed: the CSP refuses the whole batch over a ballot it cannot authorize), then all of them are signed in ONE call (`session.signBatch` → `POST /processes/{id}/sign-batch`) and each tx is built locally. A 401 from the CSP (plain or blind flow, either round) spent no signature. When its `data.ballots` names the refused ballots, `vote()` drops exactly those (matched by `upstreamId`), lists the ones with a ballot in `droppedQuestions` with the CSP's reason, and signs the rest once with new signers, with no re-check; if none is left it relays the stored txs alone. With none stored, it throws `NoOpenQuestionError` (each refused question with its reason) when every reason says the question is not open (`closed`, `canceled`, `paused`, `not_started`, `not_published`), and the refusal otherwise. A ballot with no `upstreamId` maps by its index, except on an anonymous census (a blind-sign index does not match the request), where it is thrown. A whole-request `data.reason` (even sent with `ballots`), a refused ballot outside the batch, or a second refusal throws the error with its `data`. Without `data` (an older backend), or with no well-formed ballot in it, `vote()` re-checks once and signs again, with new signers, only the questions still votable, when they are a strict subset of those it asked for and each dropped one now reads `votableNow: false`. A second refusal, or any other outcome, throws the original error. A CSP signature is **one-shot**, so a question the CSP refuses is collected into `failed` and the questions that *did* sign are still built and relayed — discarding them would strand those questions forever, since a retry uses a fresh address and gets `already_consumed`. If nothing signs at all, the call throws the first signing error and relays nothing (fully retryable). On an anonymous census that one call runs the blind CSP flow instead and the txs carry `ProofCA_Type.ECDSA_BLIND_PIDSALTED` — automatic, nothing to configure. Each built tx is stored (see above) before the relay.
4. **Batch relay + await** — every tx is relayed in ONE `POST /votes` call (saas-backend#610) that the backend accepts or rejects **as a unit**: a rejection (bad payload, queue full…) relays nothing and throws a plain, fully-retryable error — never a partial vote. On accept, one job covers the batch; its per-envelope outcomes settle one by one and are mirrored into `voteStatus` while pending. A job-reported failure, a missing outcome, a lost relay response or a job wait that times out is verified on chain before it is reported (a lost response or a timeout is polled for up to `voteOptions.reconcile`, default 48 × 2.5 s); a verification that itself fails reports the question `failed` with the error `could not confirm the vote on chain yet` — unknown, not rejected. If some votes land and some fail, `vote()` throws `PartialVoteError` (exported from `@vocdoni/react-providers`) with `succeeded: {questionId, voteId}[]` and `failed: {questionId, error}[]`; `hasVoted` turns true only when every question is on chain or ineligible, and one is on chain. Catch it and offer a retry — the next `vote()` call re-sends the stored txs.

Drive a per-question spinner off `voteStatus`: `signing` → `submitting` (tx built, batch not yet sent) → `confirming` (enqueued, awaiting the chain) → `confirmed` | `failed`. `unconfirmed` and `signed` are terminal for this tab. A question `vote()` skips because it is not open gets no entry, and so does one the check reads `votableNow: false` (read `droppedQuestions` for its reason). An ineligible question reads `ineligible` from connect, and a question the voter already voted or signed keeps `confirmed`, `unconfirmed` or `signed` whatever its `canVote` says.

Use `@vocdoni/ballot` to encode ballots before calling `vote()`:

```tsx
import { encodeQuestionSelections } from '@vocdoni/ballot'

const encodedBallots = election.questions.map((q, i) =>
  encodeQuestionSelections(q, answers[i])
)
const nullifier = await vote(encodedBallots)
```

`encodeQuestionSelections` — not `encodeQuestionBallot` — is the entry point for a form,
because a ranked question's collected answer is the voter's *ordering* while the wire
wants one rank per option (see [voting.md](voting.md)). Passing an ordering to
`encodeQuestionBallot` produces a perfectly valid ballot that the Borda decode reads
upside-down, so nothing fails and the loser wins. For every other type the two are
identical.

`status` is computed by `computeProcessStatus(election.questions, { startDate: election.startDate })`
from `@vocdoni/api-client`:
- Live question (`ONGOING`) while `startDate` is still ahead → read as `UPCOMING`
- Any question `ONGOING` → `ONGOING`
- All same status → that status
- All `ENDED` or `RESULTS` → `ENDED`
- Otherwise → `PROCESS_UNKNOWN`

On top of that, `status` reads `ENDED` while `endedByServer` is true (see "Voter check
reasons"), unless the computed status is already `ENDED`, `RESULTS` or `CANCELED`. The device
clock is never read to end a process.

The wire status `READY` (a live question) is normalized to `ONGOING` on every
client read — and defensively inside `computeProcessStatus` too, so raw SSR
data passed via `<ElectionProvider election>` derives correctly as well.

The chain has no "upcoming" state: a published process with a future
`startDate` reports its questions as `READY` before and after the start, but
rejects every vote cast before it. The provider therefore reads a live
question as `UPCOMING` until the start passes, and arms a timer so `status`
flips to `ONGOING` at that instant without a refetch. Everything that gates on
`status === 'ONGOING'` (`<VoteButton />`, the question fields, `<ActionPause />`)
stays locked until then. A process that lacks `startDate` (published before
the backend backfilled it) is treated as already started.

---

## ActionsProvider / useActions

Admin lifecycle controls: pause, resume, end, cancel. Must be inside `<ElectionProvider>`.

```tsx
import { ActionsProvider, useActions } from '@vocdoni/react-providers'

<ElectionProvider id={id}>
  <ActionsProvider>
    <AdminControls />
  </ActionsProvider>
</ElectionProvider>

const { pause, resume, end, cancel, loading, error } = useActions()
await pause()    // → status 'paused'
await resume()   // → status 'ready'
await end()      // → status 'ended'
await cancel()   // → status 'canceled'
```

Each action waits up to 35 min for the status job, which may stay pending ~15 min when the chain drops the tx (up to ~30 min
while the organization recovers a dropped publish tx); the wait stops when the provider unmounts or the election changes. It may reject with 409 · 40905 (`ApiErrorCode.QuestionChangePending`: a change
of this question is still being confirmed; retry in a few seconds) and 503 · 50303 while the organization's txs are busy (retry after Retry-After).

---

## OrganizationProvider / useOrganization

```tsx
import { OrganizationProvider, useOrganization } from '@vocdoni/react-providers'

<OrganizationProvider id={orgAddress}>...</OrganizationProvider>

// Or with prefetched data — rendered instantly and seeded as initialData;
// still refetches when stale. `id` derives from organization.address if omitted.
<OrganizationProvider organization={prefetchedOrg}>...</OrganizationProvider>

// Optional: tune the underlying react-query read
// (queryKey/queryFn/enabled/initialData are provider-owned).
<OrganizationProvider id={orgAddress} queryOptions={{ staleTime: 60_000 }}>
  ...
</OrganizationProvider>

const { organization, loading, error, fetch, update } = useOrganization()
```

`organizationQueryKeys.organization(address)` is exported for cache pre-seeding/invalidation, mirroring `electionQueryKeys`.

---

## @vocdoni/react-components

Unstyled building blocks. Every component reads from the nearest provider context. Components accept standard HTML props and forward them to the root element.

```bash
pnpm add @vocdoni/react-components
```

Key election components (all from `@vocdoni/react-components`):

| Component | What it renders |
|---|---|
| `<ElectionTitle />` | `election.title` as a heading |
| `<ElectionDescription />` | `election.description` |
| `<ElectionHeader />` | Header image / media |
| `<ElectionSchedule />` | Start/end dates (end is `endedAt ?? endDate`, so an early-ended vote shows when it really stopped; a custom slot gets only `text`, so compute it with `resolveEndDate(election)`, re-exported from `@vocdoni/react-components`) |
| `<ElectionStatusBadge />` | Status chip (ONGOING, PAUSED, ENDED…) |
| `<ElectionQuestions />` | Full question + choices form (calls `vote()` on submit); renders a failed cast as a form-level `QuestionsError` |
| `<VoteButton />` | Submit button; auto-disabled when `!isAbleToVote`, when `status !== 'ONGOING'` (so also once `endedByServer` turns it `ENDED`), or while a vote is in flight. Passes the slot a `tooltip` naming why it is disabled ("Voting opens on Sep 29, 2026, 9:00 AM", "Voting not open yet" without a start date, "Voting is paused", "Voting has ended", "Voting was canceled", "You have already voted", "Identify first to vote", "You are not eligible to vote in this process", "You are not eligible to vote on any question." (`vote.disabled.ineligible`: in the census, eligible for no question), and — when a question is `unconfirmed` or `signed` — `vote.disabled.unconfirmed` / `vote.disabled.signed`; in a question-by-question vote where the voter has no open question left and the remaining ones the voter can vote (`canVote`) are paused or upcoming (process `ONGOING`, or `PROCESS_UNKNOWN` between two questions), `vote.disabled.waiting_question` once the voter has voted a question, `vote.disabled.waiting_question_none` otherwise) — the default slot renders it as the button's `title`, which is a minimal reference only — a disabled button takes no keyboard focus and touch devices never reveal `title`, so a production slot should render the reason as visible helper text tied to the button with `aria-describedby`. A consumer-passed `disabled` carries no tooltip. Strings live under `vote.disabled.*` in the `react-components` i18n namespace; `vote.disabled.upcoming_date_format` is the date-fns pattern of the dated one. |
| `<VoteWeight />` | Voter's census weight |
| `<ElectionResults />` | Results histogram; respects `secretUntilTheEnd`; renders the abstain row only when it is meaningful |
| `<Voted />` | The voter's vote ids — one line per voted question, each linked to the explorer |
| `<CspAuth />` | The voter's identify flow: an Identify button opening a modal (census fields, then the one-time code when the census has 2FA), or a Logout button once connected. Renders nothing until the election loads. See below |

**CSP voter identify — `<CspAuth />` and `<CspAuthSession />`.** `<CspAuth />` asks for
the census `authFields` (the password always last). When `twoFaFields` is set, one contact
input follows. Its type is `email` for an email-only census and `tel` for phone-only; with both
channels it is `text`, and the value is routed to `email` if it contains `@`, otherwise to `phone`.
Whitespace-only values are rejected as required. Step 1 then asks for the 6-digit one-time code,
which submits itself once all six digits are in (a code typed while a resend is in flight goes out
when the resend settles) and offers resend and start over. An auth-only census is connected after step 0.
Props: `terms?: ReactNode` (content above the submit button), `requireTerms?: boolean` (makes
`terms` the label of a required checkbox, so submit is blocked until it is checked), `className?`.

```tsx
<CspAuthSession>
  <CspAuth requireTerms terms={<>I accept the <a href="/terms">terms</a></>} />
  <CspAuth />
</CspAuthSession>
```

Wrap a page's identify buttons in one `<CspAuthSession>`: every `<CspAuth />` under it shares
one step, so closing the code dialog and reopening it from another button resumes the same
step. Without it each `<CspAuth />` keeps its own step. A session from an outer `ElectionProvider`
is reused only when it belongs to the same `ElectionProvider` instance and process; a nested provider
gets its own flow. A request in flight outlives the dialog that sent it: the trigger gets `loading`
(rendered as `aria-busy`) until it settles, and only requests of the same session mark it busy.
A failure that settles after the dialog closed is kept in the session and shown when it reopens.
A process change sends the flow back to identify and drops the typed values, the contact, the notice
and the error. A request still in flight for the previous process keeps the session busy until it
settles, but its outcome is ignored: it does not move the flow, nor write the voter session. A process
change does not clear the voter session itself (`authToken`, a pending challenge): the app calls
`clear()` or `clearVoter()`. Start over, or the app clearing the voter while the flow is on step 1,
drops a request that is still in flight, so its outcome never moves the flow. Clearing the voter during
an identify request (step 0) does not: if it succeeds, the flow still moves to step 1.

`useCspAuthSession()` reads the shared session under a `<CspAuthSession>` (it throws outside one):
`currentStep` (0 identify, 1 code), `contact`, `error`, `authFields`, `twoFaFields`, `processId` and
`resetFlow()`, which goes back to step 0. Use it to show the current step elsewhere on the page; its
other fields are the components' own bookkeeping.

The code step maps the backend codes to these messages: a resend that hits the per-token cap
(40017 without a `retryAfter`) says to start over (`csp.errors.resend_limit`); a rejected code
(40001) says it is not valid or has expired (`csp.errors.code_rejected`), and a resend rejected
with 40001 says the code has expired (`csp.errors.resend_expired`); missing identify data
(40005) asks to fill in every field (`csp.errors.missing_data`). If the app clears the voter while
the flow is on step 1 (`clear()`, `clearVoter()`), the flow goes back to identify.
Auth requests are never retried, whatever the app's `QueryClient` mutation defaults, so a failed
identify or code costs one attempt.

**Certificate censuses are not handled by `<CspAuth />`.** A census with `certAuth` logs in with a
certificate (`certCode` and `codeVerifier`), not with the census fields. For it `<CspAuth />` renders
nothing until the app connects the voter by other means; once connected it shows the Logout button.

**The password is never sent in plaintext.** It is hashed with
`hashMemberPassword(orgAddress, password)` from `@vocdoni/api-client` before the identify request.
If the election has no org address, or hashing fails, the form shows "the password cannot be
checked right now" and sends nothing.

The flow is customizable through five slots, all in `ComponentsProvider`:

| Slot | Props |
|---|---|
| `CspAuthTrigger` | `label`, `onClick`, `loading?` (aria-busy), plus HTML button attributes. Default: `<button>` |
| `CspAuthLogout` | `label`, `onClick` (calls `clear()`), `disabled?` (true while a vote is being sent), `autoFocus?` (true when it replaces an open dialog; the default takes focus). Default: `<button>` |
| `CspAuthModal` | `isOpen`, `onClose`, `title`, `closeLabel`, `content`. Rendered whenever `<CspAuth />` renders, with `isOpen` false while closed and once connected (so it sees the close); nothing renders before the election loads, nor for a certificate census before the voter connects. Default: overlay and `role="dialog"`; focus moves into the dialog on open, Tab and Shift+Tab stay inside it, and focus returns to the opening element on close unless it has left the page; Escape and a click that starts and ends on the overlay close it. The default has no positioning or visual styles |
| `CspAuthIdentifyForm` (step 0) | `fields: CspAuthField[]`, `terms?`, `termsField?: { error?, inputProps }` (set with `requireTerms`), `error?`, `loading`, `submitLabel`, `info?`, `onSubmit(event)` |
| `CspAuthCodeForm` (step 1) | `title`, `helper`, `code`, `length`, `onCodeChange(code)`, `error?`, `notice?`, `loading`, `submitLabel`, `onSubmit(event)`, `resendLabel`, `onResend`, `resending`, `startOverLabel`, `onStartOver`, `actionsDisabled`, `footer?` |

`CspAuthField` is `{ name, label, type, required, helper?, error?, inputProps }`; spread
`inputProps` (react-hook-form's `register` result) on the input. Whatever a custom slot passes to
`onCodeChange`, the component keeps only its digits, up to the code length. Labels and messages live under the
`csp.*` keys of the `react-components` i18n namespace. The code input has no `maxLength`: a pasted
"123 456" is filtered to its digits, not cut.

**A question with no inferable ballot type degrades instead of crashing.** Legacy
elections projected by `GET /processes` can carry questions with an empty `type`, no
`ballotProtocol` and no `metadata`. None of the components infer a type for them by
throwing — they use `tryInferQuestionBallotType` from `@vocdoni/ballot` and:

- `<QuestionsTypeBadge />` and `<QuestionTip />` render nothing;
- `<ElectionQuestions />` renders the question's choices disabled plus a `QuestionsError`
  (`variant='field'`, key `errors.question_unsupported`), and registers the question as a
  field that always fails validation, so every submit is refused before the confirmation
  dialog (reaching `onInvalid`, with the question flagged invalid) — no vote is cast for
  any question of that process, unless the question is locked (not open, or already
  voted): then it renders its lock notice, is ignored like any locked question, and the
  open questions can be voted;
- `<ElectionResults />` lists the choices with `votes` and `percent` set to `''` (the
  default slot then omits the tally), while the process's other questions decode normally.

Custom slots receiving `ElectionResultChoice` should handle the empty `votes`/`percent`.
Code of your own that runs at render time should use `tryInferQuestionBallotType` too.

**Blank choice.** A question's `blank` choice (see `references/voting.md`) is marked
`ElectionResultChoice.blank: true` in `<ElectionResults />`; the default slot renders that row with
`data-blank`. In `<ElectionQuestions />` a multichoice blank replaces the other picks when ticked,
is exempt from `minChoices`, and its card (single-choice too) carries `data-choice-blank`. Ticking another choice drops it.
A blank group (a `secretUntilTheEnd` multichoice, see `references/voting.md`) shows as one blank card and one results row.
The blank card gets `hint` set to `vote.blank_exclusive` (it clears the other choices); a custom `QuestionChoice`
slot should expose it through `aria-describedby` on its control.

**Failed votes are shown, not swallowed.** `<ElectionQuestions />` submits through
react-hook-form, whose `handleSubmit` rejects when the handler throws — with nothing
awaiting that promise, a rejected cast used to leave the page silent while the vote was
discarded (integrator-sdk#53). The form now catches the failure, records it as the
form-level error `root.vote`, and renders it through the `QuestionsError` slot with
`variant='form'` (field validation uses `variant='field'`). React-hook-form clears `root`
errors on the next submit, so a retry starts clean.

The message keeps the chain's own reason, which the backend relays verbatim as each
envelope's `error` — it is the only account of why a vote did not count. A whole-batch
failure reads `errors.vote_failed` ("Your vote could not be cast: …"), a
`PartialVoteError` reads `errors.vote_partial` (how many questions were recorded, the
distinct reasons, and that submitting again retries the rest), a failure with no
message reads `errors.vote_failed_unknown`, and an unknown outcome (`could not confirm`)
reads `errors.vote_unconfirmed`, and a `NoOpenQuestionError` reads by the questions it
lists (`questions: {questionId, status}[]`): `errors.vote_no_open_question` for one question
not open yet, `errors.vote_no_open_questions` for several, and `errors.vote_closed_question` /
`errors.vote_closed_questions` when every listed one has ended or been canceled, since those never
open again. A question the check reads not votable for a reason other than those (`zero_weight`, `unavailable`…), or with no reason,
while its process runs keeps its wire status and reads `errors.vote_not_votable_question` / `errors.vote_not_votable_questions` ("cannot be voted right now"), not the not-open wording.
Before the start date it reads `UPCOMING` instead; a reason that maps to a status (`paused` → `PAUSED`) keeps that status.
A `QuestionsAlreadyVotedError` reads `errors.vote_already_voted_question` for one question and `errors.vote_already_voted_questions` for several.
A `NoEligibleQuestionError` reads `errors.vote_ineligible_question` for one question
and `errors.vote_ineligible_questions` for several, and an `EligibilityChangedError` reads `errors.vote_eligibility_changed`.
A sign refusal thrown by `vote()` (read with `signRefusal()`) reads by its reasons: `closed`/`canceled` ballots as closed, `paused`/`not_started`/`not_published`
as not open, `not_eligible` as ineligible, a whole-request `not_in_census` as `vote.disabled.not_in_census`, `zero_weight` as `csp.errors.zero_voting_weight`,
and `unavailable`, `unknown_election` as `errors.vote_refused_<reason>`; mixed or unknown ballot reasons read as not votable.
An answer the last `vote()` skipped as not votable now (`droppedQuestions`) gets one form-level notice per question, hidden while a vote error shows:
`errors.vote_dropped_question` ("Your answer to question {{ number }} was not counted: it can no longer be voted.") for a `closed` or `canceled` reason,
`errors.vote_dropped_question_not_votable` ("... it cannot be voted right now.") for any other reason or none. The number is the
question's 1-based position. `<ElectionQuestions />` replaces the fields of a
question already voted (`voteStatus` `confirmed`, or `voterQuestions` `hasVoted` for a vote cast in an earlier session) with `vote.disabled.question_voted`,
— while the process is `ONGOING`, or `PROCESS_UNKNOWN` between two questions (one `ENDED`, the next `PAUSED`) — of a question that is not open itself (question by
question: paused, upcoming, ended; even one in `pendingVotes`, whose stored tx waits
until it reopens) with `vote.disabled.question_not_open`, of an open one in
`pendingVotes` with `vote.pending_resend`, and of an `unconfirmed`/`signed` one with the
matching `vote.disabled.*` text, through the `QuestionsError` slot
(`variant='field'`, `data-question-id`); those questions get a placeholder ballot, need
no answer to submit, and are left out of the confirmation (`QuestionsConfirmation`'s
`skip` prop, the indexes it omits from `answersView`). When every question is locked
(e.g. a partial failure whose one open question is pending a re-send) there is nothing to
confirm, and submitting re-sends straight away. Each `answersView` item carries `index`
(its position in `election.questions`) and `questionId`, so a custom slot pairs it with its
question even across a gap. `lockedQuestionNotice(id, pendingVotes, voteStatus,
{ questionStatus, processStatus, voted }?)` returns that key: a raw `READY` question status
counts as `ONGOING`, and an absent one does not lock by status. A question whose `voteStatus`
is `ineligible` shows `vote.disabled.question_ineligible` in place of its fields, needs no
answer, and is left out of the confirmation; `lockedQuestionNotice` checks voted, then
ineligible, then not open.

Consequently `useQuestionsForm().vote(values)` resolves `false` on a failed cast rather
than rejecting — same as when the voter cancels the confirmation, and the same contract
the encode-error branch already used. `useElection().vote()` still throws, so a custom UI
that drives the cast itself keeps full control of the error.

**Casting a subset from the form.** `useQuestionsForm().vote(values, { only })` treats the
questions outside `only` like locked ones: no unsupported check, left out of the
confirmation, sent `[]` and an `undefined` memo, never encoded. It then calls
`useElection().vote(encodedBallots, memos | undefined, { only })`; without `only` it calls
it as before (one argument, or two with memos), except that a locked question's memo is no
longer forwarded (the provider never sent it). `handleSubmit` validates every mounted field,
so a required question outside `only` would block it: validate the subset with `trigger` and
call `vote` directly. `vote` clears the previous cast's `root.vote` error itself.

```tsx
const { fmethods, vote } = useQuestionsForm()
// Form field names are the question indexes as strings.
const indexes = only.map((id) => String(election.questions.findIndex((q) => q.id === id)))
if (await fmethods.trigger(indexes)) await vote(fmethods.getValues(), { only })
```

If every named question lands but the re-send of a pending question outside `only` fails, `vote()`
throws `PartialVoteError` (`succeeded` holds the named questions, `failed` the outside one) and
`useQuestionsForm().vote` returns `false` with a `root.vote` error although the named question was cast:
a step-by-step UI should read `PartialVoteError.succeeded` (or `voteIds`) before deciding not to advance.
Repeating the same call then throws `QuestionsAlreadyVotedError` and re-sends nothing: the retry must name the failed question (or drop `only`); a connect also re-sends it.

Known limit: on an anonymous census a question cast from
another device reads `signed`, so `hasVoted` stays false on this one even after every
question has been cast.

**`<Voted />`** renders one entry per question the voter cast, in process order,
each pairing the question's title with its vote id. The id links to
`${explorerUrl}/verify/{voteId}`; without an `explorerUrl` (unknown chain) it is plain text. Its
`Voted` slot gets both a `votes: VotedVote[]` array
(`{ questionId, questionTitle, voteId, description, url? }`, where `url` is that vote's verify link,
absent when the network is unknown) to lay out yourself and a
joined `description` node, so overrides written against the old single-string
`description` keep showing every id. With a single voted question it renders the
plain `vote.voted_description` sentence, exactly as before; with more, it uses
`vote.voted_question_description` (`Your vote id for "{{ title }}" is {{ id }}.`).

Components that open a confirmation dialog (`<ElectionQuestions />` via its
`QuestionsFormProvider`, `<ActionCancel />`, `<ActionEnd />`) mount their own
`ConfirmProvider` automatically. Mount one yourself (e.g. app-wide) only to make
them share a single dialog boundary — a provider you mount takes precedence.

**Extended choices** — `<ElectionQuestions />` renders a question in the
`extended` presentation as soon as any of its choices has a non-empty
`meta.description` or `meta.image` — the per-choice image/description the API
client folds in from the question's `metadata.choices` on read (see [[client]]).
It switches to the `grid` layout (and drops `compact` on the choice controls)
when any choice has an image, `default` or `thumbnail`. Empty and
whitespace-only strings do not count, so a stored `"description": ""` keeps the
plain `basic`/`list` rendering, as does a question with no `metadata.choices` at
all. When you hand `<ElectionProvider>` a prefetched `election`, it runs the
same normalization, so extended choices show on the first paint too.

**Ranked questions** — a question declaring `metadata.type.name = 'ranked'` (see
[voting.md](voting.md)) renders a **rank widget** instead of the checkbox group its
protocol would otherwise get: one position control per option, through the
`QuestionRankChoice` slot rather than `QuestionChoice`. The question's
`selectionMode` is `'ranked'` (a third value alongside `'single'` / `'multiple'`).

The slot receives `position` (1-based, `null` while unranked), the full list of
`options` (`{ position, label, taken }` — `taken` marks a place another option
already holds, and picking it **swaps** the two), and `onRank(position | null)`. The
default implementation is a `<select>` per option; override the slot for
drag-and-drop or numbered buttons.

The form value is the voter's **ordering** — a `string[]` of choice values, best
first, padded with `''` for unfilled places — and `QuestionsFormProvider` transposes
it into wire ranks on submit (`encodeQuestionSelections`, which owns a
transposition that would otherwise be written out at every call site). Submitting is
blocked until every option is placed (`questionSelectionRange` reports `{min: n, max: n}`): a
ranked protocol leaves exactly one rank per option, so a partial ranking repeats a
value and the chain rejects the ballot (a `secretUntilTheEnd` one is counted, then discarded at tally).

Note that `<ElectionResults />` shows the **Borda score** for such a question, not a
voter count — same as it already does for budget/quadratic amounts.

**Slot customization** — every component accepts a slot override for rendering:

Pass overrides to `<ComponentsProvider components={…}>`; slots you leave out keep their default.
Each slot receives the props typed as `<SlotName>SlotProps` (exported from `@vocdoni/react-components`):

```tsx
import { ComponentsProvider, CspAuth, type CspAuthTriggerSlotProps } from '@vocdoni/react-components'

const Trigger = ({ label, loading, className, ...props }: CspAuthTriggerSlotProps) => (
  <button {...props} className={`btn btn-primary ${className ?? ''}`.trim()} aria-busy={loading || undefined}>
    {label}
  </button>
)

<ComponentsProvider components={{ CspAuthTrigger: Trigger }}>
  <ElectionProvider id={processId}>
    <CspAuth />
  </ElectionProvider>
</ComponentsProvider>
```

The full list of slots is the `ComponentsDefinition` type.

Default slots render every metadata text (election, question, choice and organization descriptions) as plain text with line breaks, never as HTML, because any account can write it. To show Markdown or HTML, override the slot and sanitize the output (for example, react-markdown without raw HTML, or DOMPurify).

---

## Complete minimal voting UI

```tsx
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  ClientProvider,
  ElectionProvider,
  useElection,
  useElectionAuth,
} from '@vocdoni/react-providers'

const qc = new QueryClient()

function VoterAuth() {
  const { connected, auth0 } = useElectionAuth()
  if (connected) return null
  return (
    <button onClick={() => auth0({ memberNumber: '42' })}>
      Log in to vote
    </button>
  )
}

function VotingForm() {
  const { election, status, isAbleToVote, vote, hasVoted, voteIds } = useElection()
  if (!election) return <p>Loading…</p>
  // One vote id per question — never just voteIds[questions[0].id].
  if (hasVoted)
    return (
      <ul>
        {election.questions
          .filter((q) => voteIds[q.id]) // an ineligible question has no vote id
          .map((q) => (
            <li key={q.id}>
              {typeof q.title === 'string' ? q.title : q.title.default}: {voteIds[q.id]}
            </li>
          ))}
      </ul>
    )
  if (status !== 'ONGOING') return <p>Voting is not open</p>

  // Process text is a language map ({ default, … }); resolve it for display.
  const text = (t: string | Record<string, string>) => (typeof t === 'string' ? t : t.default)
  const q = election.questions[0]
  return (
    <div>
      <h2>{text(q.title)}</h2>
      {q.choices.map((c) => (
        <button key={c.value} onClick={() => vote([[c.value]])} disabled={!isAbleToVote}>
          {text(c.title)}
        </button>
      ))}
    </div>
  )
}

export function App() {
  return (
    <QueryClientProvider client={qc}>
      <ClientProvider apiUrl="https://api.vocdoni.io">
        <ElectionProvider id="<processMongoId>">
          <VoterAuth />
          <VotingForm />
        </ElectionProvider>
      </ClientProvider>
    </QueryClientProvider>
  )
}
```

---

## Cross-references

- [[vocdoni-integrator-sdk]] — provider nesting, vote flow overview
- [[voting]] — `VotingClient` and `choices` format details (what `useElection().vote()` calls internally)
- [[client]] — `VocdoniApiClient` and all sub-clients
