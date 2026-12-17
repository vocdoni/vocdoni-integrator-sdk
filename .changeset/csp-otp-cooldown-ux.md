---
"@vocdoni/api-types": minor
"@vocdoni/react-providers": minor
"@vocdoni/react-components": minor
---

CspAuth: server-driven resend countdown, the code step's own refusals, and es/ca translations

- `auth0` and `resend` return the server's `coolDownTime` (ms); the code step counts down from it and
  disables the resend button (`resendDisabled` slot prop), also after a 40103 (`CspCooldownError`).
- Words saas-backend's code refusals: 40104 wrong code, 40105 locked, 40106 expired (also on a resend),
  40107 a code from an earlier, expired message. 40001 stays for older backends.
- A recognised refusal is thrown as `CspAuthError` and shown as worded, without the "Failed to resend
  code" prefix. A 40103 with a wait says the seconds left.
- Adds Spanish (es) and Catalan (ca) translations for the CSP section.
