---
'@vocdoni/react-providers': minor
---

`votableQuestionIds(voter)` and `useVotableQuestionIds()` return the ids, in process order, of the questions the voter can vote on right now: open, eligible, not yet voted, and not signed or waiting to be re-sent. Pass them as `vote(…, { only })`. Both are empty until the voter check has loaded (#210).
