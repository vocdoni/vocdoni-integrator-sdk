---
'@vocdoni/api-client': minor
'@vocdoni/api-types': minor
'@vocdoni/react-providers': minor
---

The client names itself in `X-Vocdoni-Client: api-client/<version>`. In a browser or a Cloudflare Worker only requests with `Authorization` or a JSON body carry it, so public reads need no extra preflight. If a proxy of yours refuses unknown headers, or lists the allowed ones in its CORS, allow this one or set `clientHeader: false` (also a prop of `<ClientProvider>`).

When a response announces a deprecation (`Deprecation`, `Sunset` and `Link` headers), `onDeprecation({ since, sunset, link })` runs once per link and client (also a prop of `<ClientProvider>`). The default writes one `console.warn`.

`InfoResponse` has the API's `commit`, next to `version`.
