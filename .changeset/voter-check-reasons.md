---
'@vocdoni/react-providers': minor
---

`useElection()` reads the voter check's reason per question (#159). `ineligible` in `voteStatus` is now only for `not_in_census` and `not_eligible`, so a question the process has closed is no longer marked ineligible. The new `endedByServer` reports that the server ended the process, `status` reads `ENDED` from it, and `zeroWeight` reports a census weight of zero. `voterLoaded`, `voterError` and `refreshVoter()` expose the outcome of the voter check and let it run again. `hasVoted` now also reads true in a session opened after the end when the voter's only eligible questions are on chain. On a backend without reasons, `ineligible` keeps its previous rule.
