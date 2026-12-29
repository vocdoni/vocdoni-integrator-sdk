---
'@vocdoni/api-client': minor
'@vocdoni/react-providers': minor
'@vocdoni/react-components': minor
---

Sign voters in with a digital certificate on a census with `certAuth`, through the certificate gateway (#206).

- `@vocdoni/api-client`: framework-free helpers for the browser side of the flow. `startCertAuth({ gatewayUrl, processId, returnUrl, language? })` returns the gateway URL to navigate to, `readCertReturn(processId)` reads the answer the gateway left in the URL fragment (a code to redeem with `authStep0`, an error or a state mismatch), and `unansweredCertAuth(processId)` tells when a login never came back. `certErrorKind(code)` classifies the gateway's error codes (`STICKY_CERT_ERRORS`, `PROCESS_CERT_ERRORS`, `RETRYABLE_CERT_ERRORS`). `inAppPlatform()`, `detectCertificateBrowser(env)` and `androidIntentUrl(pageUrl?)` handle in-app browsers, which cannot present a certificate. Also `certAuthStorageKey`, `codeChallengeOf` and the types `StartCertAuthOptions`, `CertReturn`, `CertErrorKind`, `CertificateBrowser`, `BrowserEnv`.
- `@vocdoni/react-providers`: `useCertAuth({ gatewayUrl, returnUrl?, language?, navigate? })`, a headless hook under `ElectionProvider`. It starts the login, reads and redeems the gateway's answer once (shared by every instance of the process), and reports a `status` (`disabled`, `idle`, `starting`, `redeeming`, `contact`, `challenge`, `error`, `connected`) and an `error` with `canRetry`. Types: `UseCertAuthOptions`, `CertAuthValue`, `CertAuthStatus`, `CertAuthFailure`, `CertAuthContact`. `resetCertAuthStore()` from `@vocdoni/react-providers/test-utils` clears its state between tests.
- `@vocdoni/react-components`: `<CertAuth gatewayUrl=… />`, a bare component over the hook that shares the dialog and the one-time code step with `<CspAuth />`. It renders nothing for other censuses and once connected, so mount it next to `<CspAuth />`. New `CertAuthForm` slot (`CertAuthFormSlotProps`) and `csp.cert.*` strings in en, es and ca. `useCertAuth` and its types are re-exported.

The gateway only returns voters to an allowlisted origin, at `/[lang/]processes/<processId>` with no query. Importing any of this is safe during SSR.
