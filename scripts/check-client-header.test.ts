// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'check-client-header.sh')

const APIS = [
  'api.vocdoni.io',
  'saas-api-lts.vocdoni.net',
  'api-try.vocdoni.io',
  'saas-api-try.vocdoni.net',
  'saas-api-stg.vocdoni.net',
]

// Stands in for curl: logs each URL, answers npm with NPM_STATUS and every API with a preflight that allows the header.
// The API named in REFUSES answers with REFUSAL instead, or fails when that is empty.
const fakeCurl = `#!/usr/bin/env bash
for arg in "$@"; do case $arg in https://*) url=$arg ;; esac; done
echo "$url" >>"$CURL_LOG"
case $url in
  https://registry.npmjs.org/*) printf '%s' "$NPM_STATUS" ;;
  https://"$REFUSES"/*)
    [ -n "$REFUSAL" ] || exit 6
    printf 'HTTP/2 200 \\r\\n%s\\r\\n\\r\\n' "$REFUSAL"
    ;;
  *) printf 'HTTP/2 200 \\r\\naccess-control-allow-headers: Content-Type, X-Vocdoni-Client\\r\\n\\r\\n' ;;
esac
`

describe('check-client-header.sh', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'check-client-header-'))
    writeFileSync(path.join(dir, 'curl'), fakeCurl)
    chmodSync(path.join(dir, 'curl'), 0o755)
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function run(env: { NPM_STATUS: string; REFUSES?: string; REFUSAL?: string }) {
    const log = path.join(dir, 'curl.log')
    const res = spawnSync('bash', [scriptPath], {
      env: {
        ...process.env,
        REFUSES: 'none',
        REFUSAL: '',
        ...env,
        CURL_LOG: log,
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      },
      encoding: 'utf8',
    })
    const urls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    return { status: res.status, stderr: res.stderr, apis: urls.filter((url) => !url.includes('npmjs')) }
  }

  it('passes without calling any API when the version is on npm', () => {
    expect(run({ NPM_STATUS: '200' })).toMatchObject({ status: 0, apis: [] })
  })

  it('passes when every API allows the header', () => {
    const res = run({ NPM_STATUS: '404' })
    expect(res.status).toBe(0)
    expect(res.apis).toEqual(APIS.map((host) => `https://${host}/info`))
  })

  it.each([
    ['answers without allowing any header', 'vary: Origin'],
    ['allows only other headers', 'access-control-allow-headers: Cache-Control,Content-Type,Authorization'],
    ['allows only a longer name', 'access-control-allow-headers: X-Vocdoni-Client-Id'],
    ['does not answer', ''],
  ])('fails and names the API when one %s', (_case, REFUSAL) => {
    for (const REFUSES of APIS) {
      const res = run({ NPM_STATUS: '404', REFUSES, REFUSAL })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain(`https://${REFUSES}/`)
    }
  })

  it('fails without calling any API when npm gives no clear answer', () => {
    for (const NPM_STATUS of ['503', '000']) {
      expect(run({ NPM_STATUS })).toMatchObject({ status: 1, apis: [] })
    }
  })
})
