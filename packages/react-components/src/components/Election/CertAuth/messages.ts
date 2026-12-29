// The i18n key of a gateway or backend error code's message. Codes the SDK does not know get the generic one.
export const certErrorMessageKey = (code: string): string => {
  switch (code) {
    case 'no_certificate':
    case 'not_in_census':
    case 'zero_weight':
    case 'unsupported_profile':
    case 'invalid_chain':
    case 'unsupported_purpose':
    case 'weak_algorithm':
    case 'test_certificate':
    case 'identity_invalid':
    case 'identity_unsupported_document':
    case 'revocation_unknown':
    case 'expired':
    case 'not_yet_valid':
    case 'revoked':
    case 'mismatch':
    case 'backend_unavailable':
    case 'rate_limited':
      return `csp.cert.errors.${code}`
    case 'provider_mismatch':
    case 'untrusted_issuer':
      return 'csp.cert.errors.unsupported_certificate'
    case 'revocation_unavailable':
    case 'internal':
      return 'csp.cert.errors.check_unavailable'
    case 'process_not_open':
    case 'not_cert_census':
    case 'anonymous_unavailable':
      return 'csp.cert.errors.process_unavailable'
    default:
      return 'csp.cert.errors.generic'
  }
}
