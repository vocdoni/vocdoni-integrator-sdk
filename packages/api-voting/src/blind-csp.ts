import type {
  BlindPointRequest,
  BlindPointResponse,
  BlindSignRequest,
  BlindSignResponse,
  CspProofType,
  SignFailureCode,
} from '@vocdoni/api-types'

/** All proof types buildVoteTransaction can spend; send this in every sign request. */
export const CSP_PROOF_TYPES: readonly CspProofType[] = ['ECDSA', 'ECDSA_PIDSALTED', 'ECDSA_BLIND', 'ECDSA_BLIND_PIDSALTED'] as const
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/abstract/utils'
import {
  blind,
  blindMessageFromBundle,
  decompressBlindPoint,
  serializeBlindSignature,
  unblind,
  type BlindUserSecret,
} from './blind-secp256k1'
import { fromHex, toHex } from './hex'
import { encodeCaBundle } from './vote-transaction'

/**
 * The slice of `@vocdoni/api-client`'s client the blind flow needs. The full
 * `VocdoniApiClient` satisfies it structurally, mirroring
 * {@link VoteApiClient} — api-voting never imports api-client.
 */
export interface BlindCspEndpoints {
  blindPoint(processId: string, body: BlindPointRequest): Promise<BlindPointResponse>
  blindSign(processId: string, body: BlindSignRequest): Promise<BlindSignResponse>
}

/**
 * Either key satisfies it: `elections`, or the pre-merge `processes` name kept
 * for hand-rolled clients and removed in the next major version.
 *
 * The counter-key is deliberately `unknown`: on an api-client 2.x instance
 * `elections` is the pre-merge admin client, which has neither blind method,
 * and typing it as {@link BlindCspEndpoints} would reject that whole client.
 */
export type BlindCspApiClient =
  | { elections: BlindCspEndpoints; processes?: unknown }
  | { processes: BlindCspEndpoints; elections?: unknown }

/**
 * Resolve the CSP endpoints by capability rather than by key name: on an
 * api-client 2.x client BOTH keys exist, but only `processes` carries the
 * blind methods — picking `elections` there would throw "not a function".
 */
function cspEndpoints(client: BlindCspApiClient): BlindCspEndpoints {
  const asEndpoints = (value: unknown): BlindCspEndpoints | undefined => {
    const candidate = value as Partial<BlindCspEndpoints> | undefined
    return typeof candidate?.blindPoint === 'function' && typeof candidate?.blindSign === 'function'
      ? (candidate as BlindCspEndpoints)
      : undefined
  }
  const keyed = client as { elections?: unknown; processes?: unknown }
  const endpoints = asEndpoints(keyed.elections) ?? asEndpoints(keyed.processes)
  if (!endpoints) {
    throw new Error(
      'BlindCspApiClient must expose `elections` (or the deprecated `processes`) with blindPoint/blindSign',
    )
  }
  return endpoints
}

/** One question to be blind-signed. */
export interface BlindCspBallot {
  /** Vochain election id of the question (hex) — the bundle's process id. */
  upstreamId: string
  /** Ephemeral address (hex) that will cast this question's vote. */
  address: string
}

export interface SignBlindCspBallotsOptions {
  /** Process id (the Mongo id these endpoints are scoped by), not the election id. */
  processId: string
  /** Verified CSP auth token for the process. */
  authToken: string
  /** One entry per question to vote, each with its own ephemeral address. */
  ballots: BlindCspBallot[]
  client: BlindCspApiClient
}

/**
 * One question's outcome. Branch on `signature`: exactly one of `signature`
 * and `code` is set. On success, `weight` is always present, and so is
 * `proofType` on a SaaS that names it; `weightKey` and `weightCertificate`
 * accompany an `ECDSA_BLIND` signature. A success passes as is as `csp` to
 * `buildVoteTransaction`.
 */
export interface BlindCspResult {
  upstreamId: string
  /** Unblinded 96-byte blind signature (hex), on success. */
  signature?: string
  /** Weight the CSP authorized — pass back unchanged; it is hashed into the key salt. */
  weight?: string
  /**
   * Proof type the CSP named for the signature: `ECDSA_BLIND` on an
   * `OFF_CHAIN_CA_V3_BLIND` election, `ECDSA_BLIND_PIDSALTED` on a legacy one.
   */
  proofType?: CspProofType
  /** Hex weight key, on an `ECDSA_BLIND` success. */
  weightKey?: string
  /** Hex certificate of `weightKey`, on an `ECDSA_BLIND` success. */
  weightCertificate?: string
  code?: SignFailureCode
  error?: string
}

