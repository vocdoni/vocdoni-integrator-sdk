#!/usr/bin/env bash
# Stops a release that would break browser integrators: a browser refuses every request with a header the API's CORS
# does not allow, so LTS, STG and TRY must allow X-Vocdoni-Client before an api-client that sends it reaches npm.
# `pnpm release` runs it first. When the local api-client version is already on npm it calls no API.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# --retry-max-time also gives up on a long Retry-After, which would hold the release job.
RETRY=(--retry 3 --retry-all-errors --retry-max-time 60)
version=$(node -p 'require("./packages/api-client/package.json").version')

status=$(curl -sS -o /dev/null -w '%{http_code}' "${RETRY[@]}" --max-time 20 \
  "https://registry.npmjs.org/@vocdoni%2fapi-client/$version") || status=000
case $status in
  200)
    echo "@vocdoni/api-client $version is already on npm: nothing to check"
    exit 0
    ;;
  404) ;;
  *)
    echo "::error::npm answered $status for @vocdoni/api-client $version" >&2
    exit 1
    ;;
esac

failed=0
# LTS and TRY answer on a vocdoni.io and a vocdoni.net name, each with its own edge rules.
for host in api.vocdoni.io saas-api-lts.vocdoni.net api-try.vocdoni.io saas-api-try.vocdoni.net saas-api-stg.vocdoni.net; do
  url="https://$host/info"
  answer=$(curl -sS -o /dev/null "${RETRY[@]}" --max-time 20 -X OPTIONS "$url" \
    -w '%{http_code}|%header{access-control-allow-origin}|%header{access-control-allow-headers}' \
    -H 'Origin: https://example.com' \
    -H 'Access-Control-Request-Method: GET' \
    -H 'Access-Control-Request-Headers: x-vocdoni-client') || answer="000||"
  IFS='|' read -r code origin allowed <<<"$answer"
  if [[ $code != 2?? ]]; then
    echo "::error::$url answered $code to a CORS preflight (000: no answer): see whether the API is up, then run this job again." >&2
    failed=1
  elif [[ $origin == '*' || $origin == https://example.com ]] && tr -d ' ' <<<"$allowed" | tr ',' '\n' | grep -ixq 'x-vocdoni-client'; then
    echo "$url allows X-Vocdoni-Client"
  else
    echo "::error::$url does not allow X-Vocdoni-Client from any origin: publishing would break browser clients. Deploy a saas-backend that" \
      "allows it, or fix what rewrites its CORS headers, then run this job again." >&2
    failed=1
  fi
done
exit "$failed"
