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
// Preflight answers are "status|allowed origin|allowed headers", as the script asks curl to print them.
// The API named in REFUSES answers with REFUSAL instead, or fails when that is empty.
const fakeCurl = `#!/usr/bin/env bash
for arg in "$@"; do case $arg in https://*) url=$arg ;; esac; done
echo "$url" >>"$CURL_LOG"
echo "$*" >>"$CURL_LOG.args"
case $url in
  https://registry.npmjs.org/*) printf '%s' "$NPM_STATUS" ;;
  https://"$REFUSES"/*)
    [ -n "$REFUSAL" ] || exit 6
    printf '%s' "$REFUSAL"
    ;;
  *) printf '204|*|Content-Type, X-Vocdoni-Client' ;;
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
    const args = existsSync(`${log}.args`) ? readFileSync(`${log}.args`, 'utf8').trim().split('\n') : []
    return { status: res.status, stderr: res.stderr, apis: urls.filter((url) => !url.includes('npmjs')), args }
  }

  it('passes without calling any API when the version is on npm', () => {
    expect(run({ NPM_STATUS: '200' })).toMatchObject({ status: 0, apis: [] })
  })

  it('passes when every API allows the header', () => {
    const res = run({ NPM_STATUS: '404' })
    expect(res.status).toBe(0)
    expect(res.apis).toEqual(APIS.map((host) => `https://${host}/info`))
    expect(res.args).toHaveLength(APIS.length + 1)
    for (const args of res.args) expect(args).toContain('--retry 3 --retry-all-errors --retry-max-time 60')
    for (const args of res.args.slice(1)) {
      expect(args).toContain('-X OPTIONS')
      expect(args).toContain('Origin: https://example.com')
      expect(args).toContain('Access-Control-Request-Method: GET')
      expect(args).toContain('Access-Control-Request-Headers: x-vocdoni-client')
    }
  })

  it.each([
    ['answers without allowing any header', '204|*|', 'does not allow'],
    ['allows only other headers', '204|*|Cache-Control,Content-Type,Authorization', 'does not allow'],
    ['allows only a longer name', '204|*|X-Vocdoni-Client-Id', 'does not allow'],
    ['allows no origin', '204||X-Vocdoni-Client', 'does not allow'],
    ['redirects', '302|*|X-Vocdoni-Client', 'answered 302'],
    ['is down', '503||', 'answered 503'],
    ['does not answer', '', 'answered 000'],
  ])('fails and names the API when one %s', (_case, REFUSAL, reason) => {
    for (const REFUSES of APIS) {
      const res = run({ NPM_STATUS: '404', REFUSES, REFUSAL })
      expect(res.status).toBe(1)
      expect(res.stderr).toContain(`https://${REFUSES}/info ${reason}`)
    }
  })

  it('fails without calling any API when npm gives no clear answer', () => {
    for (const NPM_STATUS of ['503', '000']) {
      expect(run({ NPM_STATUS })).toMatchObject({ status: 1, apis: [] })
    }
  })
})
