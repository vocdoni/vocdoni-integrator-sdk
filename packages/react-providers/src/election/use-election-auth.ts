import type {
  AuthRequest,
  ProcessCheckResponse,
  SignFailureCode,
  VotingProcessResponse,
} from '@vocdoni/api-types'
import { signBlindCspBallots } from '@vocdoni/api-voting'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useClient } from '../client/ClientProvider'

/** Decodes a hex-encoded weight ("2a") into a number; empty/invalid → null. */
function parseWeight(hex?: string): number | null {
  if (!hex) return null
  try {
    return Number(BigInt(`0x${hex.replace(/^0x/, '')}`))
  } catch {
    return null
  }
}

export interface ElectionSignResult {
  /** Hex CSP signature over the voter address. */
  signature: string
  /** Hex-encoded census weight the CSP signed with. */
  weight?: string
}

/** One question's ballot in a {@link ElectionAuthContextValue.signBatch} call. */
export interface ElectionSignBatchBallot {
  /** The question's on-chain election id (its `upstreamId`). */
  electionId: string
  /** Ephemeral address that will cast this question's vote. */
  address: string
}

/**
 * One question's outcome in a batch sign — exactly one of `signature` and
 * `code` is set, so a failure for one question never fails the others.
 */
export interface ElectionSignBatchResult {
  /** The question's on-chain election id (its `upstreamId`). */
  electionId: string
  /** CSP signature (hex) to pass as `cspSignature`, on success. */
  signature?: string
  /** Weight the CSP authorized — pass it back as `cspWeight`, unchanged. */
  weight?: string
  code?: SignFailureCode
  error?: string
}

/**
 * The voter's CSP auth session for the election's voting process. Exposed via
 * {@link useElectionAuth} — a narrower context than `useElection()`, so
 * auth-only widgets (identify forms, OTP inputs, logout buttons) don't
 * re-render when election data or results change.
 */
export interface ElectionAuthContextValue {
  /** Verified auth token — null until the auth flow completes. */
  authToken: string | null
  /** true once the voter holds a verified auth token. */
  connected: boolean
  /**
   * true while a step-0 token awaits {@link auth1}: the identify is done and the code is still due.
   * False again once connected, and after {@link clear}.
   */
  challengePending: boolean
  /**
   * Counts the sessions, pending or connected, that {@link clear} ended or another voter took over.
   * The same `voterRef` or {@link auth0} data leaves it; without either (no Web Crypto), a repeat counts.
   */
  voterChanges: number
  /** Census weight (decoded), populated after auth/check. */
  weight: number | null
  /**
   * Step 0 — identify the participant. Pass all fields the census requires in the
   * single object, e.g. `{ memberNumber }` or `{ name, surname, birthDate }`. For
   * auth-only censuses this already marks the voter connected; otherwise a 2FA
   * challenge is sent and must be confirmed with {@link auth1}.
   *
   * Returns `coolDownTime` (ms) from the server when a resend cooldown is in effect;
   * the caller should disable the resend button for that duration.
   */
  auth0(participant: AuthRequest): Promise<{ coolDownTime?: number }>
  /** Step 1 — confirm the 2FA challenge (OTP); marks the voter connected. */
  auth1(solution: string | string[]): Promise<void>
  /**
   * Resend the challenge for the pending token. Returns `coolDownTime` (ms) from
   * the server; the caller should disable the resend button for that duration.
   */
  resend(contact: { email?: string; phone?: string }): Promise<{ coolDownTime?: number }>
  /**
   * The voter's status for the process: census membership, weight and
   * per-question `canVote`/`hasVoted` state.
   */
  check(): Promise<ProcessCheckResponse>
  /**
   * Request the CSP signature over an address for one question's on-chain
   * election (`electionId` is the question's `upstreamId`).
   */
  sign(electionId: string, address: string): Promise<ElectionSignResult>
  /**
   * Request every question's CSP signature in one call — what `vote()` uses.
   *
   * Takes whichever flow the process needs: for an anonymous census the two
   * round blind flow, where the CSP signs a ballot it cannot read, otherwise
   * the plain batch sign. Either way the results come back in request order,
   * with per-question failures reported inline rather than thrown.
   *
   * Anonymous results must be spent as `ProofCA_Type.ECDSA_BLIND_PIDSALTED`
   * with `cspWeight` set to the returned `weight`.
   */
  signBatch(ballots: ElectionSignBatchBallot[]): Promise<ElectionSignBatchResult[]>
  /** Clear all auth/voter state. */
  clear(): void
}

