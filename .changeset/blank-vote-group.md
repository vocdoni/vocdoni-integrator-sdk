---
'@vocdoni/ballot': minor
---

Support a blank-vote group: a trailing run of several blank choices on a dense (approval) question, as used by secret-until-the-end multichoice with a minimum. Adds `blankChoiceGroup`, `withBlankGroup` and `expandBlankSelection`; a blank vote sets every field of its group, and decoded results report only the first blank's row, with percentages counting the blank once. `blankChoiceReason` now refuses a blank with `openValue` on any of the blanks, not just the first. `isBlankSelection` now returns true for any non-empty selection of distinct blank values, so a whole group counts and a repeated blank does not; before, it had to be exactly the single blank.
