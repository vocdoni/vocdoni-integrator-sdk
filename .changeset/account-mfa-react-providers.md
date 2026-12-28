---
"@vocdoni/react-providers": minor
---

`AuthProvider.login` returns an `MfaChallenge` without storing a session when the account has a second factor; add `completeMfa` to finish the sign-in. Type: `login` resolves to `AuthToken | MfaChallenge`.
