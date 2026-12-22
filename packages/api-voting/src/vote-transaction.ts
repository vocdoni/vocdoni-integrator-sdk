import type { EncryptionKey } from '@vocdoni/api-types'
import { CAbundle, Proof, ProofCA, ProofCA_Type, SignedTx, Tx, VoteEnvelope } from '@vocdoni/proto/vochain'
import { keccak_256 } from '@noble/hashes/sha3'
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils'
import { EphemeralSigner } from './ephemeral-signer'
import { fromHex, strip0x, toHex } from './hex'
import { buildVotePackage } from './vote-package'

const VOTE_MESSAGE =
  'You are signing a Vocdoni transaction of type VOTE for process ID {processId}.\n\n' +
  'The hash of this transaction is {hash} and the destination chain is {chainId}.'

export interface BuildVoteTransactionOptions {
  /** On-chain process id (hex). */
  processId: string
  /** Vote choices, one per question. */
  choices: number[]
  /** Vochain chain id the vote is destined for (e.g. "vocdoni-stage-12"). */
  chainId: string
  /** Ephemeral signer whose address was signed by the CSP. */
  signer: EphemeralSigner
  /**
   * CSP signature (hex): from the sign endpoints for a plain census, or the
   * unblinded 96-byte blind signature (`signBlindCspBallots`) for an anonymous
   * one — pair the latter with `proofType: ECDSA_BLIND_PIDSALTED`.
   */
  cspSignature: string
  /**
   * Hex-encoded census weight returned alongside the CSP signature. It is part
   * of the signed bundle and, for salted proofs, of the salt itself — pass back
   * exactly what the CSP returned.
   */
  cspWeight?: string
  /** Election encryption keys, for secretUntilTheEnd elections. */
  encryptionKeys?: EncryptionKey[]
  /** CSP proof type. Defaults to ECDSA_PIDSALTED (the SaaS CSP signer). */
  proofType?: ProofCA_Type
  /**
   * Optional free-text note attached to the vote (e.g. an open "Other"
   * answer). The chain caps it at {@link MAX_MEMO_BYTES} UTF-8 bytes —
   * validated here, since the protocol deliberately leaves it to the app
   * layer. Goes out as-is (cleartext) even on secretUntilTheEnd elections:
   * it lives on the envelope, not inside the (encrypted) vote package.
   */
  memo?: string
  /**
   * The election metadata hash (hex) of the question the voter was shown —
   * its `metadataHash` from the same process/question read the ballot was
   * rendered from. The Vochain rejects the vote unless it byte-equals the
   * election's current hash at inclusion time, so a vote cannot be cast
   * against a ballot text that changed after the voter read it. Omit (or pass
   * an empty string) when the question has no hash committed.
   */
  metadataHash?: string
  /**
   * The metadata hash (hex) of the question's parent election, the
   * metadata-only election holding the process-level text and media — the
   * process's own `metadataHash` from the same read the ballot was rendered
   * from. A chain with parent elections (vocdoni/vocdoni-sequencer#172)
   * rejects the vote unless it byte-equals the parent's current hash at
   * inclusion time. Omit (or pass an empty string) when the process has none.
   */
  parentMetadataHash?: string
}

/**
 * Length of an election metadata hash (SHA-256), in bytes. A hash of any other
 * length can never match the one committed on chain.
 */
export const METADATA_HASH_BYTES = 32

/** Decodes an optional hex metadata hash, rejecting any length but {@link METADATA_HASH_BYTES}. */
function metadataHashToBytes(label: string, hash: string | undefined): Uint8Array | undefined {
  if (!hash) return undefined
  const bytes = fromHex(hash)
  if (bytes.length !== METADATA_HASH_BYTES) {
    throw new Error(`${label} is ${bytes.length} bytes; an election metadata hash is ${METADATA_HASH_BYTES}`)
  }
  return bytes
}

// VoteEnvelope.parentMetadataHash (vocdoni/dvote-protobuf#86) is in no published @vocdoni/proto
// yet, so it is appended as a raw length-delimited field with the chain's field number.
const ENVELOPE_PARENT_METADATA_HASH_FIELD = 9
// Tag of `Tx.vote` (field 1, length-delimited): `Tx.encode` would re-encode the envelope and
// drop the raw field, so the encoded envelope is embedded by hand.
const TX_VOTE_TAG = (1 << 3) | 2

type ProtoWriter = ReturnType<typeof VoteEnvelope.encode>

/** Appends a length-delimited field; absent bytes write nothing, as for a proto3 optional. */
function appendBytesField(writer: ProtoWriter, field: number, bytes: Uint8Array | undefined): void {
  if (bytes) writer.uint32((field << 3) | 2).bytes(bytes)
}

