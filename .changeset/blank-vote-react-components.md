---
'@vocdoni/react-components': minor
---

Show the blank-vote choice in the voting form and the results. Ticking blank replaces the other picks and is exempt from the minimum; the blank choice is described to assistive technology as clearing the others, through the new `QuestionChoice` slot prop `hint`. The blank choice card carries `data-choice-blank`, and the blank row in results is marked with `blank` and `data-blank`.
