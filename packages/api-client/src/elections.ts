import type {
  AuthChallengeRequest,
  BallotProtocol,
  AuthRequest,
  AuthResendRequest,
  AuthResponse,
  BlindPointRequest,
  BlindPointResponse,
  BlindSignRequest,
  BlindSignResponse,
  CheckMembershipRequest,
  Choice,
  ConsumedAddressRequest,
  CreateVotingProcessRequest,
  CreateVotingProcessResponse,
  ElectionListParams,
  EnqueuedResponse,
  JobStatusResponse,
  LocalizedInput,
  MultiLangString,
  ProcessCensusCheckoutRequest,
  ProcessCheckoutRequest,
  ProcessCheckoutResponse,
  ProcessCheckResponse,
  ProcessParticipantLookupField,
  ProcessParticipantsResponse,
  ProcessPaymentStatusResponse,
  ProcessPriceResponse,
  ProcessSignInfoResponse,
  PublicQuestionResponse,
  PublishProcessResponse,
  RelayVoteRequest,
  RelayVoteResponse,
  RelayVotesRequest,
  SetQuestionsStatusRequest,
  SignBatchRequest,
  SignBatchResponse,
  SignRequest,
  UpdateProcessCensusResponse,
  UserWeightRequest,
  UserWeightResponse,
  ValidateProcessCensusRequest,
  ValidateProcessCensusResponse,
  VerifyVotesResponse,
  VotingProcessListResponse,
  ProcessContentHistoryResponse,
  VotingProcessMetadata,
  VotingProcessQuestionRequest,
  VotingProcessResponse,
  VotingProcessResultsResponse,
  VotingProcessValidateResponse,
} from '@vocdoni/api-types'
import {
  blankChoiceReason,
  uncastableChoicesReason,
  unsatisfiableQuestionReason,
  blankChoiceGroup,
  withBlankGroup,
} from '@vocdoni/ballot'
import type { UpFetch } from 'up-fetch'
import { normalizeQuestionChoiceMeta } from './choice-meta'
import { normalizeQuestionStatus, normalizeVotingProcess } from './election-status'
import { handleError } from './errors'
import { JobsClient, type WaitForJobOptions } from './jobs'
import { path } from './path'

/**
 * Default wait of {@link ElectionsClient.updateProcessMetadataAndWait}: 16
 * minutes. The metadata transactions can sit in the mempool for up to its TTL
 * (60 blocks, about 10 minutes at the default block period) before landing or
 * expiring, plus a margin for slower blocks.
 */
export const METADATA_UPDATE_TIMEOUT_MS = 16 * 60 * 1000

/** True when a publish response is the async enqueued form (vs. already published). */
function isEnqueued(res: PublishProcessResponse | EnqueuedResponse): res is EnqueuedResponse {
  return (res as EnqueuedResponse).jobId !== undefined
}

/**
 * Coerce election text to the API's language-map form: a plain string becomes
 * `{ default: value }`, an existing {@link MultiLangString} is passed through.
 * The SaaS API rejects a bare string, so this lets callers pass either form.
 */
function toMultiLang(value: LocalizedInput | undefined): MultiLangString | undefined {
  if (value == null) return undefined
  return typeof value === 'string' ? { default: value } : value
}

/** True for a multichoice question whose ballots are encrypted until the end. */
function isSecretMultichoice(question: VotingProcessQuestionRequest): boolean {
  return question.type === 'multichoice' && question.secretUntilTheEnd === true
}

/**
 * How many blank choices a question's group stores: K = max(minChoices, 1) on a secret
 * multichoice, one otherwise. Shared by the rebuild and its checks so the formula can't drift.
 */
function blankGroupSize(question: VotingProcessQuestionRequest): number {
  return isSecretMultichoice(question) ? Math.max(question.typeSetup?.minChoices ?? 0, 1) : 1
}

/** The choice's title as a language map, so `'Blank'` and `{ default: 'Blank' }` compare equal. */
function titleKey(choice: Choice): string {
  return JSON.stringify(toMultiLang(choice.title))
}

/**
 * True when the trailing blank run is one blank echoed back, not a second option: its extras repeat
 * the first blank's title, or they are the copies {@link withBlankGroup} makes after the first blank
 * was renamed. A lone extra only counts by title, since its value alone proves nothing.
 */
