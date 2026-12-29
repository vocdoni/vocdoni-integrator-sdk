import { PROCESS_CERT_ERRORS, RETRYABLE_CERT_ERRORS, STICKY_CERT_ERRORS } from '@vocdoni/api-client'
import { describe, expect, it } from 'vitest'
import enReactComponents from '../../../i18n/locales/en/react-components.json'
import { certErrorMessageKey } from './messages'

const errorKeys = (enReactComponents.csp.cert.errors as Record<string, string>)

describe('certErrorMessageKey', () => {
  it.each([...STICKY_CERT_ERRORS, ...PROCESS_CERT_ERRORS, ...RETRYABLE_CERT_ERRORS])(
    'maps %s to a message in the en locale',
    (code) => {
      const key = certErrorMessageKey(code)
      expect(key.startsWith('csp.cert.errors.')).toBe(true)
      expect(errorKeys).toHaveProperty(key.slice('csp.cert.errors.'.length))
    },
  )

  it('maps an unknown code to the generic message', () => {
    expect(certErrorMessageKey('something_new')).toBe('csp.cert.errors.generic')
  })
})
