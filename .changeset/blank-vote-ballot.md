---
'@vocdoni/ballot': minor
---

Add the explicit blank-vote choice: `blankChoice`, `blankChoiceReason` and `isBlankSelection`. Encoding and validation accept a blank choice only alone on a single-choice or dense (approval/multichoice) question, and decoded results flag its row with `blank: true`.