function isEchoedBlankGroup(choices: Choice[]): boolean {
  const { start, ok } = blankChoiceGroup(choices)
  if (!ok) return false
  const extras = choices.slice(start + 1)
  if (extras.every((choice) => titleKey(choice) === titleKey(choices[start]))) return true
  if (extras.length < 2 || extras.some((choice) => titleKey(choice) !== titleKey(extras[0]))) return false
  // The copies count on from the highest value among the real choices and the first blank.
  const top = Math.max(choices[start].value ?? 0, ...choices.slice(0, start).map((choice) => choice.value ?? 0))
  return extras.every((choice, i) => (choice.value ?? 0) === top + i + 1)
}

/**
 * True when a secret multichoice's protocol is the one its type and typeSetup derive, so dropping it
 * loses nothing. maxCount is not compared, as the group's K changes it.
 */
function isTypeDerivedProtocol(protocol: BallotProtocol, typeSetup: VotingProcessQuestionRequest['typeSetup']): boolean {
  const totalCostMatches =
    !protocol.maxTotalCost || !typeSetup?.maxChoices || protocol.maxTotalCost === typeSetup.maxChoices
  return (
    protocol.maxValue === 1 &&
    protocol.costExponent === 1 &&
    !protocol.costFromWeight &&
    !protocol.uniqueValues &&
    protocol.maxVoteOverwrites === 0 &&
    totalCostMatches
  )
}

/**
 * Lay a question's blank group out to the count the backend stores, see {@link blankGroupSize}.
 * Never mutates the input. A secret multichoice drops `ballotProtocol` only when type and typeSetup
 * derive it, and throws on one they can't express.
 */
function applyBlankGroup(question: VotingProcessQuestionRequest, index: number): VotingProcessQuestionRequest {
  const sent = question.choices ?? []
  if (!sent.some((choice) => choice.blank === true)) return question
  // A second blank that isn't a copy of the first is left as sent, for validation to refuse. A lone
  // misplaced blank on a secret multichoice still reaches withBlankGroup, which names the misplacement.
  if (!isEchoedBlankGroup(sent) && (!isSecretMultichoice(question) || blankChoiceGroup(sent).size > 1)) {
    return question
  }

  let choices
  try {
    choices = withBlankGroup(sent, blankGroupSize(question))
  } catch (error) {
    throw new Error(`Question ${index}: ${(error as Error).message}`)
  }

  if (!isSecretMultichoice(question)) {
    // A collapse leaves an echoed protocol counting the old copies, which the backend refuses.
    const collapsed = choices.length !== sent.length
    if (!collapsed || !question.type) return { ...question, choices }
    const { ballotProtocol: _ballotProtocol, ...rest } = question
    return { ...rest, choices }
  }

  const { ballotProtocol, ...rest } = question
  if (ballotProtocol && !isTypeDerivedProtocol(ballotProtocol, question.typeSetup)) {
    throw new Error(
      `Question ${index}: a secretUntilTheEnd multichoice question with a blank choice takes its ballot from type and typeSetup; remove ballotProtocol`,
    )
  }
  return { ...rest, choices }
}

/**
 * The backend accepts a blank choice only on the singlechoice and multichoice types. A type
 * is required here; a protocol sent alongside it (as a draft read returns) is judged by layout.
 */
function validateBlankChoice(question: VotingProcessQuestionRequest, index: number): void {
  const choices = question.choices ?? []
  const blanks = choices.filter((choice) => choice.blank === true)
  if (blanks.length === 0) return

  const namedType = question.type === 'singlechoice' || question.type === 'multichoice'
  if (!namedType) {
    throw new Error(`Question ${index}: a blank choice requires type 'singlechoice' or 'multichoice'`)
  }
  // Only a secret multichoice stores several blanks, and only as its echoed group; any other is a second option.
  if (blanks.length > 1 && (!isSecretMultichoice(question) || !isEchoedBlankGroup(choices))) {
    // A renamed copy of a two-blank group can't be told from a second option, so point at the way out.
    const hint = blankChoiceGroup(choices).ok ? '; to rename a blank group, send only its first blank' : ''
    throw new Error(`Question ${index}: a question may have at most one blank choice${hint}`)
  }
  // Shared with the ballot encoder. Legacy pick-slot metadata is refused even where the backend
  // derives a dense layout, since the encoder may read the published question as pick-slot.
  const shared = blankChoiceReason({ ...question, choices })
  if (shared) throw new Error(`Question ${index}: ${shared}`)
  const nonBlank = choices.length - blanks.length
  if (nonBlank === 0) {
    throw new Error(`Question ${index}: a blank choice needs at least one other choice`)
  }
  const blankValue = blanks[0].value ?? 0
  if (choices.some((choice) => choice.blank !== true && (choice.value ?? 0) === blankValue)) {
    throw new Error(`Question ${index}: the blank choice's value must not repeat another choice's value`)
  }
  // An unbounded multichoice would let a ballot mark blank together with every other choice.
  if (question.type === 'multichoice' && !question.typeSetup?.maxChoices) {
    throw new Error(`Question ${index}: a multichoice with a blank choice needs typeSetup.maxChoices`)
  }
  if (question.type === 'multichoice' && question.typeSetup && question.typeSetup.maxChoices > nonBlank) {
    throw new Error(
      `Question ${index}: typeSetup.maxChoices (${question.typeSetup.maxChoices}) exceeds the ${nonBlank} non-blank choices`,
    )
  }
  // A group of K blanks is K fields a single ballot must fill, so it can't outgrow maxChoices.
  const size = blankGroupSize(question)
  if (question.type === 'multichoice' && question.typeSetup && size > question.typeSetup.maxChoices) {
    throw new Error(`Question ${index}: the blank group of ${size} exceeds typeSetup.maxChoices (${question.typeSetup.maxChoices})`)
  }
}

