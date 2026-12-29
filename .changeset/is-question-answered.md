---
'@vocdoni/ballot': minor
'@vocdoni/react-components': patch
---

`@vocdoni/ballot` exports `isQuestionAnswered(question, answer)`, which tells whether one question's form answer is complete under its ballot type: a value for single choice, a range-bound pick set for multichoice and approval (a blank vote alone counts), every position filled for ranked, and never for budget, quadratic or an uninferable type. The multichoice, ranked and single-choice fields use the same rule. An invalid single-choice field reports the error type `validate` instead of `required`, and refuses a value that is not a string, such as a number passed to `setValue`.

`@vocdoni/react-components` requires the `@vocdoni/ballot` version released with this change: upgrade both together, since an older one lacks `isQuestionAnswered` and the import fails.
