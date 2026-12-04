---
'@vocdoni/react-providers': minor
'@vocdoni/react-components': minor
---

`useElection().vote()` takes an optional third argument, `VoteOptions` (exported), whose `only: string[]` names the questions the call sends. The others get no CSP signature, no tx and no `voteStatus` or `droppedQuestions` entry, and stay answerable by a later call; their ballots (pass `[]`) and memos are ignored. `only` must be a non-empty array of the process's question ids, or `vote()` throws before anything is checked or signed. When every named question is already on chain it throws `` Every question named in `only` has already been voted ``, even if an unrelated question is pending (that one is re-sent by the next call or on connect). Otherwise a pending question (stored tx) is re-sent even when outside `only`. Without the option nothing changes.

`useQuestionsForm().vote(values, { only })` treats the questions outside `only` like locked ones: left out of the confirmation, never encoded, sent `[]` and no memo, and calls `vote()` with `{ only }`. An invalid `only` (not an array, empty, or naming an unknown id) makes it throw before the confirmation, as a programming error, not a `root.vote` error. Without it the provider is called as before, except that a locked question's memo is no longer forwarded (the provider never sent it). `vote` now clears the previous cast's `root.vote` error itself, so it can be called outside `handleSubmit`: validate the subset with `fmethods.trigger(indexes)` and call `vote(fmethods.getValues(), { only })`.