/**
 * Reject a question whose ballot config could never be tallied, before it is sent.
 *
 * Both checks mirror what the backend now enforces, so this fails fast and locally
 * instead of round-tripping — and, critically, it does NOT paper over the API's
 * answer. An earlier revision of this client silently rewrote
 * `typeSetup.uniqueChoices` to `false`; that would now swallow a deliberate 400 and
 * leave the caller believing a config the backend rejected had been accepted.
 *
 * - **Named `multichoice` + `uniqueChoices`**: rejected. The type derives the dense
 *   layout (one 0/1 field per choice), where uniqueness is both vacuous — a voter
 *   cannot select the same choice twice — and fatal above two choices, since every
 *   ballot then repeats a value and is discarded at tally, leaving an all-zero
 *   result. The backend rejects it at the API boundary with the same reasoning
 *   (`api/processes.go`, and see saas-backend#619); a ranked ballot is expressed as
 *   a raw `ballotProtocol` instead.
 * - **Raw `ballotProtocol`**: rejected when unsatisfiable, matching the backend's
 *   `ValidateBallotProtocol` exactly — unsatisfiability only, never plausibility, so
 *   every shape a voter could actually satisfy stays expressible. The one addition to
 *   that mirror: a question *declared ranked* with `maxValue: 0`, which tallies every
 *   option to zero (see {@link unsatisfiableQuestionReason}). Also rejected when
 *   it publishes a choice no voter can cast (see {@link uncastableChoicesReason}) —
 *   a narrower failure the backend does not check at all: `VoteTypeFromQuestion`
 *   passes a raw protocol straight through without ever comparing it to the
 *   question's own choice values. Only reachable via a raw protocol; the named types
 *   derive bounds *from* the values (`singlechoice`) or ignore them entirely
 *   (`multichoice`, whose dense layout is position-addressed).
 */
function validateQuestionBallotConfig(question: VotingProcessQuestionRequest, index: number): void {
  validateBlankChoice(question, index)

  if (question.ballotProtocol) {
    // The *question*-level rule: same pigeonhole check, plus the declared-ranked
    // maxValue: 0 case the protocol-level rule deliberately waves through.
    const unsatisfiable = unsatisfiableQuestionReason({
      ballotProtocol: question.ballotProtocol,
      type: question.type,
      metadata: question.metadata,
      typeSetup: question.typeSetup,
      choices: question.choices ?? [],
    })
    if (unsatisfiable) {
      throw new Error(`Question ${index}: unsatisfiable ballotProtocol — ${unsatisfiable}`)
    }
    // An option nobody can vote for is worse than an all-zero tally: the election
    // runs, most votes count, and that option quietly polls zero while voteCount
    // keeps rising. Confirmed live in integration/value-skew.itest.ts. After publish
    // there is no fix but a new election, so refuse here.
    // Pass `metadata`: its type name breaks the shape ties the codec breaks too, and
    // dropping it would accept a question `encodeQuestionBallot` then refuses. Raw
    // `ballotProtocol` questions are stored with an empty `type`, so it's the only name.
    const uncastable = uncastableChoicesReason({
      ballotProtocol: question.ballotProtocol,
      type: question.type,
      metadata: question.metadata,
      choices: question.choices ?? [],
    })
    if (uncastable) {
      throw new Error(`Question ${index}: unreachable choice — ${uncastable}`)
    }
    return
  }

  if (question.type === 'multichoice' && question.typeSetup?.uniqueChoices) {
    throw new Error(
      `Question ${index}: uniqueChoices is not supported for multichoice, where each choice is ` +
        'an independent yes/no field — a voter already cannot select one twice, and a ' +
        'unique-values ballot over those fields admits no vote at all, tallying every election ' +
        'to zero. Set it false, or use a ballotProtocol for a ranked ballot'
    )
  }
}

