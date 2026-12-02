---
'@vocdoni/api-types': minor
'@vocdoni/api-voting': major
'@vocdoni/react-providers': major
---

Per-election CSP keys (census origins `OFF_CHAIN_CA_V3_ECDSA` and `OFF_CHAIN_CA_V3_BLIND`). The proof type of a CSP signature depends on its election's census origin, so a vote is now built from the whole CSP sign result.

**Breaking:** `buildVoteTransaction` and `VotingClient.vote()` take a required `csp: CspSignatureResult` (`signature`, `weight`, `proofType`, and for `ECDSA_BLIND` `weightKey` + `weightCertificate`) instead of `cspSignature`, `cspWeight`, `proofType` and `weightCertificate`. A result without a known `proofType` throws before anything is built, instead of building a vote the chain rejects after the signature is spent. `cspProofOptions(result)` loses its fallback argument, and `CspProofFields` is replaced by `CspSignatureResult`. This release needs a SaaS that returns `proofType` on every signature.

```ts
// before
votingClient.vote({ ...opts, cspSignature: signed.signature, cspWeight: signed.weight })
// after: `signed` is what the sign endpoint, signBatch() or signBlindCspBallots() returned
votingClient.vote({ ...opts, csp: signed })
```

`SignBatchResult` and `AuthResponse` carry `proofType`, and a blind signature of a V3 blind election also `weightKey` and `weightCertificate`; `signBlindCspBallots` returns them. `ElectionProvider` votes with the result the CSP returns, and `useElectionAuth().sign()` throws when the SaaS returns no proof type. `@vocdoni/proto` moves to 1.20.0.
