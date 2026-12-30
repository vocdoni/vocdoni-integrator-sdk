import type { ApiClientConfig, InfoResponse, PricingParams, ProcessPriceResponse } from '@vocdoni/api-types'
import { isJsonifiable, up } from 'up-fetch'
import type { UpFetch } from 'up-fetch'
import { version } from '../package.json'
import { AuthClient } from './auth'
import { parseDeprecation, warnDeprecation } from './deprecation'
import { ElectionsClient } from './elections'
import { handleError, parseRejected } from './errors'
import { JobsClient } from './jobs'
import { networkFromChainId, type VocdoniNetwork } from './networks'
import { OrganizationsClient } from './organizations'

/** Resolve a static value or sync/async getter on each request. */
async function resolveConfigValue(
  value: ApiClientConfig['authToken'] | ApiClientConfig['lang'],
): Promise<string | null | undefined> {
  if (typeof value === 'function') {
    return value()
  }
  return value
}

/** Where CORS applies: pages and workers. React Native has a `window` but no `document`; Cloudflare Workers count too. */
const inBrowser = () => 'document' in globalThis || 'WorkerGlobalScope' in globalThis

export class VocdoniApiClient {
  /** The whole `/processes` resource: reads, authoring, voter CSP, vote relay. */
  readonly elections: ElectionsClient
  /**
   * @deprecated Alias of {@link elections} — the very same instance, so every
   * call keeps working. Removed in the next major version.
   */
  readonly processes: ElectionsClient
  readonly organizations: OrganizationsClient
  readonly auth: AuthClient
  readonly jobs: JobsClient
  private readonly fetch: UpFetch
  private readonly config: ApiClientConfig
  /** Deprecations already reported, by link. */
  private readonly reported = new Set<string>()

  constructor(config: ApiClientConfig) {
    // Snapshot fields so setters don't mutate the caller's config.
    // Explicit reads preserve inherited and non-enumerable settings.
    this.config = {
      apiUrl: config.apiUrl,
      authToken: config.authToken,
      lang: config.lang,
      clientHeader: config.clientHeader,
      onDeprecation: config.onDeprecation,
    }

    const fetcher = up(fetch, async (_input, options) => {
      const [token, lang] = await Promise.all([
        resolveConfigValue(this.config.authToken),
        // Locale lookup failures omit lang; token failures must reject the request.
        resolveConfigValue(this.config.lang).catch(() => undefined),
      ])
      const headers: Record<string, string> = {}
      if (token) headers.Authorization = `Bearer ${token}`
      // A custom header makes a browser send a preflight per URL. Only requests that need one
      // anyway carry it, so the public reads voters poll stay a single round trip.
      if (this.config.clientHeader !== false && (token || isJsonifiable(options.body) || !inBrowser())) {
        headers['X-Vocdoni-Client'] = `api-client/${version}`
      }
      return {
        baseUrl: this.config.apiUrl,
        headers,
        // Per-call params override this default; an empty lang sends nothing.
        params: lang ? { lang } : undefined,
        // up-fetch calls it without a response when the network failed.
        onResponse: (res?: Response) => this.reportDeprecation(res),
        parseResponse: async (res) => {
          if (res.status === 204) return undefined as never
          const text = await res.text()
          // Write endpoints (process update/delete, status changes) answer a
          // bare 200 with a "\n" body — treat any blank body as empty, not JSON.
          if (!text.trim()) return undefined as never
          return JSON.parse(text)
        },
        parseRejected,
      }
    })

    this.fetch = fetcher
    this.elections = new ElectionsClient(fetcher)
    this.processes = this.elections // deprecated alias, not a second client
    this.organizations = new OrganizationsClient(fetcher)
    this.auth = new AuthClient(fetcher)
    this.jobs = new JobsClient(fetcher)
  }

  /**
   * Public service info via `GET /info` — no API key needed.
   *
   * `chainId` here is the service's CURRENT Vochain chain id — NOT
   * necessarily the chain id a given process's votes must sign against: a
   * process published before a chain migration signs against its own, older
   * chain id. Always prefer the process's own `chainId` from the (public)
   * `elections.get()` read.
   */
  async info(): Promise<InfoResponse> {
    return this.fetch<InfoResponse>('/info').catch(handleError)
  }

  /**
   * The network of the service's current chain (see {@link info}), so apps need not
   * configure it apart from the API URL. A process may sit on an older chain after a
   * migration: for links about one process, use `networkFromChainId(process.chainId)`.
   */
  async network(): Promise<VocdoniNetwork | undefined> {
    return networkFromChainId((await this.info()).chainId)
  }

  /**
   * Public price calculator via `GET /pricing`, no auth. Branding and customUrl are priced as
   * requested, since there is no org context here.
   */
  async pricing(params: PricingParams): Promise<ProcessPriceResponse> {
    return this.fetch<ProcessPriceResponse>('/pricing', { params }).catch(handleError)
  }

  /**
   * Set the Bearer token for subsequent requests (string or sync/async getter).
   * Omit or pass undefined to clear it. Getter failures reject the request.
   */
  setAuthToken(authToken?: ApiClientConfig['authToken']): void {
    this.config.authToken = authToken
  }

  /**
   * Set lang for subsequent requests (string or sync/async getter).
   * Omit or pass undefined to use the backend fallback; in-flight requests are unchanged.
   */
  setLang(lang?: ApiClientConfig['lang']): void {
    this.config.lang = lang
  }

  private reportDeprecation(res?: Response): void {
    // A stubbed fetch may answer without real headers.
    const notice = typeof res?.headers?.get === 'function' ? parseDeprecation(res.headers) : undefined
    if (!notice) return
    const key = notice.link ?? JSON.stringify(notice)
    if (this.reported.has(key)) return
    this.reported.add(key)
    // The app's handler may throw or reject; neither may reach the request.
    void (async () => (this.config.onDeprecation ?? warnDeprecation)(notice))().catch(() => {})
  }
}
