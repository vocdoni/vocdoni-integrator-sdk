import type {
  AuthToken,
  MfaActivationResponse,
  PasskeyRegisterRequest,
  PasskeyRegistrationOptions,
  RecoveryCodesResponse,
  TotpConfirmRequest,
  TotpEnrollResponse,
} from '@vocdoni/api-types'
import type { UpFetch } from 'up-fetch'
import { handleError } from './errors'
import { path } from './path'

/**
 * The signed-in user's second factors (`/users/me/mfa`). Every call needs a JWT and, when the
 * session is not recent, fails with `ApiErrorCode.StepUpRequired`: call `auth.stepUp` and retry.
 * Calls that change the factors return the reissued session: switch the client to its token.
 */
export class MfaClient {
  constructor(private readonly fetch: UpFetch) {}

  /** Start a TOTP enrollment; the secret is shown only in this response. */
  async enrollTotp(): Promise<TotpEnrollResponse> {
    return this.fetch<TotpEnrollResponse>('/users/me/mfa/totp', { method: 'POST' }).catch(handleError)
  }

  /** Activate the pending TOTP secret; the first factor also returns recovery codes. */
  async confirmTotp(body: TotpConfirmRequest): Promise<MfaActivationResponse> {
    return this.fetch<MfaActivationResponse>('/users/me/mfa/totp/confirm', { method: 'POST', body }).catch(
      handleError,
    )
  }

  /** Remove the TOTP factor. */
  async removeTotp(): Promise<AuthToken> {
    return this.fetch<AuthToken>('/users/me/mfa/totp', { method: 'DELETE' }).catch(handleError)
  }

  /** Replace the recovery codes; every previous code stops working. */
  async regenerateRecoveryCodes(): Promise<RecoveryCodesResponse> {
    return this.fetch<RecoveryCodesResponse>('/users/me/mfa/recovery-codes', { method: 'POST' }).catch(
      handleError,
    )
  }

  /**
   * Options to register a passkey. The SDK does not run the WebAuthn ceremony: pass `publicKey`
   * to `navigator.credentials.create()` and feed the credential to {@link registerPasskey}.
   */
  async passkeyOptions(): Promise<PasskeyRegistrationOptions> {
    return this.fetch<PasskeyRegistrationOptions>('/users/me/mfa/passkeys/options', {
      method: 'POST',
    }).catch(handleError)
  }

  /** Register the passkey credential (its JSON form) the browser created. */
  async registerPasskey(body: PasskeyRegisterRequest): Promise<MfaActivationResponse> {
    return this.fetch<MfaActivationResponse>('/users/me/mfa/passkeys', { method: 'POST', body }).catch(
      handleError,
    )
  }

  /** Remove a passkey by its credential id (base64url). */
  async removePasskey(id: string): Promise<AuthToken> {
    return this.fetch<AuthToken>(path`/users/me/mfa/passkeys/${id}`, { method: 'DELETE' }).catch(handleError)
  }
}
