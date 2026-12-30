---
'@vocdoni/react-providers': minor
'@vocdoni/react-components': minor
---

`votableQuestionIds(voter)` and `useVotableQuestionIds()` return the ids, in process order, of the questions the voter can vote on right now: open, eligible, not yet voted, and not signed or waiting to be re-sent. Pass them as `vote(…, { only })`. Both are empty until the voter check has loaded, and the hook re-renders at the scheduled end (#210). `resendableQuestionIds(voter)` and `useResendableQuestionIds()` list the open questions with a stored vote that is not on chain and not being sent, which `vote(…, { only })` re-sends as stored. `awaitingKeysQuestionIds(voter)` and `useAwaitingKeysQuestionIds()` list the open secret questions that would be votable but for their unpublished encryption keys. `@vocdoni/react-components` re-exports them all. A new voter's session no longer inherits the previous voter's `voteStatus` and `voteIds`. A voter check that cannot verify the stored votes keeps them and retries.