/**
 * Normalize a voting process draft for the API: every human-facing string becomes a language map.
 * The blank group is the one question rewrite ({@link applyBlankGroup}), as the backend stores a
 * count the caller can't set; other ballot configs are only validated, never corrected.
 */
function normalizeVotingProcessRequest(req: CreateVotingProcessRequest): CreateVotingProcessRequest {
  const questions = req.questions?.map(applyBlankGroup)
  questions?.forEach(validateQuestionBallotConfig)
  return {
    ...req,
    title: toMultiLang(req.title)!,
    description: toMultiLang(req.description),
    questions: questions?.map((q) => ({
      ...q,
      title: toMultiLang(q.title)!,
      description: toMultiLang(q.description),
      choices: q.choices?.map((c) => ({ ...c, title: toMultiLang(c.title)! })),
    })),
  }
}

/**
 * The whole `/processes` resource: authoring (create/publish/census/question
 * status, API-key authed), public reads, the voter CSP flow and the vote relay.
 *
 * Two ids: `processId` is the Mongo ObjectID, while `electionId` in
 * {@link sign} is the QUESTION's on-chain id (`question.upstreamId`).
 * Voter flow: {@link authStep0} → {@link check} → {@link signBatch} →
 * {@link voteBatch}, or {@link blindPoint}/{@link blindSign} if anonymous.
 */
export class ElectionsClient {
  private readonly jobs: JobsClient

  constructor(private readonly fetch: UpFetch) {
    this.jobs = new JobsClient(fetch)
  }

  /**
   * Fetch a voting process by its Mongo ObjectID from `GET /processes/{id}`.
   * Returns the flat multi-question shape ({@link VotingProcessResponse}) with
   * per-question ballot protocols and live per-question `results`. The vochain
   * id per question lives on `questions[i].upstreamId`.
   *
   * **Public** since saas-backend#599, draft-gated: published processes need
   * no auth (voter apps read `chainId` and the questions from here directly);
   * an unauthenticated read of a draft 404s — only org managers/admins or a
   * scoped API key see drafts (and the `eligibleMemberIds` restriction lists),
   * and only they get the open-value voter memos in `questions[].results.memos`.
   */
  async get(id: string): Promise<VotingProcessResponse> {
    return this.fetch<VotingProcessResponse>(path`/processes/${id}`)
      .then(normalizeVotingProcess)
      .catch(handleError)
  }

  /**
   * Public tallies via `GET /processes/{id}/results` — live per-question {@link QuestionResults}
   * plus ids. Managers (or a `voting:write` key) also get the open-value voter `memos`.
   */
  async getResults(id: string): Promise<VotingProcessResultsResponse> {
    return this.fetch<VotingProcessResultsResponse>(path`/processes/${id}/results`).catch(handleError)
  }

  /**
   * List an organization's processes via `GET /processes` (public since
   * saas-backend#599). Unauthenticated callers only see published processes —
   * drafts require an org manager/admin session or scoped API key. List items
   * never carry per-question `results` (N+1 avoidance); use {@link get} or
   * {@link getResults} for tallies.
   */
  async list({ orgAddress, ...params }: ElectionListParams): Promise<VotingProcessListResponse> {
    return this.fetch<VotingProcessListResponse>('/processes', { params: { orgAddress, ...params } })
      .then((res) => ({ ...res, processes: res.processes.map(normalizeVotingProcess) }))
      .catch(handleError)
  }

  /**
   * Create a process draft via `POST /processes`. Returns the draft id (Mongo
   * ObjectID hex). Each question carries its own `ballotProtocol`; title,
   * description, and choice titles may be plain strings (normalized to
   * `{ default }`) or explicit {@link MultiLangString} maps.
   */
  async create(draft: CreateVotingProcessRequest): Promise<string> {
    const body = normalizeVotingProcessRequest(draft)
    return this.fetch<CreateVotingProcessResponse>('/processes', {
      method: 'POST',
      body,
    })
      .then((res) => res.processId)
      .catch(handleError)
  }

  /**
   * Update a draft via `PUT /processes/{id}`, which replaces the whole draft: send
   * `addOns` back on every update or they are cleared. Resolves to void (bare `200 OK`),
   * so re-{@link get} for the updated shape. Fails with 409 once published.
   */
  async update(draftId: string, data: CreateVotingProcessRequest): Promise<void> {
    const body = normalizeVotingProcessRequest(data)
    await this.fetch(path`/processes/${draftId}`, { method: 'PUT', body }).catch(handleError)
  }

