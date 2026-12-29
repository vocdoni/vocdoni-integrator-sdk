<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://app.vocdoni.io/assets/logo-classic-white.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://app.vocdoni.io/assets/logo-classic.svg" />
    <img alt="Vocdoni" width="280" src="https://app.vocdoni.io/assets/logo-classic.svg" />
  </picture>
</p>
<h1 align="center">@vocdoni/api-client</h1>
<p align="center">HTTP client for the Vocdoni SaaS API.</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@vocdoni/api-client"><img alt="npm version" src="https://img.shields.io/npm/v/@vocdoni/api-client?label=npm" /></a>
  <a href="https://www.npmjs.com/package/@vocdoni/api-client"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@vocdoni/api-client" /></a>
  <a href="https://github.com/vocdoni/vocdoni-integrator-sdk/actions/workflows/release.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/vocdoni/vocdoni-integrator-sdk/release.yml?branch=main&label=CI" /></a>
  <a href="https://github.com/vocdoni/vocdoni-integrator-sdk/blob/main/LICENSE"><img alt="license" src="https://img.shields.io/badge/license-LGPL--3.0--or--later-blue" /></a>
</p>
<p align="center">
  <a href="https://vocdoni.io/developers">Docs</a> · <a href="https://github.com/vocdoni/vocdoni-integrator-sdk#packages">All packages</a> · <a href="https://chat.vocdoni.io">Discord</a>
</p>

The HTTP client for the [Vocdoni SaaS API](https://vocdoni.io/developers). It is a thin,
typed wrapper around the SaaS REST endpoints and the foundation the rest of the Integrator SDK
builds on. Every call goes through the SaaS API — the client never talks to the blockchain
directly.

A single `VocdoniApiClient` groups the API surface into focused sub-clients:

- **`elections`** — read, create, publish and manage voting processes (each embeds its own
  census), plus the voter-facing CSP / two-factor auth flow and vote relay.
- **`organizations`** — manage organizations, their members and groups.
- **`auth`** — account authentication against the SaaS API.
- **`jobs`** — poll the status of asynchronous operations (publishing, vote relaying…).

Authentication is optional and lazy: pass `authToken` as a string or as a (possibly async)
getter and it is resolved and attached as a `Bearer` token on every request.

## Install

```bash
pnpm add @vocdoni/api-client
```

## Usage

```ts
import { VocdoniApiClient } from '@vocdoni/api-client'

const client = new VocdoniApiClient({ apiUrl: 'https://api.vocdoni.io' })

const election = await client.elections.get('<electionId>')
```

### Certificate sign-in

A census with `certAuth` signs voters in with a digital certificate, through the Vocdoni
certificate gateway. These helpers are the browser side of that flow, with no framework. In
React, use `useCertAuth` from `@vocdoni/react-providers` instead.

```ts
import { certErrorKind, readCertReturn, startCertAuth } from '@vocdoni/api-client'

// On the sign-in button: leave for the gateway.
const returnUrl = window.location.origin + window.location.pathname
window.location.assign(await startCertAuth({ gatewayUrl, processId, returnUrl }))

// On every load of the voting page: read the gateway's answer, once.
const answer = readCertReturn(processId)
if (answer?.kind === 'code') {
  const { certCode, codeVerifier } = answer
  const { authToken } = await client.elections.authStep0(processId, { certCode, codeVerifier })
} else if (answer?.kind === 'error') {
  console.log(answer.code, certErrorKind(answer.code)) // 'sticky' | 'process' | 'retryable' | 'unknown'
}
```

- The gateway only returns voters to an origin on its allowlist, and to a page at
  `/processes/<processId>` (a language prefix is allowed: `/ca/processes/<processId>`), with no
  query.
- `readCertReturn` strips the answer from the URL and forgets the stored login, so a second call
  finds nothing: keep its result. `{ kind: 'mismatch' }` means the answer is not for a login this
  tab started.
- The code is single-use and short-lived. If step 0 refuses it (error code 40802), start again.
- Error codes come in three groups: `STICKY_CERT_ERRORS` (about the certificate or the
  voter: the same certificate gets the same answer), `PROCESS_CERT_ERRORS` (the process does not
  take certificates right now: no attempt helps) and `RETRYABLE_CERT_ERRORS` (try again later).
- `unansweredCertAuth(processId)` tells whether a login this tab started never came back.
  `inAppPlatform()` detects an in-app browser, which cannot present a certificate, and
  `androidIntentUrl()` builds the link that opens the page in the default browser on Android.
- Importing is safe on the server. Without a window `readCertReturn` returns `null`,
  `unansweredCertAuth` returns `false`, `inAppPlatform` returns `null` and `startCertAuth` rejects.

## License

This package is licensed under the [GNU Lesser General Public License v3.0 or later](https://github.com/vocdoni/vocdoni-integrator-sdk/blob/main/LICENSE).
