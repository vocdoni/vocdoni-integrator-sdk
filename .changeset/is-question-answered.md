---
'@vocdoni/ballot': minor
'@vocdoni/react-components': patch
---

`@vocdoni/ballot` exports `isQuestionAnswered(question, answer)`, which tells whether one question's form answer is complete under its ballot type: a value for single choice, a range-bound pick set for multichoice and approval (a blank vote alone counts), every position filled for ranked, and never for budget, quadratic or an uninferable type. The election question fields use the same rule.

Upgrade `@vocdoni/ballot` to the version released with this change, and install it next to `@vocdoni/react-components`: an older one lacks `isQuestionAnswered` and the import fails.
