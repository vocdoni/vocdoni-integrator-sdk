---
'@vocdoni/api-types': minor
---

`ApiErrorCode.NotSupported` (40025): CSP auth step 0 and resend answer it when the challenge can't be delivered, instead of accepting a code that is never sent: the backend has no SMS or email provider, or it can't reach this number (a non-test number on a backend that only sends to SMS test prefixes). `err.message` says which. It is the same code a backend without certificate gateway keys returns for certificate auth.
