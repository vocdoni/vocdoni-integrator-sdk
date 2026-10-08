import type {
  ApiErrorDataByCode,
  CensusGrowthQuote,
  PaymentRequiredData,
  SignRefusal,
  SignRefusalData,
} from '@vocdoni/api-types'
import { isResponseError, ResponseError } from 'up-fetch'

export class VocdoniApiError extends Error {
  status: number
  body: unknown
  /** Backend error code (the `code` field of the API error body), when present. */
  code?: number
  /** Backend error `data` (the `data` field of the API error body), when present. */
  data?: unknown
  /** The `Retry-After` header in ms, when the response carried a valid one (e.g. on 429/503). */
  retryAfterMs?: number
  /** The scheduled maintenance window the response announced, if any (see {@link MaintenanceWindow}). */
  maintenance?: MaintenanceWindow

  constructor(status: number, body: unknown, message: string, code?: number, data?: unknown) {
    super(message)
    this.name = 'VocdoniApiError'
    this.status = status
    this.body = body
    this.code = code
    this.data = data
  }
}

/**
 * A scheduled downtime of the chain behind the API. The backend announces it in the
 * `X-Maintenance-Window` header of every response until it ends; inside it, writes fail with
 * `ApiErrorCode.Maintenance` and queued jobs stay pending until `until`.
 */
export interface MaintenanceWindow {
  from: Date
  until: Date
}

/** The response header that announces a {@link MaintenanceWindow}. */
export const MAINTENANCE_HEADER = 'x-maintenance-window'

/** Parses an `X-Maintenance-Window` value, `<from>/<until>` in RFC 3339. */
export function parseMaintenanceWindow(value: string | null | undefined): MaintenanceWindow | undefined {
  const [from, until] = (value ?? '').split('/').map((t) => new Date(t))
  if (!from || !until || Number.isNaN(from.getTime()) || Number.isNaN(until.getTime())) return undefined
  return { from, until }
}

/** up-fetch's rejection error, carrying the headers that its default one drops. */
type RejectedResponseError = ResponseError & { retryAfter?: string | null; maintenance?: string | null }

/**
 * Builds the error of a rejected response as up-fetch's default `parseRejected` does, keeping the
 * `Retry-After` and `X-Maintenance-Window` headers for {@link handleError}.
 */
export async function parseRejected(res: Response): Promise<RejectedResponseError> {
  const data: unknown = await res
    .clone()
    .json()
    .catch(() => res.text())
    .then((d) => d || null)
  const err: RejectedResponseError = new ResponseError({
    message: `[${res.status}] ${res.statusText}`,
    status: res.status,
    data,
  })
  err.retryAfter = res.headers.get('retry-after')
  err.maintenance = res.headers.get(MAINTENANCE_HEADER)
  return err
}

/** Parses a `Retry-After` header, in seconds or as an HTTP date, into ms from now. */
export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : Math.max(at - Date.now(), 0)
}

/**
 * The vote relay refused a vote because the metadata hash on its envelope no
 * longer matches the election's: the ballot text changed after the voter read
 * it. Nothing was relayed, so the voter can retry after reloading the process
 * and re-rendering the ballot from the fresh read. Still a
 * {@link VocdoniApiError}, so code that only checks for that keeps working.
 * Prefer {@link isStaleMetadataError}, which also recognizes the chain's own
 * rejection reported through a vote job.
 */
export class StaleMetadataError extends VocdoniApiError {
  constructor(status: number, body: unknown, message: string, code?: number, data?: unknown) {
    super(status, body, message, code, data)
    this.name = 'StaleMetadataError'
  }
}

/**
 * API error code of `ErrVoteMetadataChanged` (HTTP 409): the vote relay found
 * an envelope `metadataHash` or `parentMetadataHash` that differs from the
 * stored one.
 */
export const VOTE_METADATA_CHANGED_CODE = 40908

export function handleError(err: unknown): never {
  if (isResponseError(err)) {
    const data = (err.data ?? undefined) as Record<string, unknown> | undefined
    // The SaaS API returns errors as `{ error, code }`; older shapes used `message`.
    const message =
      data && typeof data === 'object'
        ? String(data.error ?? data.message ?? err.message)
        : err.message
    const code =
      data && typeof data.code === 'number' ? (data.code as number) : undefined
    const errData = data && typeof data === 'object' ? data.data : undefined
    const apiErr = err.status === 409 && code === VOTE_METADATA_CHANGED_CODE
      ? new StaleMetadataError(err.status, err.data, message, code, errData)
      : new VocdoniApiError(err.status, err.data, message, code, errData)
    apiErr.retryAfterMs = parseRetryAfter((err as RejectedResponseError).retryAfter)
    apiErr.maintenance = parseMaintenanceWindow((err as RejectedResponseError).maintenance)
    throw apiErr
  }
  throw err
}

/** True when `err` is a {@link VocdoniApiError} carrying backend error `code`. */
export function isApiError<C extends number>(
  err: unknown,
  code: C,
): err is VocdoniApiError & {
  code: C
  data: C extends keyof ApiErrorDataByCode ? ApiErrorDataByCode[C] : unknown
} {
  return err instanceof VocdoniApiError && err.code === code
}

/** Tells the 40178 census-growth quote apart from the publish-time {@link PaymentRequiredData}. */
export function isCensusGrowthQuote(
  data: PaymentRequiredData | CensusGrowthQuote,
): data is CensusGrowthQuote {
  return 'dueCents' in data
}

/**
 * Why a sign request (`sign`, `sign-batch`, `blind-point`, `blind-sign`) was refused, read from
 * the error's `data`; `undefined` when it carries none (e.g. an older backend). Malformed ballot
 * entries are skipped and `ballots` is left out when none is well-formed; a missing `upstreamId` reads `''`.
 */
export function signRefusal(err: unknown): SignRefusalData | undefined {
  // Duck-typed too: a second copy of api-client in the bundle throws a VocdoniApiError of another class.
  const apiErr = err instanceof VocdoniApiError || (err instanceof Error && err.name === 'VocdoniApiError')
  const data = apiErr ? (err as { data?: unknown }).data : undefined
  if (typeof data !== 'object' || data === null) return undefined
  const { reason, ballots } = data as { reason?: unknown; ballots?: unknown }
  const out: SignRefusalData = {}
  if (typeof reason === 'string' && reason) out.reason = reason
  if (Array.isArray(ballots)) {
    const valid = ballots
      .filter(
        (b) =>
          typeof b === 'object' &&
          b !== null &&
          Number.isInteger(b.index) &&
          b.index >= 0 &&
          (b.upstreamId == null || typeof b.upstreamId === 'string') &&
          typeof b.reason === 'string' &&
          b.reason !== '',
      )
      .map((b): SignRefusal => ({ ...b, upstreamId: b.upstreamId ?? '' }))
    if (valid.length) out.ballots = valid
  }
  return out.reason === undefined && out.ballots === undefined ? undefined : out
}