  /** Delete a process via `DELETE /processes/{id}`. */
  async delete(id: string): Promise<void> {
    await this.fetch(path`/processes/${id}`, { method: 'DELETE' }).catch(handleError)
  }

  /**
   * Publish-readiness dry-run via `GET /processes/{id}/validation`. Returns
   * `{ valid, errors }` without touching the process. (Not to be confused with
   * `POST /processes/{id}/check`, the public CSP voter-eligibility route.)
   */
  async validate(id: string): Promise<VotingProcessValidateResponse> {
    return this.fetch<VotingProcessValidateResponse>(path`/processes/${id}/validation`).catch(handleError)
  }

  /**
   * Admin lookup of org members inside the process census via
   * `GET /processes/{id}/participants?field=&value=`, with each match's
   * per-question voted status. Manager/Admin only. `field` is limited to
   * {@link ProcessParticipantLookupField} — name/surname/birthDate census auth
   * fields are not queryable.
   */
  async participants(
    id: string,
    params: { field: ProcessParticipantLookupField; value: string },
  ): Promise<ProcessParticipantsResponse> {
    return this.fetch<ProcessParticipantsResponse>(path`/processes/${id}/participants`, { params }).catch(handleError)
  }

  /**
   * Append existing org members to a published process's census via
   * `PUT /processes/{id}/census` (members already present are skipped). When
   * the census grows past the on-chain `maxCensusSize`, the returned `jobId`
   * tracks the async on-chain bump — wait for it with `jobs.waitFor`. `jobId` is
   * absent when no election can grow (only READY/PAUSED questions are resized),
   * so skip `jobs.waitFor` then. Per-question outcomes land in the job's
   * `result.questions`. Fails with 409 for drafts (edit those through
   * {@link update} instead).
   * The resize job may stay pending ~15 min when the chain drops the tx (up to ~30 min while the
   * organization recovers a dropped publish tx), so pass `jobs.waitFor` a `timeoutMs` of at least 35 min.
   */
  async addCensusMembers(id: string, memberIds: string[]): Promise<UpdateProcessCensusResponse> {
    return this.fetch<UpdateProcessCensusResponse>(path`/processes/${id}/census`, {
      method: 'PUT',
      body: { memberIds },
    }).catch(handleError)
  }

  /**
   * Pre-flight census validation via `POST /processes/census/validation`:
   * checks that the chosen auth/2FA fields produce unique, complete
   * credentials over the target members (a group, an explicit `memberIds`
   * subset, or the whole organization when neither is set), without creating
   * anything. Requires Manager/Admin role of the organization. Fails with 400
   * · 40037 whose `data` is a `CensusValidationErrorData` (narrow with
   * `isApiError(err, ApiErrorCode.InvalidData)`) when the census is not usable.
   */
  async validateCensus(req: ValidateProcessCensusRequest): Promise<ValidateProcessCensusResponse> {
    return this.fetch<ValidateProcessCensusResponse>('/processes/census/validation', {
      method: 'POST',
      body: req,
    }).catch(handleError)
  }

  /**
   * Publish a draft on-chain. Returns the enqueued job (`{ jobId }`) to poll, or
   * the already-published `{ address, status }` if it was published before.
   * Prefer {@link publishAndWait} unless you want to manage polling yourself.
   */
  async publish(draftId: string): Promise<PublishProcessResponse | EnqueuedResponse> {
    return this.fetch<PublishProcessResponse | EnqueuedResponse>(path`/processes/${draftId}/publish`, {
      method: 'POST',
    }).catch(handleError)
  }

  /**
   * Publish a draft and wait for the on-chain result (`{ address, status }`). A publish can take
   * ~15 min (hours with many questions), so `timeoutMs` defaults to `Infinity`; a value you pass wins.
   * It may reject with a 402, 409 or 422 billing error (see `ApiErrorCode`).
   */
  async publishAndWait(
    draftId: string,
    opts?: WaitForJobOptions,
  ): Promise<PublishProcessResponse> {
    const res = await this.publish(draftId)
    if (!isEnqueued(res)) return res
    const job = await this.jobs.waitFor(res.jobId, { ...opts, timeoutMs: opts?.timeoutMs ?? Infinity })
    return { address: job.result?.address ?? '', status: job.result?.status ?? '' }
  }

  // ─── Payment ────────────────────────────────────────────────────────────────
  // Pay-per-process billing. Quoting never charges; only the verified webhook moves money.

