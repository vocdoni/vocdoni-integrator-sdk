/**
 * Where a certificate can't be used from this page, from the browser's user agent. Only `in-app`
 * needs another browser; the other kinds are informational until confirmed on real devices.
 */
export type CertificateBrowser =
  | { kind: 'supported' }
  | { kind: 'in-app'; platform: 'android' | 'ios' | 'other' }
  | { kind: 'ios-other-browser' }
  | { kind: 'old-firefox-android' }

export type BrowserEnv = { userAgent: string; maxTouchPoints: number; hasTelegram: boolean; uaPlatform?: string }

const IN_APP =
  /FBAN|FBAV|FB_IAB|Instagram|Barcelona|LinkedInApp|Snapchat|musical_ly|Bytedance|Twitter|Line\/|MicroMessenger|\bWAiOS\/|\bWA4A\/|GSA\/|Reddit\//

export const detectCertificateBrowser = ({
  userAgent: ua,
  maxTouchPoints,
  hasTelegram,
  uaPlatform,
}: BrowserEnv): CertificateBrowser => {
  const ipados = /Macintosh/.test(ua) && maxTouchPoints > 1
  const ios = /iPhone|iPod|iPad/.test(ua) || ipados
  const android = /Android/.test(ua) || uaPlatform === 'Android'
  const inApp = IN_APP.test(ua) || hasTelegram || (android && /; wv\)/.test(ua)) || (ios && !/Safari\//.test(ua))
  if (inApp) return { kind: 'in-app', platform: android ? 'android' : ios ? 'ios' : 'other' }
  if (ios && /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|Ddg\//.test(ua)) return { kind: 'ios-other-browser' }
  const firefox = android ? /Firefox\/(\d+)/.exec(ua) : null
  if (firefox && Number(firefox[1]) < 138) return { kind: 'old-firefox-android' }
  return { kind: 'supported' }
}

/** The browser globals this module reads, typed here so the SDK builds without the DOM lib. */
type BrowserGlobals = {
  window?: { location: { href: string } }
  navigator?: { userAgent: string; maxTouchPoints?: number; userAgentData?: { platform?: string } }
}

const browserGlobals = () => globalThis as BrowserGlobals

/** The platform of an in-app browser (WhatsApp, Instagram, Gmail…), which can't present a certificate. */
export const inAppPlatform = (): 'android' | 'ios' | 'other' | null => {
  const { window: win, navigator: nav } = browserGlobals()
  if (!win || !nav) return null
  const browser = detectCertificateBrowser({
    userAgent: nav.userAgent,
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    hasTelegram: 'TelegramWebview' in win || 'TelegramWebviewProxy' in win,
    uaPlatform: nav.userAgentData?.platform,
  })
  return browser.kind === 'in-app' ? browser.platform : null
}

/** Opens the page in the default browser (or asks which one): no package, so Android chooses. */
export const androidIntentUrl = (pageUrl = browserGlobals().window?.location.href): string => {
  if (!pageUrl) throw new Error('androidIntentUrl needs a page URL outside the browser')
  const url = new URL(pageUrl)
  return `intent://${url.host}${url.pathname}#Intent;scheme=https;end`
}
