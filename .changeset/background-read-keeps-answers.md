---
'@vocdoni/react-components': minor
'@vocdoni/react-providers': minor
---

The questions form keeps the voter's answers, memos and vote error when a background read changes something other than the ballot (status, vote count, results). It resets when the process, its questions or their choices change. A vote confirmed after the ballot changed is not cast, and the form says so with the new `ballot_changed` code of `VoteErrorCode`. It is also emptied when the voter's session ends: a logout, or another login over it. Answers picked before the first login are kept. `useElection()` and `useElectionAuth()` also expose `voterChanges`, a counter that goes up when a session is cleared or another voter identifies over it, so the form can tell the voter has changed. A form that unmounts while its confirmation is showing, as at a logout, closes it and casts nothing; one replaced in place by its own prompt still casts once confirmed.
