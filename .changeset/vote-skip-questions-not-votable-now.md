---
'@vocdoni/api-types': minor
'@vocdoni/react-components': minor
'@vocdoni/react-providers': minor
---

`ProcessQuestionStatus`, the per-question entry of the check response, gains `votableNow?: boolean` and `reason?: QuestionNotVotableReason`: `votableNow: false` means a sign request made now would fail the CSP checks, and `reason` says why (`closed`, `paused`, `not_in_census`…; the union keeps newer reasons typed as strings). An absent `votableNow` is unknown, not `false`, so a backend that predates the field behaves as before.

`vote()` no longer loses every vote when a question closes while the voter casts (vocdoni/vocdoni-app#2093). A question the fresh check reads `votableNow: false` is skipped, the rest are cast, and `droppedQuestions` lists the skipped ones with their reason. `NoOpenQuestionError` entries carry that `reason`, with a status that matches it (`closed` reads `ENDED`, `paused` reads `PAUSED`); a running question with another reason keeps its wire status. When the CSP refuses a whole sign batch with a 401, `vote()` re-checks once and signs the questions still votable, but only when the re-check changed nothing except questions newly not votable; otherwise the 401 is rethrown. A refused batch spends no signature.

`<ElectionQuestions />` shows a notice for each dropped answer (`errors.vote_dropped_question`: "Your answer to question 2 was not counted: it can no longer be voted."), and words a `NoOpenQuestionError` for a question that is not open yet but not votable for another reason as "This question cannot be voted right now." (`errors.vote_not_votable_question`, plural `errors.vote_not_votable_questions`).

Unchanged: `canVote: false` is still `ineligible` while the process runs, stored txs are re-sent whatever `votableNow` says, connect-time state does not read `votableNow`, and an older backend behaves as before.