export const ElectionAuthContext = createContext<ElectionAuthContextValue | undefined>(undefined)

/**
 * The session as `ElectionProvider` sees it: the public value plus the voter's
 * `owner` hash, which binds the tab's pending-vote entries to this voter.
 */
export interface VoterSession extends ElectionAuthContextValue {
  /**
   * The step-0 `voterRef` when the backend returns one (certificate censuses,
   * whose payload changes on every login), else sha256 hex of the canonical
   * (sorted-key JSON) auth0 participant payload, so the same person
   * re-identifying in this tab gets the same value. Null before auth0, after
   * `clear()`, or when there is no `voterRef` and Web Crypto is unavailable
   * for the payload hash (insecure context) — the pending-vote store is then
   * not used. A `voterRef` needs no hashing, so it is never null for that.
   */
  owner: string | null
}

/** sha256 hex of the participant's canonical JSON; null without Web Crypto. */
async function ownerHash(participant: AuthRequest): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  const canonical = JSON.stringify(
    Object.fromEntries(Object.entries(participant).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  )
  try {
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(canonical))
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

/**
 * Builds the CSP session for a voting process. Internal to `ElectionProvider`,
 * which provides the resulting value through {@link ElectionAuthContext}; the
 * process read is shared with the caller instead of fetched again.
 */
export function useVoterSession(
  id: string | undefined,
  process: VotingProcessResponse | null,
): VoterSession {
  const { client } = useClient()
  const [owner, setOwner] = useState<string | null>(null)
  const [pendingToken, setPendingToken] = useState<string | null>(null)
  const [authToken, setAuthToken] = useState<string | null>(null)
  const [weight, setWeight] = useState<number | null>(null)
  const [voterChanges, setVoterChanges] = useState(0)
  // The count itself. An async transition holds back clear()'s update, so auth0 sets the total again.
  const changes = useRef(0)
  // The last identified owner. Undefined means no session yet: that is not a null owner.
  const identified = useRef<{ owner: string | null } | undefined>(undefined)
  // The process the auth callbacks below belong to. A request that settles after a process change is for the previous one.
  const currentId = useRef(id)
  useEffect(() => {
    currentId.current = id
  }, [id])

  // Auth-only censuses (no twoFaFields) issue a verified token at step 0.
  const isAuthOnly = useMemo(
    () => !!process && (process.census?.twoFaFields?.length ?? 0) === 0,
    [process],
  )

  const auth0 = useCallback(
    async (participant: AuthRequest) => {
      // `process` must be loaded too: `isAuthOnly` can't be known without it,
      // and misreading an auth-only census as 2FA would strand the verified
      // step-0 token in `pendingToken` with no auth1 challenge to redeem it.
      if (!id || !process) throw new Error('Election is not loaded yet — cannot authenticate')
      const res = await client.elections.authStep0(id, participant)
      if (!res.authToken) throw new Error('Process auth step 0 did not return a token')
      const owner = res.voterRef ?? (await ownerHash(participant))
      if (currentId.current !== id) return {}
      // An unknown owner counts as another voter: the same person is the same non-null hash.
      const previous = identified.current
      identified.current = { owner }
      if (previous !== undefined && (previous.owner === null || owner === null || previous.owner !== owner)) {
        changes.current += 1
      }
      setVoterChanges(changes.current)
      // A new identification replaces the session: drop the previous voter's
      // token first, so no render (and no ElectionProvider check or re-send)
      // sees the new owner paired with the old voter's token. The session stays
      // disconnected until auth1 (or, auth-only, the token set below).
      setAuthToken(null)
      setOwner(owner)
      if (isAuthOnly) {
        // No challenge step: the step-0 token is already verified.
        setAuthToken(res.authToken)
        if (res.weight) setWeight(parseWeight(res.weight))
      } else {
        setPendingToken(res.authToken)
      }
      return { coolDownTime: res.coolDownTime }
    },
    [client, id, process, isAuthOnly],
  )

  const auth1 = useCallback(
    async (solution: string | string[]) => {
      if (!id) throw new Error('Election is not loaded yet — cannot authenticate')
      if (!pendingToken) throw new Error('Must complete auth step 0 first')
      const authData = Array.isArray(solution) ? solution : [solution]
      const res = await client.elections.authStep1(id, { authToken: pendingToken, authData })
      if (currentId.current !== id) return
      // The challenge is spent once confirmed: a later auth1 must not redeem the same token again.
      setPendingToken(null)
      setAuthToken(res.authToken ?? pendingToken)
      if (res.weight) setWeight(parseWeight(res.weight))
    },
    [client, id, pendingToken],
  )

  const resend = useCallback(
    async (contact: { email?: string; phone?: string }) => {
      if (!id) throw new Error('Election is not loaded yet — cannot authenticate')
      const token = pendingToken ?? authToken
      if (!token) throw new Error('No pending auth token to resend')
      const res = await client.elections.resend(id, { authToken: token, ...contact })
      return { coolDownTime: res.coolDownTime }
    },
    [client, id, pendingToken, authToken],
  )

  const check = useCallback(async () => {
    if (!id || !authToken) throw new Error('Must authenticate before checking membership')
    const res = await client.elections.check(id, { authToken })
    if (res.weight) setWeight(parseWeight(res.weight))
    return res
  }, [client, id, authToken])

  const sign = useCallback(
    async (electionId: string, address: string): Promise<ElectionSignResult> => {
      if (!id || !authToken) throw new Error('Must authenticate before signing')
      // The plain endpoint would happily return a signature here, but an
      // anonymous census is rooted at the CSP's BLIND public key: the chain
      // rejects that proof, after the one-shot authorization is already spent.
      if (process?.census?.anonymous) {
        throw new Error('This process has an anonymous census — use signBatch(), which blind-signs')
      }
      const res = await client.elections.sign(id, { authToken, electionId, payload: address })
      if (!res.signature) throw new Error('Process sign did not return a signature')
      return { signature: res.signature, weight: res.weight }
    },
    [client, id, authToken, process],
  )

  const signBatch = useCallback(
    async (ballots: ElectionSignBatchBallot[]): Promise<ElectionSignBatchResult[]> => {
      if (!id || !authToken) throw new Error('Must authenticate before signing')
      if (!process) throw new Error('Election is not loaded yet — cannot sign')
      if (ballots.length === 0) return []
      // The backend rejects a repeated upstreamId with a whole-batch 400
      // anyway; failing fast here keeps the error attributable and stops the
      // by-election map below from silently collapsing two ballots into one
      // result.
      if (new Set(ballots.map((b) => b.electionId)).size !== ballots.length) {
        throw new Error('signBatch() was given the same electionId twice — pass one ballot per question')
      }

      if (process.census?.anonymous) {
        const results = await signBlindCspBallots({
          processId: id,
          authToken,
          client,
          ballots: ballots.map((b) => ({ upstreamId: b.electionId, address: b.address })),
        })
        return results.map(({ upstreamId, ...rest }) => ({ electionId: upstreamId, ...rest }))
      }

      const res = await client.elections.signBatch(id, {
        authToken,
        ballots: ballots.map((b) => ({ upstreamId: b.electionId, address: b.address })),
      })
      // Indexed rather than zipped: the response is documented as being in
      // request order, but a dropped entry would silently shift every
      // signature onto the wrong question.
      const byElection = new Map(res.signatures.map((s) => [s.upstreamId, s]))
      return ballots.map((b) => {
        const signed = byElection.get(b.electionId)
        return {
          electionId: b.electionId,
          signature: signed?.signature,
          weight: signed?.weight,
          code: signed?.code,
          error: signed?.signature
            ? undefined
            : (signed?.error ?? 'the CSP returned no result for this question'),
        }
      })
    },
    [client, id, authToken, process],
  )

  const clear = useCallback(() => {
    if (identified.current !== undefined) changes.current += 1
    setVoterChanges(changes.current)
    identified.current = undefined
    setOwner(null)
    setPendingToken(null)
    setAuthToken(null)
    setWeight(null)
  }, [])

  return useMemo<VoterSession>(
    () => ({
      owner,
      authToken,
      connected: !!authToken,
      challengePending: !!pendingToken && !authToken,
      voterChanges,
      weight,
      auth0,
      auth1,
      resend,
      check,
      sign,
      signBatch,
      clear,
    }),
    [owner, authToken, pendingToken, weight, voterChanges, auth0, auth1, resend, check, sign, signBatch, clear],
  )
}

/**
 * The voter's CSP auth session. Subscribes only to session state, so an
 * identify form or logout button using this hook won't re-render on election
 * data or results updates the way `useElection()` consumers do.
 */
export function useElectionAuth(): ElectionAuthContextValue {
  const ctx = useContext(ElectionAuthContext)
  if (!ctx) {
    throw new Error(
      'useElectionAuth() must be used inside <ElectionProvider>. ' +
        'Make sure the component is wrapped in <ElectionProvider>.',
    )
  }
  return ctx
}
