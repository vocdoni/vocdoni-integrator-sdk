// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { useCertAuth } from './use-cert-auth'

describe('useCertAuth on the server', () => {
  it('imports without a browser', () => {
    expect(typeof useCertAuth).toBe('function')
  })
})
