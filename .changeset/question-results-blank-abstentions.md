---
'@vocdoni/api-types': minor
---

`QuestionResults` (and so `VotingProcessQuestionResults`) declares `blankVotes?: string`, the tally of the question's blank choice in the same unit as `results`, and `abstentions?: number`, the voters who logged in while eligible for the question and haven't voted it, frozen when it ends. Both are absent when the backend can't give them: no blank choice or no tally yet, and for abstentions a transient count failure or a legacy process. Needs saas-backend#973.
