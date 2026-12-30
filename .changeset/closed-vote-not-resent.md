---
'@vocdoni/react-providers': patch
---

`vote()` no longer re-sends a stored vote when its own voter check is the first to read that the process has ended: it throws `NoOpenQuestionError` with the questions `ENDED` (#220).
