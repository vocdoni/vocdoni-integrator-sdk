---
'@vocdoni/ballot': patch
---

A named `singlechoice` question without a `ballotProtocol` is bounded at `maxValue` = the highest choice value and at least 1, as saas-backend derives it. A lone choice valued 0 used to derive `maxValue: 0`, which reads as unbounded, so the encoder let through values the chain refuses.