/**
 * Obtains an anonymous (blind) CSP signature per question, for a process whose
 * census is `anonymous`.
 *
 * Two rounds: the CSP issues a blind point per election, the client blinds the
 * CA bundle it will later put on chain, the CSP signs bytes it cannot read, the
 * client unblinds. On success, pass the result directly as `csp` to
 * `buildVoteTransaction` after checking `result.signature`.
 *
 * The blinding factors never leave this function, which is the whole point: the
 * CSP cannot link the authorization it granted to the ballot that appears on
 * chain.
 *
 * Failures are per question, reported inline with a stable `code`; the batch
 * itself only rejects on a bad auth token.
 *
 * On retry: round 1 is idempotent (same election, same point), and a question
 * this call reported as failed *before* round 2 — no point, no weight, a point
 * that would not decode — never consumed anything, so it is safe to ask again.
 * A question that came back signed is not: its nonce is spent, and a rerun
 * blinds under a fresh secret, so the earlier signature is the only usable one.
 * If the round-2 response is lost in flight the outcome is simply unknown —
 * check the voter state rather than re-signing blind.
 */
export async function signBlindCspBallots(opts: SignBlindCspBallotsOptions): Promise<BlindCspResult[]> {
  const { processId, authToken, ballots, client } = opts
  if (ballots.length === 0) return []
  const csp = cspEndpoints(client)

  const { points } = await csp.blindPoint(processId, {
    authToken,
    electionIds: ballots.map((b) => b.upstreamId),
    proofTypes: [...CSP_PROOF_TYPES],
  })
  const pointsById = new Map(points.map((p) => [p.upstreamId, p]))

  const results = new Map<string, BlindCspResult>()
  const secrets = new Map<string, BlindUserSecret>()
  const toSign: { upstreamId: string; blindedMessage: string }[] = []

  for (const ballot of ballots) {
    const point = pointsById.get(ballot.upstreamId)
    // A point without a weight is as unusable as no point at all: the weight is
    // hashed into the salt of the key the chain verifies against, so signing
    // without it would spend the nonce on a proof that can never verify.
    if (!point?.tokenR || !point.weight) {
      results.set(ballot.upstreamId, {
        upstreamId: ballot.upstreamId,
        code: point?.code,
        error:
          point?.error ??
          (point?.tokenR
            ? 'the CSP issued a blind point with no weight for this election'
            : 'the CSP issued no blind point for this election'),
      })
      continue
    }
    // The bundle blinded here is the one buildVoteTransaction puts on chain —
    // same builder, so the signature covers exactly the bytes the chain checks.
    //
    // Blinding is local but not infallible: a malformed tokenR fails to decode
    // and blind() gives up after 32 attempts. Either would otherwise throw out
    // of this loop and reject the whole batch, stranding the questions that are
    // perfectly fine — so it is reported inline like any other per-ballot fault.
    let mBlinded: bigint
    let secret: BlindUserSecret
    try {
      const bundle = encodeCaBundle({
        processId: ballot.upstreamId,
        address: ballot.address,
        weight: point.weight,
      })
      ;({ mBlinded, secret } = blind(blindMessageFromBundle(bundle), decompressBlindPoint(fromHex(point.tokenR))))
    } catch (err) {
      results.set(ballot.upstreamId, {
        upstreamId: ballot.upstreamId,
        error: `could not blind this election's ballot: ${err instanceof Error ? err.message : String(err)}`,
      })
      continue
    }
    secrets.set(ballot.upstreamId, secret)
    // Placeholder until round 2 answers; an election the CSP silently drops
    // from the response keeps it, so a missing entry never reads as a success.
    results.set(ballot.upstreamId, {
      upstreamId: ballot.upstreamId,
      error: 'the CSP returned no result for this election',
    })
    // Fixed 32 bytes out. The signer reads it back as a big-endian integer and
    // then demands its *minimal* encoding be exactly 32 wide — which `blind`
    // already guarantees, so no padding is ever stripped on the far side.
    toSign.push({ upstreamId: ballot.upstreamId, blindedMessage: toHex(numberToBytesBE(mBlinded, 32)) })
  }

  if (toSign.length > 0) {
    const { signatures } = await csp.blindSign(processId, { authToken, ballots: toSign, proofTypes: [...CSP_PROOF_TYPES] })
    for (const signed of signatures) {
      const secret = secrets.get(signed.upstreamId)
      if (!secret) continue
      const result: BlindCspResult = signed.signature
        ? {
            upstreamId: signed.upstreamId,
            signature: toHex(serializeBlindSignature(unblind(bytesToNumberBE(fromHex(signed.signature)), secret))),
            weight: pointsById.get(signed.upstreamId)?.weight,
            proofType: signed.proofType,
            weightKey: signed.weightKey,
            weightCertificate: signed.weightCertificate,
          }
        : {
            upstreamId: signed.upstreamId,
            code: signed.code,
            error: signed.error ?? 'the CSP returned no signature for this election',
          }
      results.set(signed.upstreamId, result)
    }
  }

  return ballots.map(
    (b) => results.get(b.upstreamId) ?? { upstreamId: b.upstreamId, error: 'no result for this election' }
  )
}