/** Chain-level cap on `VoteEnvelope.memo`, in UTF-8 bytes (not characters). */
export const MAX_MEMO_BYTES = 256

export interface CaBundleOptions {
  /** On-chain election id (hex) of the question being voted. */
  processId: string
  /** Ephemeral address (hex) the CSP authorizes. */
  address: string
  /** Hex-encoded census weight the CSP signed with, if any. */
  weight?: string
}

/**
 * The `CAbundle` the CSP signs and the Vochain re-derives to verify the proof.
 *
 * Shared with the blind (anonymous) flow, where the bundle is hashed and
 * blinded *before* the CSP ever sees it: the bytes blinded then and the bytes
 * put on chain later must be identical, so both paths build the bundle here
 * rather than each rolling their own.
 */
export function buildCaBundle(opts: CaBundleOptions): CAbundle {
  return CAbundle.fromPartial({
    processId: fromHex(opts.processId),
    address: fromHex(opts.address),
    voteWeight: opts.weight ? fromHex(opts.weight) : undefined,
  })
}

/** {@link buildCaBundle}, encoded to the bytes the CSP signature covers. */
export function encodeCaBundle(opts: CaBundleOptions): Uint8Array {
  return asLocalBytes(CAbundle.encode(buildCaBundle(opts)).finish())
}

/**
 * Builds and signs a Vochain vote transaction carrying a CSP (CA) proof, and
 * returns the hex-encoded `SignedTx` ready for the `POST /vote` (or batched
 * `POST /votes`) relay.
 *
 * The proof reconstructs the exact `CAbundle{processId, address, voteWeight}`
 * the CSP signed, so the Vochain can verify the signature. The transaction is
 * then signed by the ephemeral key via EIP-191, which is what the chain expects.
 */
export function buildVoteTransaction(opts: BuildVoteTransactionOptions): string {
  const {
    processId,
    choices,
    chainId,
    signer,
    cspSignature,
    cspWeight,
    encryptionKeys,
    proofType = ProofCA_Type.ECDSA_PIDSALTED,
    memo,
    metadataHash,
    parentMetadataHash,
  } = opts

  let memoBytes: Uint8Array | undefined
  if (memo !== undefined) {
    memoBytes = utf8ToBytes(memo)
    if (memoBytes.length > MAX_MEMO_BYTES) {
      throw new Error(`Vote memo is ${memoBytes.length} UTF-8 bytes; the chain caps it at ${MAX_MEMO_BYTES}`)
    }
  }

  const metadataHashBytes = metadataHashToBytes('Metadata hash', metadataHash)
  const parentMetadataHashBytes = metadataHashToBytes('Parent metadata hash', parentMetadataHash)

  const processIdBytes = fromHex(processId)
  const { votePackage, keyIndexes } = buildVotePackage({ choices, encryptionKeys })

  const proof = Proof.fromPartial({
    payload: {
      $case: 'ca',
      ca: ProofCA.fromPartial({
        type: proofType,
        signature: fromHex(cspSignature),
        bundle: buildCaBundle({ processId, address: signer.address, weight: cspWeight }),
      }),
    },
  })

  const vote = VoteEnvelope.fromPartial({
    proof,
    processId: processIdBytes,
    nonce: randomBytes(32),
    votePackage,
    encryptionKeyIndexes: keyIndexes,
    memo: memoBytes,
    metadataHash: metadataHashBytes,
  })
  const envelope = VoteEnvelope.encode(vote)
  appendBytesField(envelope, ENVELOPE_PARENT_METADATA_HASH_FIELD, parentMetadataHashBytes)

  const tx = asLocalBytes(Tx.encode(Tx.fromPartial({})).uint32(TX_VOTE_TAG).bytes(envelope.finish()).finish())

  // EIP-191 personal_sign over the human-readable VOTE message, exactly as the
  // Vochain validates it (keccak256 of the raw tx fills the {hash} field).
  const hash = toHex(keccak_256(tx))
  const message = VOTE_MESSAGE.replace('{processId}', strip0x(processId))
    .replace('{hash}', hash)
    .replace('{chainId}', chainId)
  const signature = signer.signMessage(utf8ToBytes(message))

  const signedTx = asLocalBytes(SignedTx.encode({ tx, signature: fromHex(signature) }).finish())
  return toHex(signedTx)
}

/**
 * protobufjs's `Writer.finish()` returns a `Buffer` whenever a global one is
 * reachable (since the protobufjs bundled in @vocdoni/proto 1.15.13). Inside a
 * jsdom/VM test realm that Buffer is not an `instanceof` of the local
 * `Uint8Array`, which noble's strict byte checks (`keccak_256`, `toHex`)
 * reject — pass same-realm bytes through, copy foreign ones.
 */
const asLocalBytes = (bytes: Uint8Array): Uint8Array =>
  bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes as ArrayLike<number>)
