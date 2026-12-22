import { SignedTx } from '@vocdoni/proto/vochain'
import { fromHex } from './hex'

// Test-only: reads VoteEnvelope fields the pinned @vocdoni/proto drops on decode, the way
// the chain's proto sees them. Tx and VoteEnvelope only hold length-delimited fields.
const lengthDelimitedFields = (bytes: Uint8Array): Map<number, Uint8Array> => {
  const fields = new Map<number, Uint8Array>()
  let pos = 0
  const varint = () => {
    let value = 0
    let shift = 0
    let byte: number
    do {
      byte = bytes[pos++]
      value += (byte & 0x7f) * 2 ** shift
      shift += 7
    } while (byte & 0x80)
    return value
  }
  while (pos < bytes.length) {
    const key = varint()
    if (key % 8 !== 2) throw new Error(`unexpected wire type ${key % 8}`)
    const length = varint()
    fields.set(Math.floor(key / 8), bytes.subarray(pos, pos + length))
    pos += length
  }
  return fields
}

/** Hex of field `field` of the vote envelope in a signed vote tx (hex), or undefined when absent. */
export function voteEnvelopeField(signedTxHex: string, field: number): string | undefined {
  const tx = SignedTx.decode(fromHex(signedTxHex)).tx
  const envelope = lengthDelimitedFields(tx).get(1)
  if (!envelope) throw new Error('expected a vote payload')
  const value = lengthDelimitedFields(envelope).get(field)
  return value && Array.from(value, (b) => b.toString(16).padStart(2, '0')).join('')
}
