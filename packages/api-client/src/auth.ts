import type {
  AuthToken,
  MfaChallenge,
  MfaPasskeyVerifyRequest,
  MfaVerifyRequest,
  MfaVerifyResponse,
  OrganizationAddresses,
  PasskeyAssertionOptions,
  PasskeyLoginOptions,
  PasskeyLoginRequest,
  StepUpPasskeyOptions,
  StepUpPasskeyRequest,
  StepUpRequest,
} from '@vocdoni/api-types'
import type { UpFetch } from 'up-fetch'
import { handleError } from './errors'

export class AuthClient {
  constructor(private readonly fetch: UpFetch) {}

  /**
   * Log in a SaaS user with email + password → JWT. This is the normal-org auth
   * flow (a signed-up user driving the SDK under their own organization), not the
   * integrator API-key flow. Feed the returned `token` back as the client's
   * Bearer (`new VocdoniApiClient({ authToken })`) to authenticate later calls.
   *
   * An account with a second factor gets an {@link MfaChallenge} instead of a token: narrow with
   * `isMfaChallenge(res)` and redeem it with {@link verifyMfa} or the passkey calls.
   * API keys are not affected by MFA.
   */
  async login(email: string, password: string): Promise<AuthToken | MfaChallenge> {
    return this.fetch<AuthToken | MfaChallenge>('/auth/login', {
      method: 'POST',
      body: { email, password },
    }).catch(handleError)
  }

  /**
   * Re-issue the JWT. The API reads the user from the current Bearer token (there
   * is no separate refresh token), so the client must already be authenticated.
   */
  async refresh(): Promise<AuthToken> {
    return this.fetch<AuthToken>('/auth/refresh', { method: 'POST' }).catch(handleError)
  }

  /** List the blockchain addresses of the organizations the user belongs to. */
  async addresses(): Promise<OrganizationAddresses> {
    return this.fetch<OrganizationAddresses>('/auth/addresses').catch(handleError)
  }

  /** Redeem a sign-in challenge with an authenticator (`otp`) or recovery code. */
  async verifyMfa(body: MfaVerifyRequest): Promise<MfaVerifyResponse> {
    return this.fetch<MfaVerifyResponse>('/auth/mfa/verify', { method: 'POST', body }).catch(handleError)
  }

  /**
   * Passkey options for a sign-in challenge. The SDK does not run the WebAuthn ceremony: pass
   * `publicKey` to `navigator.credentials.get()` and feed the credential to {@link verifyMfaPasskey}.
   */
  async mfaPasskeyOptions(mfaToken: string): Promise<PasskeyAssertionOptions> {
    return this.fetch<PasskeyAssertionOptions>('/auth/mfa/passkey/options', {
      method: 'POST',
      body: { mfaToken },
    }).catch(handleError)
  }

  /** Redeem a sign-in challenge with the passkey credential (its JSON form) from the browser. */
  async verifyMfaPasskey(body: MfaPasskeyVerifyRequest): Promise<MfaVerifyResponse> {
    return this.fetch<MfaVerifyResponse>('/auth/mfa/passkey/verify', { method: 'POST', body }).catch(
      handleError,
    )
  }

  /** Options for a passwordless passkey sign-in; keep `ceremony` for {@link passkeyLogin}. */
  async passkeyOptions(): Promise<PasskeyLoginOptions> {
    return this.fetch<PasskeyLoginOptions>('/auth/passkey/options', { method: 'POST' }).catch(handleError)
  }

  /** Passwordless sign-in with the passkey credential (its JSON form) from the browser. */
  async passkeyLogin(body: PasskeyLoginRequest): Promise<AuthToken> {
    return this.fetch<AuthToken>('/auth/passkey/login', { method: 'POST', body }).catch(handleError)
  }

  /**
   * Raise the current session with a second factor after an `ApiErrorCode.StepUpRequired` (40194);
   * returns the new session to use as Bearer. Needs a JWT, not an API key.
   */
  async stepUp(body: StepUpRequest): Promise<MfaVerifyResponse> {
    return this.fetch<MfaVerifyResponse>('/auth/stepup', { method: 'POST', body }).catch(handleError)
  }

  /** Passkey options for a step-up; keep `stepUpToken` for {@link stepUpPasskey}. */
  async stepUpPasskeyOptions(): Promise<StepUpPasskeyOptions> {
    return this.fetch<StepUpPasskeyOptions>('/auth/stepup/passkey/options', { method: 'POST' }).catch(
      handleError,
    )
  }

  /** Step-up with the passkey credential (its JSON form) from the browser. */
  async stepUpPasskey(body: StepUpPasskeyRequest): Promise<MfaVerifyResponse> {
    return this.fetch<MfaVerifyResponse>('/auth/stepup/passkey/verify', { method: 'POST', body }).catch(
      handleError,
    )
  }
}
