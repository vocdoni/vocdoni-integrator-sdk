#!/usr/bin/env bash
# Stops a release that would break browser integrators: a browser refuses every request with a header the API's CORS
# does not allow, so LTS, STG and TRY must allow X-Vocdoni-Client before an api-client that sends it reaches npm.
# `pnpm release` runs it first. When the local api-client version is already on npm it calls no API.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
version=$(node -p 'require("./packages/api-client/package.json").version')

status=$(curl -sS -o /dev/null -w '%{http_code}' --retry 3 --max-time 20 \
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
  headers=$(curl -fsS -o /dev/null -D - --max-time 20 -X OPTIONS "$url" \
    -H 'Origin: https://example.com' \
    -H 'Access-Control-Request-Method: GET' \
    -H 'Access-Control-Request-Headers: x-vocdoni-client') || headers=""
  allowed=$(grep -i '^access-control-allow-headers:' <<<"$headers" | cut -d: -f2- | tr -d ' \r' | tr ',' '\n') || allowed=""
  if grep -ixq 'x-vocdoni-client' <<<"$allowed"; then
    echo "$url allows X-Vocdoni-Client"
  else
    echo "::error::$url does not allow X-Vocdoni-Client: publishing would break browser clients. Deploy a saas-backend that" \
      "allows it, or fix what rewrites its CORS headers, then run this job again." >&2
    failed=1
  fi
done
exit "$failed"
