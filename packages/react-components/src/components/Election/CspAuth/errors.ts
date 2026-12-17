import { VocdoniApiError } from '@vocdoni/api-client'

export type CspAuthTranslate = (key: string, substitutions?: Record<string, unknown>) => string

/** The request that failed: step 0 (identify), step 1 (the one-time code) or a resend. */
export type CspAuthErrorStep = 'identify' | 'code' | 'resend'

/** A refusal `translateCspAuthError` recognised: its message is already worded for the voter. */
export class CspAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CspAuthError'
  }
}

/** A send refused for its wait (40103); `coolDownMs` is the wait the server reported, 0 if none. */
export class CspCooldownError extends CspAuthError {
  coolDownMs: number

  constructor(message: string, coolDownMs: number) {
    super(message)
    this.name = 'CspCooldownError'
    this.coolDownMs = coolDownMs
  }
}

// Seconds until a rate-limited voter may retry, from the 40017 body's `data.retryAfter`.
const retryAfterSeconds = (body: unknown): number | undefined => {
  if (typeof body !== 'object' || body === null || !('data' in body)) return undefined
  const { data } = body
  if (typeof data !== 'object' || data === null || !('retryAfter' in data)) return undefined
  const { retryAfter } = data
  return typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter : undefined
}

// Milliseconds remaining in the resend cooldown, from the 40103 body's `data.coolDownTime`.
const coolDownMsFromBody = (body: unknown): number | undefined => {
  if (typeof body !== 'object' || body === null || !('data' in body)) return undefined
  const { data } = body
  if (typeof data !== 'object' || data === null || !('coolDownTime' in data)) return undefined
  const { coolDownTime } = data
  return typeof coolDownTime === 'number' && coolDownTime > 0 ? coolDownTime : undefined
}

// Maps the SaaS CSP auth error codes to voter-facing messages. Any other failure keeps its own message.
export const translateCspAuthError = (
  error: unknown,
  t: CspAuthTranslate,
  { step, hasPassword }: { step: CspAuthErrorStep; hasPassword: boolean }
): Error => {
  if (error instanceof VocdoniApiError) {
    switch (error.code) {
      // 40802 covers both an unknown participant and a contact mismatch; older backends send 40029.
      case 40029:
      case 40802:
        // A wrong password answers like an unknown participant, so with a password the message
        // must not single out either.
        return new CspAuthError(
          hasPassword ? t('csp.errors.credentials_or_password_incorrect') : t('csp.errors.participant_not_found')
        )
      // The code step's own refusals: a wrong code may be retried in place; a locked or expired one needs a
      // new code, which only starting over gives (a resend of it answers 40106 too).
      case 40104:
        if (step === 'code') return new CspAuthError(t('csp.errors.code_wrong'))
        break
      case 40105:
        if (step === 'code') return new CspAuthError(t('csp.errors.code_locked'))
        break
      case 40106:
        if (step === 'code' || step === 'resend') return new CspAuthError(t('csp.errors.resend_expired'))
        break
      case 40107:
        if (step === 'code') return new CspAuthError(t('csp.errors.code_superseded'))
        break
      // Backends before the codes above answer a wrong, expired or locked code with 40001.
      case 40001:
        if (step === 'code') return new CspAuthError(t('csp.errors.code_rejected'))
        if (step === 'resend') return new CspAuthError(t('csp.errors.resend_expired'))
        // On the identify step this is a backend storage or notification failure.
        if (step === 'identify') return new CspAuthError(t('csp.errors.identify_unavailable'))
        break
      case 40005:
        // Required auth data is missing: the identify step only.
        if (step === 'identify') return new CspAuthError(t('csp.errors.missing_data'))
        break
      case 40017: {
        const retryAfter = retryAfterSeconds(error.body)
        // A resend without a retryAfter has spent the code's resends: the code itself still works.
        if (retryAfter === undefined) {
          return new CspAuthError(t(step === 'resend' ? 'csp.errors.resend_limit' : 'csp.errors.too_many_attempts'))
        }
        if (retryAfter < 3600) {
          const count = Math.max(1, Math.ceil(retryAfter / 60))
          return new CspAuthError(t('csp.errors.too_many_attempts_minutes', { count }))
        }
        return new CspAuthError(t('csp.errors.too_many_attempts_hours', { count: Math.ceil(retryAfter / 3600) }))
      }
      case 40103: {
        const ms = coolDownMsFromBody(error.body)
        if (ms === undefined) return new CspCooldownError(t('csp.errors.requests_on_cooldown'), 0)
        return new CspCooldownError(t('csp.errors.requests_on_cooldown_seconds', { count: Math.ceil(ms / 1000) }), ms)
      }
      case 40801:
        return new CspAuthError(t('csp.errors.zero_voting_weight'))
    }
  }

  return error instanceof Error ? error : new Error(String(error))
}
