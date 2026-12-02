---
'@vocdoni/api-types': minor
'@vocdoni/react-components': minor
'@vocdoni/react-providers': minor
---

`ProcessQuestionStatus`, the per-question entry of the check response, gains `votableNow?: boolean` and `reason?: QuestionNotVotableReason`: `votableNow: false` means a sign request made now would fail the CSP checks, and `reason` says why (`closed`, `paused`, `not_in_census`…; the union keeps newer reasons typed as strings). An absent `votableNow` is unknown, not `false`, so a backend that predates the field behaves as before.

`vote()` no longer loses every vote when a question closes while the voter casts (vocdoni/vocdoni-app#2093). A question the fresh check reads `votableNow: false` is skipped, the rest are cast, and `droppedQuestions` lists the skipped ones with their reason. `NoOpenQuestionError` entries carry that `reason`, with a status that matches it: `closed` reads `ENDED`, `paused` reads `PAUSED`. A question with another reason, or none, keeps its wire status once the process runs, and reads `UPCOMING` before the start date. When the CSP refuses a whole sign batch with a 401, `vote()` re-checks once and signs the questions still votable, but only when the re-check leaves every question's state unchanged; otherwise the 401 is rethrown. A refused batch spends no signature.

`<ElectionQuestions />` shows a notice for each dropped answer, hidden while a vote error is shown. A `closed` or `canceled` reason reads "Your answer to question 2 was not counted: it can no longer be voted." (`errors.vote_dropped_question`); any other reason, or none, reads "Your answer to question 2 was not counted: it cannot be voted right now." (`errors.vote_dropped_question_not_votable`). A `NoOpenQuestionError` that lists a question of a running process the check reads as not votable (a reason other than closed, canceled or not-open-yet, or none) reads "This question cannot be voted right now." (`errors.vote_not_votable_question`, plural `errors.vote_not_votable_questions`).

Unchanged: `canVote: false` is still `ineligible` while the process runs, stored txs are re-sent whatever `votableNow` says, connect-time state does not read `votableNow`, and an older backend behaves as before.
