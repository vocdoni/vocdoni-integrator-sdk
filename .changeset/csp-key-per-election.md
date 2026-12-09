---
'@vocdoni/api-types': minor
'@vocdoni/api-voting': major
'@vocdoni/react-providers': major
---

Per-election CSP keys (census origins `OFF_CHAIN_CA_V3_ECDSA` and `OFF_CHAIN_CA_V3_BLIND`). The proof type of a CSP signature depends on its election's census origin, so a vote is now built from the whole CSP sign result.

**Breaking:** `buildVoteTransaction` and `VotingClient.vote()` take a required `csp: CspSignatureResult` (`signature`, `weight`, `proofType`, and for `ECDSA_BLIND` `weightKey` + `weightCertificate`) instead of `cspSignature`, `cspWeight`, `proofType` and `weightCertificate`. An unknown `proofType` throws before anything is built, instead of building a vote the chain rejects after the signature is spent. A result without `proofType` comes from a SaaS that predates it and only signs legacy elections, so its signature length picks `ECDSA_PIDSALTED` or `ECDSA_BLIND_PIDSALTED`: this release votes against both. `cspProofOptions(result)` loses its fallback argument, and `CspProofFields` is replaced by `CspSignatureResult`.

```ts
// before
votingClient.vote({ ...opts, cspSignature: signed.signature, cspWeight: signed.weight })
// after: `signed` is what the sign endpoint, signBatch() or signBlindCspBallots() returned
votingClient.vote({ ...opts, csp: signed })
```

`SignBatchResult` and `AuthResponse` carry `proofType`, and a blind signature of a V3 blind election also `weightKey` and `weightCertificate`; `signBlindCspBallots` returns them. `ElectionProvider` votes with the result the CSP returns. `@vocdoni/proto` moves to 1.20.0.

**Required for V3 elections:** every call to `sign`, `signBatch`, `blindPoint` and `blindSign` must include `proofTypes: [...CSP_PROOF_TYPES]` (exported from `@vocdoni/api-voting`). The backend refuses a request with a V3 question whose required type is absent (HTTP 400, code 40803), before anything is spent. `SignFailureCode` gains `invalid_weight` and `election_misconfigured`. `signBlindCspBallots`, `ElectionProvider.sign()` and `ElectionProvider.signBatch()` send it automatically; callers that drive `client.elections.sign` or `signBatch` directly must add it.
