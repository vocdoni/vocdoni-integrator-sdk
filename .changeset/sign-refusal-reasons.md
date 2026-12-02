---
'@vocdoni/api-types': minor
'@vocdoni/api-client': minor
'@vocdoni/react-providers': minor
'@vocdoni/react-components': minor
---

A refused `sign`, `sign-batch`, `blind-point` or `blind-sign` now says why (saas-backend#906). `@vocdoni/api-types` adds `SignRefusalData` (`{ reason?, ballots? }`, never both), `SignRefusal` (`{ index, upstreamId, reason }`) and `SignRefusalReason` (the check's reasons plus `unknown_election`), and types the `data` of 40001, 40018 and 40801 as `SignRefusalData | undefined`. `@vocdoni/api-client` adds `signRefusal(err)`, which reads it from any `VocdoniApiError` (including the 400 40037 `unavailable` of a blind round), skips malformed ballot entries, and returns `undefined` when the error carries none.

`vote()` reads the refusal instead of re-checking. A sign batch refused with `data.ballots` drops exactly the refused questions, lists the ones given a ballot in `droppedQuestions` with the CSP's reason, and signs the rest once; it relays the stored txs alone when nothing else is left, or rethrows when there are none. A whole-request `data.reason` (`not_in_census`, `zero_weight`, `unavailable`), a refused ballot outside the batch, or a second refusal is thrown with its `data`. A 401 with no `data` (an older backend) keeps the re-check of the previous release.

`<ElectionQuestions />` words a refusal by its reasons: closed, not open yet and ineligible ballots reuse those texts, `not_in_census` and `zero_weight` reuse the form and auth texts, and `unavailable`, `signature_limit_reached` and `unknown_election` get `errors.vote_refused_unavailable`, `errors.vote_refused_signature_limit_reached` and `errors.vote_refused_unknown_election`.

Org-key tx jobs can stay pending ~15 min (~30 with a publish) when the chain drops a tx (saas-backend#925). `ActionsProvider` now waits up to 20 min for its status job; `jobs.waitFor` keeps its 5 min default, so pass `timeoutMs` of at least 20 min to wait for `setQuestionStatus`, `bulkSetQuestionStatus` or `addCensusMembers` jobs. A status change of a question whose previous change is still being confirmed answers 409 40905, now `ApiErrorCode.QuestionChangePending`: retry in a few seconds.
