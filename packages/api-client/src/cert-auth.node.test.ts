// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { inAppPlatform, readCertReturn, startCertAuth, unansweredCertAuth } from './index'

const PID = '0123456789abcdef01234567'

describe('certificate helpers without a window (SSR)', () => {
  it('read nothing, report no hint and no in-app browser', () => {
    expect(typeof window).toBe('undefined')
    expect(readCertReturn(PID)).toBeNull()
    expect(unansweredCertAuth(PID)).toBe(false)
    expect(inAppPlatform()).toBeNull()
  })

  it('reject starting a login, since there is nowhere to keep the flow', async () => {
    await expect(
      startCertAuth({ gatewayUrl: 'https://g.test', processId: PID, returnUrl: 'https://a.test' })
    ).rejects.toThrow('startCertAuth needs sessionStorage')
  })
})
