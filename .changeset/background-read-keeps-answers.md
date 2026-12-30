---
'@vocdoni/react-components': patch
---

The questions form keeps the voter's answers, memos and vote error when a background read changes something other than the ballot (status, vote count, results). It resets when the process, its questions or their choices change, and a vote confirmed after such a change is not cast.
