---
'@vocdoni/ballot': minor
---

Add the explicit blank-vote choice: `blankChoice`, `blankChoices`, `blankChoiceReason` and `isBlankSelection`. A dense multichoice blank is a trailing group of blank choices: a blank vote, on the visible blank or any of the group, encodes every blank field as 1. Decoded results show one blank row (`blank: true`) and drop the hidden copies, so a blank voter counts once. Single-choice keeps exactly one blank choice.
