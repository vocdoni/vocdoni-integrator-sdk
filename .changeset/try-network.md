---
'@vocdoni/api-client': minor
---

Add the `try` network: `VocdoniNetwork` gains `'try'`, `VOCDONI_NETWORKS.try` points at `https://api-try.vocdoni.net/v2` and `https://try.explorer.vote`, and `networkFromChainId` maps the `TRY` chain segment (`vocdoni/TRY/1`) to it, so explorer links resolve on that chain.
