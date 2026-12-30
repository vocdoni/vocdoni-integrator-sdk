---
'@vocdoni/react-components': patch
---

`<Election>` keeps the form, and the answers picked in it, when a background read of a loaded election fails. The error replaces the content only when there is no election to show.
