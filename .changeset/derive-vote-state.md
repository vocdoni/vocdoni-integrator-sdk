---
'@vocdoni/api-types': minor
'@vocdoni/api-client': minor
---

Derive the state of a vote and of each of its questions (vocdoni/saas-backend#668).

- `@vocdoni/api-client`: `deriveVoteState(process, now?, remembered?)` gives a vote's state (`draft`, `ready`, `live`, `paused`, `closed`, `canceled`); `deriveQuestionState(question, process, now?)` gives a question's (`toOpen`, `open`, `paused`, `closed`, `canceled`, `notOpened`). Both follow the schedule over a stored status that lags it. `isTerminalQuestion(question)` tells whether a question is over, and `isQuestionByQuestion(process)` whether the vote was published question by question.
- `@vocdoni/api-types`: `initialStatus` on `CreateVotingProcessRequest` (`'PAUSED'` publishes every question paused, default `READY`) and on the process responses (`'PAUSED'` when it was published that way), plus the `InitialStatus` type.
