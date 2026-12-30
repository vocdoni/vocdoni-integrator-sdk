---
'@vocdoni/react-providers': patch
'@vocdoni/react-components': patch
---

`vote()` no longer re-sends a stored vote once the process has ended: when its own voter check reads the end first, or a sign refusal of `closed` comes with a stored vote and a fresh check reads it as ended, it throws `NoOpenQuestionError` with the questions `ENDED`. A stored question the check reads as closed or canceled early is left out on its own and listed in `droppedQuestions`, while the others go on; the questions form no longer says that vote is being sent again (#220).
