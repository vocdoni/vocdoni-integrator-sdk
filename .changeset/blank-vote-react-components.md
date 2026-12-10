---
'@vocdoni/react-components': minor
---

Show the blank-vote choice in the voting form and the results. A blank choice on a multichoice question is a group of blank choices, shown as one card and one row: ticking it replaces the other picks and marks every field of the group, which meets `minChoices`, and it is described to assistive technology as clearing the others, through the new `QuestionChoice` slot prop `hint`. The card carries `data-choice-blank`, and the blank row in results is marked with `blank` and `data-blank`; the other values of the group are folded away and the percentages are computed over the rows shown.