  /** Server-side quote of a draft via `GET /processes/{id}/price`. Quoting never charges or claims anything. */
  async getPrice(id: string): Promise<ProcessPriceResponse> {
    return this.fetch<ProcessPriceResponse>(path`/processes/${id}/price`).catch(handleError)
  }

  /**
   * Open or reuse a wallet top-up for the shortfall (at least €1) via `POST /processes/{id}/checkout`.
   * The verified webhook credits the wallet and publishes. 400 when the process is free or the wallet
   * already covers it (publish directly); 403 40181 for managed orgs. JWT only.
   */
  async checkout(id: string, body: ProcessCheckoutRequest): Promise<ProcessCheckoutResponse> {
    return this.fetch<ProcessCheckoutResponse>(path`/processes/${id}/checkout`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * Poll the process payment via `GET /processes/{id}/checkout`. 404 when no payment exists, but also
   * when the process is missing: both answer ErrProcessNotFound (code 40038), so check the process first.
   */
  async getCheckout(id: string): Promise<ProcessPaymentStatusResponse> {
    return this.fetch<ProcessPaymentStatusResponse>(path`/processes/${id}/checkout`).catch(handleError)
  }

  /**
   * Cancel the open checkout via `DELETE /processes/{id}/checkout`. A repeat cancel is a 404, which is
   * ErrProcessNotFound (code 40038) like a missing process.
   */
  async cancelCheckout(id: string): Promise<void> {
    await this.fetch(path`/processes/${id}/checkout`, { method: 'DELETE' }).catch(handleError)
  }

  /**
   * Buy census headroom for a paid process via `POST /processes/{id}/census/checkout`. When the wallet
   * covers it, the difference is debited at once: `sessionId` and `clientSecret` come back empty.
   * The only payment route an API key may call, and only when no checkout would open.
   */
  async censusCheckout(id: string, body: ProcessCensusCheckoutRequest): Promise<ProcessCheckoutResponse> {
    return this.fetch<ProcessCheckoutResponse>(path`/processes/${id}/census/checkout`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * Read the text of a process (title, description, header, stream URI and
   * each question's and choice's text) via `GET /processes/{id}/metadata`.
   */
  async getProcessMetadata(processId: string): Promise<VotingProcessMetadata> {
    return this.fetch<VotingProcessMetadata>(`/processes/${processId}/metadata`).catch(handleError)
  }

  /**
   * List the edits of a published process's text, oldest first, with when
   * and by whom each was made, via `GET /processes/{id}/metadata/history`
   * (Manager/Admin).
   */
  async getProcessMetadataHistory(processId: string): Promise<ProcessContentHistoryResponse> {
    return this.fetch<ProcessContentHistoryResponse>(path`/processes/${processId}/metadata/history`).catch(
      handleError,
    )
  }

  /**
   * Replace the text of a process via `PUT /processes/{id}/metadata`
   * (Manager/Admin). The body must match the process shape exactly — same
   * number of questions, same number of choices per question — or the API
   * answers 400.
   *
   * A draft is updated in place and this resolves to `undefined`. A published
   * process is updated on chain (one transaction per changed question plus the
   * parent election, so votes attest the new metadata hash): this resolves to
   * the enqueued `set_process_metadata` job, or use
   * {@link updateProcessMetadataAndWait}. Those transactions can stay pending
   * for up to the mempool TTL, so poll with a timeout of at least
   * {@link METADATA_UPDATE_TIMEOUT_MS}, not `jobs.waitFor`'s 5 min default.
   */
  async updateProcessMetadata(
    processId: string,
    metadata: VotingProcessMetadata,
  ): Promise<EnqueuedResponse | undefined> {
    const res = await this.fetch<Partial<EnqueuedResponse> | undefined>(`/processes/${processId}/metadata`, {
      method: 'PUT',
      body: metadata,
    }).catch(handleError)
    return typeof res?.jobId === 'string' ? { jobId: res.jobId } : undefined
  }

  /**
   * {@link updateProcessMetadata}, waiting for the on-chain update of a
   * published process (a `set_process_metadata` job) to complete. Resolves to
   * the completed job, whose `result.questions` (and `result.parent`) report
   * each election's new metadata, or to `undefined` for a draft updated in
   * place. Throws `JobFailedError` if the job fails; the failed job carries the
   * same per-election outcomes.
   *
   * Waits up to {@link METADATA_UPDATE_TIMEOUT_MS} by default, as the
   * transactions can stay pending for up to the mempool TTL; `opts.timeoutMs`
   * overrides it.
   */
  async updateProcessMetadataAndWait(
    processId: string,
    metadata: VotingProcessMetadata,
    opts?: WaitForJobOptions,
  ): Promise<JobStatusResponse | undefined> {
    const res = await this.updateProcessMetadata(processId, metadata)
    if (!res) return undefined
    return this.jobs.waitFor(res.jobId, {
      expectType: 'set_process_metadata',
      timeoutMs: METADATA_UPDATE_TIMEOUT_MS,
      ...opts,
    })
  }

  /**
   * Change the status of a single question in a process.
   * `PUT /processes/{processId}/questions/{questionId}/status`.
   * The job may stay pending ~15 min when the chain drops the tx (up to ~30 min while the organization
   * recovers a dropped publish tx), so pass `jobs.waitFor` a `timeoutMs` of at least 35 min. It may answer
   * 409 · 40905 (a change of this question is still being confirmed; retry in a few seconds) and
   * 503 · 50303 while the organization's txs are busy (retry after Retry-After).
   */
  async setQuestionStatus(processId: string, questionId: string, status: string): Promise<EnqueuedResponse> {
    return this.fetch<EnqueuedResponse>(path`/processes/${processId}/questions/${questionId}/status`, {
      method: 'PUT',
      body: { status },
    }).catch(handleError)
  }

  /**
   * Bulk-change the status of multiple questions in a process.
   * `PUT /processes/{processId}/questions/status`.
   * The job may stay pending ~15 min when the chain drops the tx (up to ~30 min while the organization
   * recovers a dropped publish tx), so pass `jobs.waitFor` a `timeoutMs` of at least 35 min. It may answer
   * 409 · 40905 (a change of this question is still being confirmed; retry in a few seconds) and
   * 503 · 50303 while the organization's txs are busy (retry after Retry-After).
   */
  async bulkSetQuestionStatus(processId: string, req: SetQuestionsStatusRequest): Promise<EnqueuedResponse> {
    return this.fetch<EnqueuedResponse>(path`/processes/${processId}/questions/status`, {
      method: 'PUT',
      body: req,
    }).catch(handleError)
  }

  /**
   * Public read of one question (`GET /processes/{id}/questions/{questionId}`).
   * On `secretUntilTheEnd` questions `encryptionKeys` is absent until the
   * keykeepers publish — poll until present before encrypting a ballot.
   * Normalized like {@link get}: `READY` → `ONGOING`, choice meta folded on.
   * Managers (or a `voting:write` key) also get the open-value voter `results.memos`.
   */
  async getQuestion(processId: string, questionId: string): Promise<PublicQuestionResponse> {
    return this.fetch<PublicQuestionResponse>(path`/processes/${processId}/questions/${questionId}`)
      .then((q) => normalizeQuestionChoiceMeta({ ...q, status: normalizeQuestionStatus(q.status) }))
      .catch(handleError)
  }

  // ─── Voter CSP surface ──────────────────────────────────────────────────────
  // Public: the voter is identified by their `authToken`, never by an API key.

  /**
   * Auth step 0 — identify the participant. Returns a token; for auth-only
   * censuses that token is already verified, otherwise a 2FA challenge is sent
   * and the token must be confirmed via {@link authStep1}.
   */
  async authStep0(processId: string, body: AuthRequest): Promise<AuthResponse> {
    return this.fetch<AuthResponse>(path`/processes/${processId}/auth/0`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /** Auth step 1 — confirm the 2FA challenge (OTP) for the step-0 token. */
  async authStep1(processId: string, body: AuthChallengeRequest): Promise<AuthResponse> {
    return this.fetch<AuthResponse>(path`/processes/${processId}/auth/1`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /** Resend the challenge for an existing, non-verified auth token. */
  async resend(processId: string, body: AuthResendRequest): Promise<AuthResponse> {
    return this.fetch<AuthResponse>(path`/processes/${processId}/auth/resend`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * The voter's status for the process: census membership, weight and
   * per-question eligibility/vote status. Ineligibility is reported as
   * `belongsToProcess: false` with HTTP 200, not an error.
   */
  async check(processId: string, body: CheckMembershipRequest): Promise<ProcessCheckResponse> {
    return this.fetch<ProcessCheckResponse>(path`/processes/${processId}/check`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * Request the CSP signature over the voter's (ephemeral) address for one
   * question's on-chain election. `body.electionId` is the question's
   * `upstreamId`; each question can only be signed once.
   */
  async sign(processId: string, body: SignRequest): Promise<AuthResponse> {
    return this.fetch<AuthResponse>(path`/processes/${processId}/sign`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * Batch form of {@link sign}: one CSP signature per question of the process,
   * in a single call. Authorization is all-or-nothing — an unauthorized token
   * fails the whole request — while per-question failures come back inline as
   * `{ upstreamId, code, error }` entries in `signatures`, in request order.
   *
   * Prefer this over looping {@link sign} when casting a whole process: it is
   * one round trip, and you learn every failure before putting any vote on
   * chain. Match results by `upstreamId` rather than by position — a dropped
   * entry would otherwise shift every signature onto the wrong question.
   *
   * Not for anonymous censuses — those must use {@link blindPoint} +
   * {@link blindSign}, and this endpoint rejects them.
   */
  async signBatch(processId: string, body: SignBatchRequest): Promise<SignBatchResponse> {
    return this.fetch<SignBatchResponse>(path`/processes/${processId}/sign-batch`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * Round 1 of the anonymous (blind CSP) vote flow: ask the CSP for one blind
   * point R per question. The client blinds its CA bundle against R, then
   * calls {@link blindSign}.
   *
   * Idempotent per election — a repeat returns the same R, so a retry after a
   * network failure is safe. The returned `weight` is pinned here and salts
   * round 2: carry it verbatim into the bundle you blind and into the vote
   * transaction. `@vocdoni/api-voting`'s `signBlindCspBallots` drives both
   * rounds and the blinding for you.
   */
  async blindPoint(processId: string, body: BlindPointRequest): Promise<BlindPointResponse> {
    return this.fetch<BlindPointResponse>(path`/processes/${processId}/blind-point`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * Round 2 of the anonymous vote flow: the CSP signs the blinded messages
   * without being able to read them. Each result carries the raw
   * blind-signature scalar, which the client unblinds into the final `ProofCA`
   * signature.
   */
  async blindSign(processId: string, body: BlindSignRequest): Promise<BlindSignResponse> {
    return this.fetch<BlindSignResponse>(path`/processes/${processId}/blind-sign`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /** Get the voter's census weight for the process. */
  async weight(processId: string, body: UserWeightRequest): Promise<UserWeightResponse> {
    return this.fetch<UserWeightResponse>(path`/processes/${processId}/weight`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * Address, nullifier and timestamp per question the voter already cast
   * (others omitted). Needs the voter's verified CSP `authToken`.
   */
  async signInfo(processId: string, body: ConsumedAddressRequest): Promise<ProcessSignInfoResponse> {
    return this.fetch<ProcessSignInfoResponse>(path`/processes/${processId}/sign-info`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /**
   * Relay an already-signed vote. The target process is taken from the signed
   * envelope, so the relay endpoint is the flat, public `POST /vote`.
   */
  async vote(payload: RelayVoteRequest): Promise<RelayVoteResponse> {
    return this.fetch<RelayVoteResponse>('/vote', {
      method: 'POST',
      body: payload,
    }).catch(handleError)
  }

  /**
   * Relay a batch of already-signed votes in one call (`POST /votes`,
   * saas-backend#610) — at most 100. The batch is validated synchronously and
   * accepted or rejected AS A UNIT, so a rejection relays nothing: this closes
   * the half-voted window that per-envelope relaying leaves in a
   * multi-question process. Returns a single job for the whole batch; its
   * `result.votes` reports every envelope in request order (`processId` and
   * `nullifier` readable while pending, `voteID`/`error` once settled). The
   * job completes only when every envelope succeeded and fails otherwise —
   * a failed job still carries the per-vote outcomes.
   */
  async voteBatch(payload: RelayVotesRequest): Promise<RelayVoteResponse> {
    return this.fetch<RelayVoteResponse>('/votes', {
      method: 'POST',
      body: payload,
    }).catch(handleError)
  }

  /**
   * Check vote nullifiers against the chain (`POST /votes/verify`, public) —
   * at most 100 per call. One entry per nullifier, in request order, echoed as
   * bare lowercase hex. An unknown nullifier is `verified: false`; a chain the
   * backend cannot reach throws (500) rather than report "not voted".
   */
  async verifyVotes(nullifiers: string[]): Promise<VerifyVotesResponse> {
    return this.fetch<VerifyVotesResponse>('/votes/verify', {
      method: 'POST',
      body: { nullifiers },
    }).catch(handleError)
  }
}

/**
 * @deprecated The voter CSP methods were merged into {@link ElectionsClient},
 * which this now aliases exactly. Removed in the next major version.
 */
export const ProcessesCspClient = ElectionsClient
/** @deprecated Use {@link ElectionsClient}. Removed in the next major version. */
export type ProcessesCspClient = ElectionsClient
