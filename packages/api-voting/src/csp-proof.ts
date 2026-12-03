import type { CspProofType } from '@vocdoni/api-types'
import { ProofCA_Type } from '@vocdoni/proto/vochain'
import { strip0x } from './hex'

/**
 * The certificate of the key that blind-signed an `OFF_CHAIN_CA_V3_BLIND`
 * ballot, as the CSP returns it (hex). It goes in `ProofCA.weightCertificate`.
 */
export interface WeightCertificate {
  /** Compressed public key (33 bytes) that blind-signed the ballot. */
  weightKey: string
  /** 65-byte signature of the weight key by the election's census root key. */
  signature: string
}

/**
 * The full result of a single CSP signature, as returned by the sign
 * endpoints. `proofType` names how the signature must be spent; for an
 * `ECDSA_BLIND` election the weight certificate accompanies it. A result
 * without `signature` throws when a vote is built from it; one without
 * `proofType` comes from a SaaS that predates it (see {@link cspProofOptions}).
 */
export interface CspSignatureResult {
  /** Hex CSP signature (65 bytes plain, 96 bytes blind). */
  signature?: string
  /** Hex-encoded census weight the CSP signed with, if any. */
  weight?: string
  /** Proof type the CSP named — determines how the vote is built. Absent on a SaaS that predates it. */
  proofType?: CspProofType
  /**
   * Hex compressed public key (33 bytes) that blind-signed the ballot, on an
   * `ECDSA_BLIND` election.
   */
  weightKey?: string
  /**
   * Hex 65-byte certificate of `weightKey` for this election and weight,
   * on an `ECDSA_BLIND` election.
   */
  weightCertificate?: string
}

/** The proof options of {@link buildVoteTransaction} a CSP result determines. */
export interface CspProofOptions {
  proofType: ProofCA_Type
  weightCertificate?: WeightCertificate
}

const PROOF_TYPES: Record<CspProofType, ProofCA_Type> = {
  ECDSA: ProofCA_Type.ECDSA,
  ECDSA_PIDSALTED: ProofCA_Type.ECDSA_PIDSALTED,
  ECDSA_BLIND: ProofCA_Type.ECDSA_BLIND,
  ECDSA_BLIND_PIDSALTED: ProofCA_Type.ECDSA_BLIND_PIDSALTED,
}

/**
 * The proof type, and for `ECDSA_BLIND` the weight certificate, to build a
 * vote with from one CSP signature result.
 *
 * The CSP names the proof type of every signature — it depends on the census
 * origin of each question's election. A result with no proof type and no weight
 * certificate comes from a SaaS that only publishes legacy elections, so its
 * signature length picks the legacy type. An unknown proof type, or an
 * `ECDSA_BLIND` result without its certificate, throws: either would build a
 * vote the chain rejects.
 */
export function cspProofOptions(result: CspSignatureResult): CspProofOptions {
  if (!result.proofType) {
    return { proofType: legacyProofType(result) }
  }
  if (!Object.hasOwn(PROOF_TYPES, result.proofType)) {
    throw new Error(`Unknown CSP proof type ${result.proofType}`)
  }
  const proofType = PROOF_TYPES[result.proofType]
  if (proofType !== ProofCA_Type.ECDSA_BLIND) {
    if (result.weightKey || result.weightCertificate) {
      throw new Error(`The CSP returned a weight certificate with a ${result.proofType} signature`)
    }
    return { proofType }
  }
  if (!result.weightKey || !result.weightCertificate) {
    throw new Error('The CSP returned an ECDSA_BLIND signature without its weight certificate')
  }
  return { proofType, weightCertificate: { weightKey: result.weightKey, signature: result.weightCertificate } }
}

const PLAIN_SIGNATURE_HEX_LENGTH = 65 * 2
const BLIND_SIGNATURE_HEX_LENGTH = 96 * 2

// A SaaS that predates proofType signs only OFF_CHAIN_CA (65-byte signatures)
// and OFF_CHAIN_CA_V2 (96-byte blind signatures) elections.
function legacyProofType(result: CspSignatureResult): ProofCA_Type {
  if (result.weightKey || result.weightCertificate) {
    throw new Error('The CSP returned a weight certificate without a proof type')
  }
  switch (strip0x(result.signature ?? '').length) {
    case PLAIN_SIGNATURE_HEX_LENGTH:
      return ProofCA_Type.ECDSA_PIDSALTED
    case BLIND_SIGNATURE_HEX_LENGTH:
      return ProofCA_Type.ECDSA_BLIND_PIDSALTED
    default:
      throw new Error('The CSP sign result has no proof type, and its signature length matches no legacy proof type')
  }
}
