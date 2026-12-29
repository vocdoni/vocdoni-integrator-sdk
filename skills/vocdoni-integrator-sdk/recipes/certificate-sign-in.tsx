/**
 * Certificate sign-in — a headless voter login for a certificate census
 * (`census.certAuth === true`), where the voter identifies with a digital
 * certificate instead of typing census fields.
 *
 * The certificate never reaches your page. The voter leaves for the Vocdoni
 * certificate gateway, picks a certificate there, and comes back to the voting
 * page with a single-use code in the URL fragment. `useCertAuth` runs the whole
 * round trip and reports where the voter is in `status`:
 *
 *   idle       → offer start()
 *   starting   → the page is leaving for the gateway
 *   redeeming  → the returned code is being exchanged (automatic without 2FA; with 2FA, after the contact)
 *   contact    → 2FA census: ask the email or phone, then redeem({ email | phone });
 *                with `error` set, the last redeem failed and can be tried again
 *   challenge  → the 2FA code was sent: useElectionAuth().auth1(code)
 *   error      → see `error`; `error.canRetry` says whether start() again can help
 *   connected  → the voter can vote
 *   disabled   → the election is not loaded, or its census has no certificate auth
 *
 * What the gateway requires of your app:
 *   - your origin is on the gateway's allowlist;
 *   - the voting page lives at `/processes/<processId>`, optionally under a
 *     language prefix (`/ca/processes/<processId>`), and is returned to without
 *     a query. `returnUrl` defaults to the current page without query or fragment.
 *     A relative `returnUrl` is resolved against the page.
 *
 * Render this under an `ElectionProvider`, with one certificate process per page.
 * For a ready-made UI use `<CertAuth gatewayUrl=… />` from `@vocdoni/react-components`.
 *
 * Prerequisites:
 *   pnpm add @vocdoni/react-providers @vocdoni/api-client @vocdoni/api-types @vocdoni/api-voting @tanstack/react-query
 */

import { useCertAuth, useElectionAuth } from '@vocdoni/react-providers'
import { useState, type FormEvent } from 'react'

// The base origin of the certificate gateway, e.g. from your app's environment.
const GATEWAY_URL = 'https://<certificate-gateway-host>'

export function CertificateSignIn() {
  const cert = useCertAuth({ gatewayUrl: GATEWAY_URL, language: 'en' })
  const { auth1, resend, clear } = useElectionAuth()
  const [contact, setContact] = useState('')
  const [code, setCode] = useState('')
  const [codeError, setCodeError] = useState<string>()

  // 2FA census: the gateway's code is redeemed together with the voter's contact.
  // A null result means the redeem failed. `status` is then 'error', or still 'contact' with
  // `cert.error` set when the code was kept (too many attempts, a wrong contact format…).
  const sendContact = async (event: FormEvent) => {
    event.preventDefault()
    const value = contact.trim()
    await cert.redeem(value.includes('@') ? { email: value } : { phone: value })
  }

  const confirmCode = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await auth1(code)
    } catch {
      setCodeError('That code is not valid or has expired.')
    }
  }

  switch (cert.status) {
    case 'disabled':
      return null

    case 'connected':
      return <button onClick={clear}>Log out</button>

    case 'starting':
    case 'redeeming':
      return <p role='status'>One moment…</p>

    case 'contact':
      return (
        <form onSubmit={sendContact}>
          <label>
            Email or phone registered in the census
            <input value={contact} onChange={(e) => setContact(e.target.value)} required />
          </label>
          {cert.error && <p role='alert'>Could not send the code ({cert.error.code}). Check the contact and try again.</p>}
          <button type='submit'>Send me a code</button>
        </form>
      )

    // Kept in memory only: after a reload the status is 'idle' and the voter starts again.
    case 'challenge':
      return (
        <form onSubmit={confirmCode}>
          <label>
            Verification code
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode='numeric' required />
          </label>
          {codeError && <p role='alert'>{codeError}</p>}
          <button type='submit'>Verify</button>
          <button type='button' onClick={() => void resend(cert.contact).catch(() => setCodeError('Could not resend the code.'))}>
            Resend code
          </button>
        </form>
      )

    case 'error': {
      // `source` says where it failed, `code` what; map them to your own copy.
      // A gateway code also has a `kind` ('sticky' | 'process' | 'retryable' | 'unknown').
      const { source, code: errorCode, ref, canRetry } = cert.error!
      return (
        <div role='alert'>
          <p>
            Certificate sign-in failed ({source}: {errorCode}).
          </p>
          {ref && <p>Support reference: {ref}</p>}
          {canRetry && <button onClick={() => void cert.start()}>Try again</button>}
        </div>
      )
    }

    case 'idle':
      if (!cert.available) return <p>Certificate sign-in is not configured.</p>
      // An in-app browser (WhatsApp, Instagram…) cannot present a certificate: send the voter to a real one.
      if (cert.inApp) {
        return (
          <p>
            Open this page in your browser to sign in: {cert.pageUrl}{' '}
            {cert.androidIntentUrl && <a href={cert.androidIntentUrl}>Open in your browser</a>}
          </p>
        )
      }
      return (
        <>
          {cert.unanswered && <p>The certificate page didn't load? Try another network or device.</p>}
          {/* `ready` is false on the server and until the browser was read after hydration. */}
          <button onClick={() => void cert.start()} disabled={!cert.ready}>
            Sign in with a digital certificate
          </button>
        </>
      )
  }
}
