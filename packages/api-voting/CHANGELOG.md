# @vocdoni/api-voting

## 1.3.10

### Patch Changes

- Updated dependencies [e35378a]
- Updated dependencies [ebd2311]
  - @vocdoni/api-types@2.12.0

## 1.3.9

### Patch Changes

- Updated dependencies [22f841f]
- Updated dependencies [4fc1d00]
- Updated dependencies [cba8636]
  - @vocdoni/api-types@2.11.0

## 1.3.8

### Patch Changes

- Updated dependencies [a0ce355]
- Updated dependencies [bb5f9d5]
  - @vocdoni/api-types@2.10.0

## 1.3.7

### Patch Changes

- Updated dependencies [7c5a2e9]
- Updated dependencies [c4e1b66]
- Updated dependencies [0ac2d75]
  - @vocdoni/api-types@2.9.0

## 1.3.6

### Patch Changes

- Updated dependencies [75d12ea]
  - @vocdoni/api-types@2.8.0

## 1.3.5

### Patch Changes

- Updated dependencies [8b29aef]
  - @vocdoni/api-types@2.7.0

## 1.3.4

### Patch Changes

- 648fa99: Refresh the package READMEs: add npm version badges and fix links that no longer worked.

  The license changes from GPL-3.0-or-later to LGPL-3.0-or-later.

- Updated dependencies [648fa99]
  - @vocdoni/api-types@2.6.1

## 1.3.3

### Patch Changes

- Updated dependencies [6705c31]
- Updated dependencies [ec078a9]
  - @vocdoni/api-types@2.6.0

## 1.3.2

### Patch Changes

- Updated dependencies [7c9908a]
  - @vocdoni/api-types@2.5.1

## 1.3.1

### Patch Changes

- Updated dependencies [88f1444]
  - @vocdoni/api-types@2.5.0

## 1.3.0

### Minor Changes

- cd15073: Add `voteNullifier(address, electionId)`: the Vochain vote nullifier, `0x` + keccak256(address ‖ electionId), identical to Go `state.GenerateNullifier`. Accepts bare or 0x-prefixed hex in any case.

### Patch Changes

- Updated dependencies [5dd0cf4]
- Updated dependencies [9d81ed8]
- Updated dependencies [cd15073]
  - @vocdoni/api-types@2.4.0

## 1.2.3

### Patch Changes

- Updated dependencies [d4b49e7]
- Updated dependencies [87e1df7]
- Updated dependencies [95afadb]
  - @vocdoni/api-types@2.3.0

## 1.2.2

### Patch Changes

- Updated dependencies [e9b8476]
  - @vocdoni/api-types@2.2.0

## 1.2.1

### Patch Changes

- Updated dependencies [7165b53]
  - @vocdoni/api-types@2.1.0

## 1.2.0

### Minor Changes

- 49e57c8: Merge the voter CSP client into `ElectionsClient`; `client.processes` stays as a deprecated alias.

  `client.elections` (`ElectionsClient`) and `client.processes` (`ProcessesCspClient`) were never two resources. Both wrapped the same `/processes/{id}` endpoints through the same `up-fetch` instance — so they had identical auth behaviour — and two methods, `getQuestion` and `signInfo`, were duplicated verbatim between them. The "admin surface vs voter surface" split the docblocks claimed never held either: `vote`, `voteBatch`, `get`, `list`, `getResults` and `getQuestion` are all public voter calls that lived on `elections`, and a voter app built with no API key at all already had to call both properties. The split is a fossil — `ElectionsClient` was written against the old singular `/process/*` routes and kept its name when the resource moved to `/processes`, then `ProcessesCspClient` arrived later named after the route family. `react-providers` resolved its half of the same duplication when `ProcessProvider` was merged into `ElectionProvider`; this finishes the job one layer down.

  `ElectionsClient` now carries all 30 methods: the public process/question/results reads, the authenticated authoring writes, the voter CSP flow (`authStep0`, `authStep1`, `resend`, `check`, `sign`, `signBatch`, `blindPoint`, `blindSign`, `weight`), and the vote relay.

  **Nothing breaks at runtime.** `client.processes` is the very same instance as `client.elections`, and the exported `ProcessesCspClient` is an alias of `ElectionsClient` (`ProcessesCspClient === ElectionsClient`, so `instanceof` works either way). Both are deprecated and **will be removed in the next major version** — migrate by replacing `client.processes.` with `client.elections.`, which is a pure rename with no signature changes.

  In `@vocdoni/api-voting`, `BlindCspApiClient` accepts a client keyed by either `elections` or the deprecated `processes`, so clients written against api-client 2.x keep working — including a whole api-client 2.x `VocdoniApiClient`, where both keys exist but only `processes` carries the blind methods, so the endpoints are resolved by capability rather than by key name. The endpoint shape is now exported separately as `BlindCspEndpoints`. Note `BlindCspApiClient` is now a union type alias rather than an interface, so it can no longer be `extends`-ed or `implements`-ed — annotate the object instead. That fallback is removed in the next major too.

## 1.1.0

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

### Patch Changes

- Updated dependencies [e6ff0b2]
- Updated dependencies [7492468]
  - @vocdoni/api-types@2.0.0

## 1.0.1

### Patch Changes

- Updated dependencies [d9212f0]
  - @vocdoni/api-types@1.2.0

## 1.0.0

### Major Changes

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

### Patch Changes

- Updated dependencies [e7a7dae]
  - @vocdoni/api-types@1.1.2

## 0.1.2

### Patch Changes

- Updated dependencies [f84bf33]
  - @vocdoni/api-types@1.1.1

## 0.1.1

### Patch Changes

- Updated dependencies [180a9b3]
- Updated dependencies [41497df]
- Updated dependencies [8212fcd]
  - @vocdoni/api-types@1.1.0

## 0.1.0

### Minor Changes

- da921fc: New optional `memo` on `buildVoteTransaction` / `VotingClient.vote()` —
  attaches a free-text note (e.g. an open "Other" answer) to the vote envelope
  (`VoteEnvelope.memo`, new in `@vocdoni/proto` 1.15.13). Validated client-side
  against the chain's 256 UTF-8-byte cap (exported as `MAX_MEMO_BYTES`), since
  the protocol leaves memo validation to the app layer. Note the memo rides the
  envelope in cleartext even on `secretUntilTheEnd` elections — only the vote
  package is encrypted.

### Patch Changes

- 111b400: Bump `@vocdoni/proto` to 1.15.13. The only upstream proto change is the new
  optional `VoteEnvelope.memo` field (voter free-text note, max 256 bytes) —
  additive, not yet set by this SDK.

  The 1.15.13 build also bundles a newer protobufjs whose `Writer.finish()`
  returns a `Buffer` whenever a global one is reachable; in jsdom/VM test realms
  that Buffer fails `instanceof Uint8Array`, which noble's strict byte checks
  reject. `buildVoteTransaction` now normalizes the encoded bytes to the local
  realm, so consumers' jsdom test suites keep working.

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
