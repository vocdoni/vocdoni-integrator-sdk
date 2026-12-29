---
'@vocdoni/react-providers': minor
'@vocdoni/react-components': minor
---

Expose a typed code for vote errors next to the questions form's message (#205).

- `@vocdoni/react-providers`: new `VoteOutcomeUnknownError`, thrown by `vote()` (whole, or as a `PartialVoteError.failed` entry) in place of the plain `could not confirm the vote on chain yet` error. Same message. The outcome is unknown and calling `vote()` again checks the chain or, when the session has an owner, re-sends the stored tx.
- `@vocdoni/react-providers`: new `ProcessAlreadyVotedError`, thrown by `vote()` without `only` when the voter is done (every question on chain or ineligible, and one on chain), in place of a plain `Error` with the same message.
- `@vocdoni/react-components`: new `voteErrorCode`, `voteErrorFailures`, `voteFormError` and the `VoteErrorCode`, `VoteQuestionFailure` and `VoteFormError` types. `root.vote` on the questions form now also carries `code`, `error` and `failed` next to `type` and `message`.

No message, `type` or existing export changed.
