import type { DeprecationNotice } from '@vocdoni/api-types'

function validDate(value: string | number): Date | undefined {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

// The first link with `deprecation` among its rel values; a comma ends a link only outside quotes.
const DEPRECATION_LINK =
  /<([^>]*)>(?:"[^"]*"|[^",])*?;\s*rel=(?:"(?:[^"]*\s)?deprecation(?:\s[^"]*)?"|deprecation(?![^\s;,]))/i

/** Reads the `Deprecation` (RFC 9745), `Sunset` (RFC 8594) and `Link` headers; `undefined` without the first. */
export function parseDeprecation(headers: Headers): DeprecationNotice | undefined {
  const deprecation = headers.get('deprecation')
  if (deprecation === null) return undefined
  const notice: DeprecationNotice = {}
  const seconds = /^@(-?\d+)/.exec(deprecation)?.[1]
  const since = seconds === undefined ? undefined : validDate(Number(seconds) * 1000)
  const sunset = validDate(headers.get('sunset') ?? '')
  const link = DEPRECATION_LINK.exec(headers.get('link') ?? '')?.[1]
  if (since) notice.since = since
  if (sunset) notice.sunset = sunset
  if (link) notice.link = link
  return notice
}

/** The default `onDeprecation`. */
export function warnDeprecation({ sunset, link }: DeprecationNotice): void {
  const until = sunset ? ` and may stop working after ${sunset.toISOString().slice(0, 10)}` : ''
  console.warn(`[vocdoni] This app uses something the API has deprecated${until}.${link ? ` See ${link}` : ''}`)
}
