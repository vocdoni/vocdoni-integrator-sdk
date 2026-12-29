---
'@vocdoni/react-providers': minor
'@vocdoni/react-components': minor
---

`votableQuestionIds(voter)` and `useVotableQuestionIds()` return the ids, in process order, of the questions the voter can vote on right now: open, eligible, not yet voted, and not signed or waiting to be re-sent. Pass them as `vote(…, { only })`. Both are empty until the voter check has loaded, and the hook re-renders at the scheduled end (#210). `@vocdoni/react-components` re-exports them. A new voter's session no longer inherits the previous voter's `voteStatus` and `voteIds`.
