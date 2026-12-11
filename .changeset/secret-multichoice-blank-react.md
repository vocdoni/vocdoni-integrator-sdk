---
'@vocdoni/react-components': patch
---

Show a blank-vote group as one blank option on a dense multichoice or approval question, and as one blank row in results. Upgrade `@vocdoni/ballot` to the version released with this change, and install it next to `@vocdoni/react-components`. An older `@vocdoni/ballot` (1.5.0 and below) refuses more than one blank, so such a question cannot be voted and shows as not votable, and its results count every copy row, so the blank's percentage reads low.
