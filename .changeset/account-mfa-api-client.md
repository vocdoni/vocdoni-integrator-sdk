---
"@vocdoni/api-client": minor
---

Add account MFA: `auth.verifyMfa`, `stepUp`, passkey option/verify calls, the `mfa` client (TOTP, passkeys, recovery codes) and `organizations.setMfaRequired`. `auth.login` now returns `AuthToken | MfaChallenge` (a challenge only for accounts with a second factor), so TypeScript callers reading `.token` must narrow with `isMfaChallenge`; runtime behaviour is unchanged for accounts without MFA.
