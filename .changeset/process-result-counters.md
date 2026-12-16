---
"@vocdoni/api-types": minor
"@vocdoni/api-client": patch
---

Add `totalCensus` and `identifiedUsers` to `QuestionResults`, and a process-wide `VotingProcessResults` (`voteCount`, `totalCensus`, `identifiedUsers`), flattened at the root of `VotingProcessResultsResponse` and as `results` on a published process read. `QuestionResults.abstentions` is deprecated, as the backend no longer sends it. Its replacement means something different: `max(totalCensus - voteCount, 0)` counts every eligible voter who didn't vote and changes live (a revocation lowers `totalCensus`), while the old field counted only voters who logged in without voting, frozen at close. For that meaning, start from `identifiedUsers`, which can be below `voteCount`.
