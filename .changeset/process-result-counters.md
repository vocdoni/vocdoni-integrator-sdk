---
"@vocdoni/api-types": minor
---

Add `totalCensus` and `identifiedUsers` to `QuestionResults`, and a process-wide `VotingProcessResults` (`voteCount`, `totalCensus`, `identifiedUsers`), flattened at the root of `VotingProcessResultsResponse` and as `results` on a published process read. `QuestionResults.abstentions` is deprecated: the backend no longer sends it, so derive it as `max(totalCensus - voteCount, 0)`.
