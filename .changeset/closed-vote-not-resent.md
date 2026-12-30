---
'@vocdoni/react-providers': patch
'@vocdoni/react-components': minor
---

`vote()` no longer re-sends a stored vote once its voter check, or a fresh check after a sign refusal of `closed` or `canceled`, reads that the process has ended: it throws `NoOpenQuestionError` with the questions `ENDED`. A stored vote whose question was closed or canceled early is left out on its own, on connect too; `vote()` lists it in `droppedQuestions`, and the questions form no longer says it is being sent again (#220). An app that calls `lockedQuestionNotice` itself passes the question's `voterQuestions` entry as the new optional `check`.
