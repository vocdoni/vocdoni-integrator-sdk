// ─── Auth ────────────────────────────────────────────────────────────────────

/**
 * Response of `POST /auth/login` and `POST /auth/refresh`. The JWT plus its
 * expiry; there is no refresh token — `refresh()` re-issues using the current
 * token. `expirity` mirrors the API's (misspelled) field name.
 */
export interface AuthToken {
  token: string
  expirity: string
}

// ─── Account MFA ─────────────────────────────────────────────────────────────

/**
 * WebAuthn options and credentials cross the API as opaque JSON. The SDK never runs the
 * browser ceremony: pass `publicKey` to `navigator.credentials.create()/get()` and send the
 * credential's `toJSON()` back.
 */
export type WebAuthnJson = Record<string, unknown>

/** Second factors a sign-in challenge accepts: authenticator code, passkey, recovery code. */
export type MfaMethod = 'otp' | 'passkey' | 'recovery'

/**
 * Answer of `POST /auth/login` (and the Google `/oauth/exchange`) for an account with a second
 * factor: no token yet, only a single-use challenge to redeem with `auth.verifyMfa` or the passkey calls.
 */
export interface MfaChallenge {
  mfaRequired: true
  mfaToken: string
  methods: MfaMethod[]
  /** RFC3339. */
  expiresAt: string
}

/** Tells a login's {@link MfaChallenge} apart from its {@link AuthToken}. */
export function isMfaChallenge(res: AuthToken | MfaChallenge): res is MfaChallenge {
  return 'mfaRequired' in res && res.mfaRequired === true
}

/** Body of `POST /auth/mfa/verify`; `method` is `otp` or `recovery`. */
export interface MfaVerifyRequest {
  mfaToken: string
  method: Exclude<MfaMethod, 'passkey'>
  code: string
}

/** Session of a sign-in whose second factor verified. */
export interface MfaVerifyResponse extends AuthToken {
  /** A Google sign-in created the account. */
  registered?: boolean
  /** A Google sign-in linked the provider to the account. */
  linked?: boolean
  /** Present when a recovery code was used. */
  recoveryCodesLeft?: number
}

/** Body of `POST /auth/stepup`; raises the current session to a second-factor level. */
export interface StepUpRequest {
  method: Exclude<MfaMethod, 'passkey'>
  code: string
}

export interface MfaPasskeyVerifyRequest {
  mfaToken: string
  /** The `PublicKeyCredential` from `navigator.credentials.get()`, in its JSON form. */
  credential: WebAuthnJson
}

/** Options for a passkey assertion for a known account (sign-in challenge or `auth.mfaPasskeyOptions`). */
export interface PasskeyAssertionOptions {
  /** `PublicKeyCredentialRequestOptions` for `navigator.credentials.get()`. */
  publicKey: WebAuthnJson
}

/** Response of `POST /auth/passkey/options` (passwordless sign-in). */
export interface PasskeyLoginOptions extends PasskeyAssertionOptions {
  /** Opaque sealed ceremony, valid 5 minutes; send it back with the assertion. */
  ceremony: string
}

export interface PasskeyLoginRequest {
  ceremony: string
  credential: WebAuthnJson
}

/** Response of `POST /auth/stepup/passkey/options`. */
export interface StepUpPasskeyOptions extends PasskeyAssertionOptions {
  /** Single-use token of this step-up. */
  stepUpToken: string
  /** RFC3339. */
  expiresAt: string
}

export interface StepUpPasskeyRequest {
  stepUpToken: string
  credential: WebAuthnJson
}

/** Response of `POST /users/me/mfa/totp`: the pending secret, shown only here. */
export interface TotpEnrollResponse {
  /** Base32 secret for manual entry. */
  secret: string
  /** `otpauth://` URI with the same secret, for a QR code. */
  uri: string
  /** RFC3339; the pending secret lapses unless confirmed. */
  expiresAt: string
}

/** Body of `POST /users/me/mfa/totp/confirm`. */
export interface TotpConfirmRequest {
  /** 6-digit code from the authenticator app. */
  code: string
}

/** Session reissued once a factor is activated. */
export interface MfaActivationResponse extends AuthToken {
  /** Shown only here; absent when the account already holds a set. */
  recoveryCodes?: string[]
}

/** Response of `POST /users/me/mfa/recovery-codes`: every previous code stops working. */
export interface RecoveryCodesResponse {
  recoveryCodes: string[]
}

/** Response of `POST /users/me/mfa/passkeys/options`. */
export interface PasskeyRegistrationOptions {
  /** `PublicKeyCredentialCreationOptions` for `navigator.credentials.create()`. */
  publicKey: WebAuthnJson
}

/** Body of `POST /users/me/mfa/passkeys`. */
export interface PasskeyRegisterRequest {
  /** The `PublicKeyCredential` from `navigator.credentials.create()`, in its JSON form. */
  credential: WebAuthnJson
  /** At most 64 characters; the API uses "Passkey" when empty. */
  name?: string
}

/** A registered passkey. */
export interface PasskeyInfo {
  /** Credential id, base64url. */
  id: string
  name: string
  createdAt: string
  lastUsedAt?: string
}

/** The user's second-factor state, in `GET /users/me`. */
export interface UserMFAStatus {
  totp: boolean
  /** TOTP is paused after too many consecutive failures. */
  totpDisabled: boolean
  passkeys: PasskeyInfo[]
  recoveryCodesLeft: number
}

/** Body of `PUT /organizations/{address}/mfa`. */
export interface OrgMFARequest {
  required: boolean
}

export interface OrgMFAResponse {
  required: boolean
  updatedAt: string
  /** Id of the admin who last changed it. */
  updatedBy: number
}

export interface JWTPayload {
  sub: string
  iat: number
  exp: number
}

// ─── Organization ─────────────────────────────────────────────────────────────

/**
 * Locale-keyed text, e.g. `{ default: 'Acme', es: 'Acme SA' }`. The SaaS API
 * stores an organization's `name` / `description` / `logo` (shorthands for the
 * matching `meta[...]` keys) this way; the `default` key is the fallback locale.
 */
export type MultilingualText = Record<string, string>

/**
 * The full organization record the SaaS API returns from
 * `GET /organizations/{address}` — the `apicommon.OrganizationInfo` schema. The
 * API marks no field as required and omits absent ones, so everything past
 * `address` is optional.
 */
export interface Organization {
  /**
   * Organization address as a hex string. The swagger models this as a byte
   * array (`[]integer`), but the JSON the client sends and receives is the hex
   * string form, so it is typed as `string` here.
   */
  address: string
  /** Shorthand for `meta["name"]`; a locale map on read. */
  name?: MultilingualText
  /** Shorthand for `meta["description"]`; a locale map on read. */
  description?: MultilingualText
  /** Shorthand for `meta["logo"]`; a locale map on read. */
  logo?: MultilingualText
  website?: string
  /** Brand color in hex format. */
  color?: string
  /** Size category of the organization. */
  size?: string
  /** Organization type (see `GET /organizations/types`). */
  type?: string
  country?: string
  timezone?: string
  subdomain?: string
  communications?: boolean
  /** Whether this org is subscribed to the (free) integrator plan. */
  integrator?: boolean
  /** Whether every member must hold a second factor; set only for authenticated members. */
  requireMfa?: boolean
  /** Creation timestamp, RFC3339. */
  createdAt?: string
  /**
   * Integrator org (hex) that manages this org; absent for regular orgs. Lets
   * clients tell managed orgs apart from the user's own orgs.
   */
  managedBy?: string
  /** Arbitrary metadata; `name` / `description` / `logo` mirror `meta[...]`. */
  meta?: Record<string, unknown>
  /** Usage counters for the organization. */
  counters?: SubscriptionUsage
  /** Subscription details for the organization. */
  subscription?: SubscriptionDetails
  /** Parent organization when this is a sub-organization. */
  parent?: Organization
}

/**
 * Body of `POST /organizations` (and, as a `Partial`, `PUT /organizations/{address}`).
 * Mirrors the SaaS `apicommon.CreateOrganizationRequest`: the write shape of
 * {@link Organization} plus `provisionAccount`. On write, `name` / `description` /
 * `logo` accept a plain string (stored as `{ default: value }`) or a locale map.
 */
export interface CreateOrganizationRequest {
  name: string | MultilingualText
  description?: string | MultilingualText
  logo?: string | MultilingualText
  website?: string
  color?: string
  size?: string
  type?: string
  country?: string
  timezone?: string
  subdomain?: string
  communications?: boolean
  /**
   * Flags the org as an integrator, which can create managed organizations and
   * pays for their processes from its wallet.
   */
  integrator?: boolean
  meta?: Record<string, unknown>
  /** Opt-in to eagerly provision the on-chain account at creation (default false). */
  provisionAccount?: boolean
}

/**
 * Effective managed-resource quota for an integrator. A 0 in any field means unlimited.
 * @deprecated No longer returned since saas-backend#819: an integrator's spending is bounded by its wallet and per-org spend caps.
 */
export interface IntegratorLimits {
  maxManagedOrgs: number
  maxManagedProcesses: number
  maxVotes: number
  maxSMS: number
  maxEmails: number
}

export interface IntegratorUsage {
  managedOrgs: number
  /** @deprecated No longer returned since saas-backend#819: an integrator's spending is bounded by its wallet and per-org spend caps. */
  managedProcesses?: number
  sentVotes: number
  sentSMS: number
  sentEmails: number
}

/** Response of `GET /integrator`. */
export interface IntegratorInfo {
  enabled: boolean
  /**
   * Omitted when `enabled` is false (the org is not an integrator).
   * @deprecated No longer returned since saas-backend#819: an integrator's spending is bounded by its wallet and per-org spend caps.
   */
  limits?: IntegratorLimits
  usage: IntegratorUsage
}

// ─── Census ───────────────────────────────────────────────────────────────────

// How census members are sourced — determines how the backend creates the census.
// The backend derives the Vochain census protocol type from this + election options.
export type CensusSource = 'spreadsheet' | 'web3' | 'csp'

export interface Census {
  id: string
  source: CensusSource
  size: number
  uri?: string
}

/**
 * The richer SaaS census-management shape carried by a process.
 * Distinct from the voting-time {@link Census}: this describes how voters
 * authenticate (`authFields` / `twoFaFields`) and the census `type`, which is
 * what a login form needs. An empty/absent `twoFaFields` means an auth-only
 * census (step 0 already returns a verified token, no OTP).
 */
export interface CensusInfo {
  id?: string
  /** SaaS census auth type, e.g. "csp", "sms" — not a {@link CensusSource}. */
  type?: string
  /** Whether votes are weighted by the census. */
  weighted?: boolean
  size?: number
  /** Published census URI (from `published.uri`). */
  uri?: string
  /** Identity fields the voter must supply at auth step 0. */
  authFields?: string[]
  /** 2FA contact fields; empty/absent ⇒ auth-only census. */
  twoFaFields?: string[]
}

/**
 * Member-data fields a CSP census can authenticate on ({@link CensusSpec}); an auth-only
 * census (no 2FA) sets only `authFields`. `'password'` never identifies a member on its
 * own, so a census needs another auth or 2FA field next to it.
 */
export type OrgMemberAuthField = 'name' | 'surname' | 'memberNumber' | 'nationalId' | 'birthDate' | 'password'
/** Contact fields used for the 2FA OTP challenge. */
export type OrgMemberTwoFaField = 'email' | 'phone'

/** An org-level SaaS census record, as listed by `GET /organizations/{address}/censuses`. */
export interface OrganizationCensus {
  censusId: string
  type?: string
  orgAddress: string
  size?: number
  weighted?: boolean
  /**
   * Source member group, absent for org-wide censuses. Before saas-backend#606
   * org-wide censuses reported a fake all-zeros id here — no need to guard for
   * that anymore.
   */
  groupID?: string
  authFields?: OrgMemberAuthField[]
  twoFaFields?: OrgMemberTwoFaField[]
  /** Certificate census: voters prove their `nationalId` with a personal certificate (see {@link CensusSpec.certAuth}). */
  certAuth?: boolean
}

// ─── Election ─────────────────────────────────────────────────────────────────

export type ElectionStatus = 'READY' | 'PAUSED' | 'ENDED' | 'CANCELED' | 'UPCOMING'

/**
 * Per-question (on-chain election) status. Each question in a voting process is
 * a separate Vochain election, so its status follows the Vochain lifecycle.
 * Use {@link computeProcessStatus} (from `@vocdoni/api-client`) to derive a
 * combined status for the whole process.
 *
 * Wire caveat: the backend emits `READY` for a live question — the same
 * semantic state as `ONGOING`. `@vocdoni/api-client` normalizes it to
 * `ONGOING` on every process/question read (`normalizeQuestionStatus`), so
 * `READY` is deliberately not part of this union; raw wire data that skipped
 * the client may still carry it.
 */
export type QuestionStatus =
  | 'PROCESS_UNKNOWN'
  | 'UPCOMING'
  | 'ONGOING'
  | 'ENDED'
  | 'CANCELED'
  | 'PAUSED'
  | 'RESULTS'

/**
 * Language-keyed election text, e.g. `{ default: 'Hello', es: 'Hola' }`. The SaaS
 * API stores every human-facing string (titles, descriptions, choice labels) this
 * way and rejects a bare string; the `default` key is the fallback locale.
 */
export type MultiLangString = Record<string, string>

/**
 * Election text as accepted by the SDK: either a plain `string` — which the
 * client normalizes to `{ default: value }` before sending — or an explicit
 * {@link MultiLangString}. Responses always come back as a {@link MultiLangString}.
 */
export type LocalizedInput = string | MultiLangString

/**
 * Extended per-choice display info: an illustrative image and a longer
 * description, rendered by the "extended" choice presentation.
 *
 * The API has nowhere to store this on a choice (`db.Choice` is
 * `{Title, Value}`), so it lives in the parent question's free-form
 * {@link VotingProcessQuestion.metadata} bag under `choices`, keyed by choice
 * `value` — see {@link ChoiceMetadataEntry}. The client folds it back onto each
 * choice as {@link Choice.meta} on read.
 *
 * `description` and `image` are the keys the SDK's display components read;
 * the bag is open, so any other key a creator stored on the entry is carried
 * over verbatim for custom `QuestionChoice` slots to consume.
 */
export interface ChoiceMeta {
  description?: string
  image?: {
    default?: string
    thumbnail?: string
  }
  /** Creator-defined keys, passed through untouched. */
  [key: string]: unknown
}

/**
 * One entry of a question's `metadata.choices` array — the storage form of
 * {@link ChoiceMeta}, tied to a choice by its `value`.
 *
 * `image` is tolerated in both shapes on read: a plain URL string (what the
 * creation flows write) is normalized to `{ default: url }`, an explicit
 * `{ default, thumbnail }` object is passed through. Entries whose `value`
 * matches no choice of the question are ignored.
 *
 * `value` is the join key and is stripped when the entry is folded onto the
 * choice; every other key lands on {@link ChoiceMeta}.
 */
export interface ChoiceMetadataEntry {
  value: number
  description?: string
  image?: string | { default?: string; thumbnail?: string }
  /** Creator-defined keys, carried over to {@link ChoiceMeta} untouched. */
  [key: string]: unknown
}

export interface Choice {
  title: LocalizedInput
  value: number
  /**
   * Extended display info. **Response-only and client-derived**: the API stores
   * it on the parent question (`metadata.choices`, see
   * {@link ChoiceMetadataEntry}) and the client maps it here on read, so
   * setting it on a create/update request has no effect — write
   * `question.metadata.choices` instead.
   *
   * Absent when the question carries no `metadata.choices` entry for this
   * choice's `value`.
   */
  meta?: ChoiceMeta
  /**
   * Marks the one choice whose voters' memos manager reads return in
   * {@link QuestionResults.memos}. Singlechoice, multichoice or cumulative only.
   */
  openValue?: boolean
  /**
   * The explicit blank-vote choice: an active vote, not an empty ballot. Singlechoice or
   * multichoice only, never with `openValue`. A secret multichoice stores K = max(minChoices, 1)
   * trailing blanks; reads return all K. Needs saas-backend#963; older backends drop it silently.
   */
  blank?: boolean
}

export interface Question {
  title: LocalizedInput
  description?: LocalizedInput
  choices: Choice[]
}

export interface VoteType {
  maxCount: number
  maxValue: number
  maxVoteOverwrites: number
  costExponent: number
  uniqueChoices: boolean
  costFromWeight: boolean
  /** Smallest value any ballot field may take; absent or 0 means no minimum. See {@link BallotProtocol.minValue}. */
  minValue?: number
  /** Smallest total cost a ballot may have; absent or 0 means no minimum. See {@link BallotProtocol.minTotalCost}. */
  minTotalCost?: number
}

export interface ElectionType {
  /** Whether the process starts automatically at its start date. */
  autostart?: boolean
  interruptible: boolean
  /** Whether the census can grow after the process starts. */
  dynamicCensus?: boolean
  secretUntilTheEnd: boolean
  anonymous: boolean
  metadata?: { encrypted: boolean }
}

export interface Election {
  id: string
  /**
   * On-chain (Vochain) election id, 64-hex; this is the id the vote/sign/check
   * flow signs against. The top-level `id` is the Mongo ObjectID used to fetch
   * the process. In the `/processes` model it lives per question, on
   * `questions[i].upstreamId` ({@link VotingProcessQuestion}).
   *
   * Required: the CSP check/sign and the vote envelope are keyed by this id, and
   * the Mongo id is not a valid substitute.
   */
  address: string
  /** Vochain chain id the vote signs against, e.g. "vocdoni/DEV/36". */
  chainId?: string
  title: LocalizedInput
  description?: LocalizedInput
  header?: string
  status: ElectionStatus
  startDate: string
  endDate: string
  organizationId: string
  voteCount: number
  finalResults: boolean
  results?: string[][]
  /** Process census info (auth fields, type, size) — see {@link CensusInfo}. */
  census?: CensusInfo
  questions: Question[]
  voteType: VoteType
  electionType: ElectionType
  encryptionPublicKeys?: EncryptionKey[]
  /** Open-ended metadata stored by the creator — e.g. census.salt / census.fields / census.specs for spreadsheet elections, token.decimals for web3 elections */
  meta?: Record<string, unknown>
}

export interface EncryptionKey {
  index: number
  key: string
}

// ─── Election API ─────────────────────────────────────────────────────────────

/** Synchronous response of `POST /processes/{id}/publish` when already published. */
export interface PublishProcessResponse {
  /** On-chain (Vochain) process id, hex. */
  address: string
  status: string
}

/**
 * The writable status vocabulary of the question status routes
 * (`setQuestionStatus` / `bulkSetQuestionStatus`) — not the read-side
 * `ONGOING`. The legacy `PUT /process/{id}/status` it was named after is gone,
 * but consumers type those calls with `SetElectionStatusRequest['status']`.
 */
export interface SetElectionStatusRequest {
  status: 'ready' | 'paused' | 'ended' | 'canceled'
}

export interface ElectionListParams {
  /**
   * Owner organization address filter. The wire echoes it UNPREFIXED lowercase
   * hex; `@vocdoni/api-client` list items come back `0x`-prefixed (see
   * {@link VotingProcessBase.orgAddress}).
   */
  orgAddress: string
  status?: string
  page?: number
  limit?: number
  /**
   * Drafts filter (saas-backend#607). `true` → published processes only;
   * `false` → drafts only, **Manager/Admin required** (401 otherwise);
   * omitted → the caller's default view (anonymous sees published only, a
   * manager sees everything).
   *
   * Caveat: combining `published: false` with `status` returns nothing — a
   * draft's questions have no on-chain status yet and `status` matches on
   * that field.
   */
  published?: boolean
}

export interface BallotProtocol {
  costExponent: number
  costFromWeight: boolean
  maxCount: number
  maxTotalCost: number
  maxValue: number
  maxVoteOverwrites: number
  /**
   * Smallest value any ballot field may take; absent or 0 means no minimum.
   * Optional because APIs that predate it omit it.
   */
  minValue?: number
  /**
   * Smallest total cost a ballot may have, the cost being the sum of
   * `value ** costExponent` over its fields (`0 ** 0` is 1, so with
   * `costExponent: 0` it is the number of fields); absent or 0 means no minimum.
   * The chain rejects a plaintext ballot below it at submission but accepts an
   * encrypted one and drops it at tally, so `@vocdoni/ballot` checks it before
   * encoding. Optional because APIs that predate it omit it.
   */
  minTotalCost?: number
  /**
   * Every ballot field must carry a distinct value. Applied by the scrutinizer to
   * the **raw field values**, not to "the choices a voter picked" — so it is
   * unsatisfiable whenever there are fewer legal values than fields, and in
   * particular on the dense 0/1 layout (`maxValue: 1`, `maxCount > 1`), where a
   * ballot can only ever hold two distinct values. An unsatisfiable protocol
   * produces an election that accepts votes and tallies zeros; check one with
   * `unsatisfiableProtocolReason` from `@vocdoni/ballot` (which
   * `@vocdoni/api-client` runs on every create/update).
   */
  uniqueValues: boolean
}

export interface QuestionTypeSetup {
  maxChoices: number
  minChoices: number
  /**
   * ⚠️ Must be `false` for `"multichoice"`. The backend derives the **dense**
   * layout for that type (one 0/1 field per choice) yet still maps this flag onto
   * the on-chain `voteMode.uniqueValues`, which the scrutinizer applies to raw
   * field values — a 0/1 vector over more than two choices always repeats a value,
   * so every ballot is discarded at tally and the election reports zeros while
   * still counting `voteCount`. Both the API and `@vocdoni/api-client` reject it
   * on create/update rather than correcting it — a ranked ballot is expressed as a
   * raw {@link BallotProtocol} instead. Detect an already-created broken question
   * with `unsatisfiableQuestionReason` from `@vocdoni/ballot`.
   */
  uniqueChoices: boolean
}

/**
 * A question's on-chain tally, resolved live on read. Present on the single
 * reads (`GET /processes/{id}`, the public question read) for any published
 * question — `finalResults` marks live vs final. The inner `results` matrix is
 * absent until a tally exists (empty while a `secretUntilTheEnd` election is
 * still encrypted, or before any vote), so poll on an absent/empty matrix.
 * The list endpoint never resolves it (N+1 avoidance): absence in a LIST item
 * means "not resolved here", not "no results".
 */
export interface QuestionResults {
  voteCount?: number
  /** On-chain `maxCensusSize` of the question's election. */
  maxVoters?: number
  /** `true` once the on-chain tally is final; `false` while live. */
  finalResults?: boolean
  /**
   * Raw on-chain tally matrix (stringified big integers), one row per ballot
   * field: a single-choice question has one row indexed by choice value
   * (0..maxValue, so sparse choice values leave empty buckets); a multi-choice
   * question has one row per choice, each `[notSelected, selected]`.
   */
  results?: string[][]
  /**
   * Tally of the {@link Choice.blank} choice, in the same unit as `results` (weight on a weighted
   * census). Absent when the question has no blank choice or the tally isn't out yet.
   */
  blankVotes?: string
  /**
   * Least of `maxVoters`, the census size and the eligibility subset's size, in voters (not weight).
   * Live, so a revocation can drop it below `voteCount`. Manager/Admin-only; absent on legacy processes.
   */
  totalCensus?: number
  /**
   * Voters who logged in while eligible for the question, frozen at its close. Can be below `voteCount`.
   * Manager/Admin-only; absent on legacy processes and, transiently, when it can't be counted.
   */
  identifiedUsers?: number
  /**
   * Free-text memos of votes that picked the {@link Choice.openValue} choice.
   * Manager-only read (the memos are public on-chain), best effort: absent, not
   * empty, when there are none, on a chain error or while still encrypted.
   */
  memos?: string[]
}

export interface VotingProcessQuestion {
  id: string
  parentProcessId: string
  upstreamId?: string
  title: MultiLangString
  description?: MultiLangString
  choices: Choice[]
  /**
   * Per-question voter restriction (member ids). Only served to org
   * managers/admins (or a scoped API key) — the now-public process read strips
   * it for everyone else, so absence does not mean "unrestricted".
   */
  eligibleMemberIds?: string[]
  /** When this question was actually ended on-chain (ended early or cancelled). Serialized with `omitempty`. */
  endedAt?: string
  ballotProtocol: BallotProtocol
  /**
   * Named question type as stored — `"singlechoice"` / `"multichoice"` when
   * the question was created with one (see {@link VotingProcessQuestionType}),
   * empty for raw-`ballotProtocol` questions. Kept as `string` defensively.
   */
  type: string
  typeSetup?: QuestionTypeSetup
  secretUntilTheEnd: boolean
  status: QuestionStatus
  /**
   * Open-ended metadata stored by the creator. Its `choices` key is
   * SDK-recognized: an array of {@link ChoiceMetadataEntry} carrying each
   * choice's extended display info, which the client folds onto the matching
   * {@link Choice.meta} on read.
   */
  metadata?: Record<string, unknown>
  /**
   * On-chain vote-encryption public keys — only for `secretUntilTheEnd`
   * questions. Absent (not an empty array) until the keykeepers publish the
   * keys; treat absence as "not yet published" and poll before building an
   * encrypted ballot.
   */
  encryptionKeys?: EncryptionKey[]
  /**
   * Live on-chain tally — resolved only on the single reads for published
   * questions; see {@link QuestionResults} for the list-endpoint caveat.
   */
  results?: QuestionResults
}

/**
 * Inline census definition of a voting process. There is no census id / type /
 * uri over this API by design — the census "type" is inferred from
 * `authFields`/`twoFaFields` (every new-model census is CSP-backed), and
 * member management goes through the process-scoped routes
 * (`GET /processes/{id}/participants`, `PUT /processes/{id}/census`).
 */
export interface CensusSpec {
  authFields?: OrgMemberAuthField[]
  /**
   * Org member group the census was built from. Round-trips since
   * saas-backend#606: echoed back on process reads so a client can restore the
   * group a draft targeted. Absent (not a zero id) when the census is
   * organization-wide.
   */
  groupId?: string
  /**
   * Explicit member selection, as an alternative to `groupId`. Write-only: a
   * process read echoes the census config, not the member list it resolved to.
   */
  memberIds?: string[]
  twoFaFields?: OrgMemberTwoFaField[]
  weighted?: boolean
  /**
   * Anonymous (blind CSP) census. The CSP blind-signs a ballot it cannot read,
   * so it never learns which voter cast which vote — publish uses the CSP's
   * blind public key as census root and ballots carry a blind-salted CA proof.
   *
   * Set at create/update time and echoed back on reads. Voting an anonymous
   * process takes the two-round blind flow (`blindPoint` → `blindSign`), not
   * the plain single `sign`; `sign-info` reports neither address nor nullifier
   * for it. Unrelated to zk-SNARK anonymous voting: the vote envelope's
   * anonymous flag stays false.
   */
  anonymous?: boolean
  /**
   * Number of members in the census. Response-only (ignored on create/update);
   * for a published process it equals the on-chain `maxCensusSize` of its
   * whole-census questions. Serialized with `omitempty`, so `0` arrives absent.
   */
  size?: number
  /**
   * Whole-census total voting weight (sum of members' weights). Response-only;
   * equals `size` for a non-weighted census. Needed to turn per-answer weights
   * into percentages (e.g. results reports). Serialized with `omitempty`.
   */
  totalWeight?: number
  /**
   * Certificate census: voters prove their `nationalId` with a Spanish personal
   * certificate through the certificate gateway instead of typing it. Requires
   * `authFields` to be exactly `['nationalId']`; `twoFaFields` may add an email
   * or SMS code. Refused (40025) by a backend without certificate gateway keys.
   * Echoed on reads. Step 0 then takes `certCode` and `codeVerifier` (see
   * {@link AuthRequest}).
   */
  certAuth?: boolean
}

/** Per-question member eligibility restriction (subset of the process census). */
export interface EligibilitySpec {
  groupId?: string
  memberIds?: string[]
}

/**
 * Body of `POST /processes/census/validation` — a pre-flight check of a
 * {@link CensusSpec} against an organization's members, without creating
 * anything. On 400 (40037) the error `data` is a {@link CensusValidationErrorData};
 * narrow it with `isApiError(err, ApiErrorCode.InvalidData)` and `'duplicates' in err.data`.
 */
export interface ValidateProcessCensusRequest {
  orgAddress: string
  census: CensusSpec
}

/**
 * Response of `POST /processes/census/validation` when the census is usable.
 * The backend answers a bare JSON string (not an object); treat it as a
 * success signal only — failures come back as a 400 error instead.
 */
export type ValidateProcessCensusResponse = string

/**
 * Fields shared by both variants of {@link VotingProcessResponse}. Returned by
 * `GET /processes/{id}` and as the list items of `GET /processes` — both
 * **public** routes since saas-backend#599, draft-gated: published processes
 * are readable by anyone (with `eligibleMemberIds` stripped for non-managers);
 * drafts 404 on the single read and are filtered from the list unless the
 * caller is an org manager/admin or a scoped API key.
 */
export interface VotingProcessBase {
  /** Process id, a Mongo ObjectID (24-hex chars) — never a `0x…` hex id. */
  id: string
  /**
   * Owner organization address as UNPREFIXED lowercase hex on the wire. The
   * `@vocdoni/api-client` reads return it `0x`-prefixed (see
   * `normalizeOrganizationAddress`), like the other endpoints: compare through it.
   */
  orgAddress: string
  title: MultiLangString
  description?: MultiLangString
  header?: string
  streamUri?: string
  census: CensusSpec
  questions: VotingProcessQuestion[]
  /**
   * Vochain chain id votes must be signed against — vote signatures are
   * chain-id-bound (a mismatch makes the on-chain signer recovery diverge).
   * Serialized with `omitempty`.
   */
  chainId?: string
  /**
   * When the process was actually ended (stopped early or cancelled). Prefer
   * `endedAt ?? endDate` when displaying the end (`resolveEndDate` in
   * `@vocdoni/api-client` does this). Absence does not prove the
   * process ran to its schedule: it is also omitted while any published
   * question is still open or has no recorded `endedAt` yet (historical
   * processes only get it once their detail is first read). Per-question
   * values are on {@link VotingProcessQuestion.endedAt}. Serialized with
   * `omitempty`.
   */
  endedAt?: string
  /** Paid per-process add-ons; absent when none selected. */
  addOns?: ProcessAddOns
}

/**
 * A process that has not been published yet. Drafts can legitimately lack both
 * dates: `endDate` is optional at creation and `startDate` may be omitted to
 * mean "start immediately on publish". The backend serializes both with
 * `omitempty`, so absent means absent — do not synthesize values.
 */
export interface DraftVotingProcessResponse extends VotingProcessBase {
  published: false
  startDate?: string
  endDate?: string
}

/**
 * A published process. Publish validation hard-requires a future `endDate`, so
 * it is always present.
 *
 * Caveat: the `startDate` guarantee lands with saas-backend#586 (backfills
 * `startDate` at publish), merged 2026-07 — processes published before that
 * deploy may still omit `startDate`, so runtime consumers should stay
 * defensive about its absence when reading older processes.
 */
export interface PublishedVotingProcessResponse extends VotingProcessBase {
  published: true
  startDate: string
  endDate: string
  /** Process-wide counters: single read only, once every published question's results are read. */
  results?: VotingProcessResults
}

/**
 * Response of `GET /processes/{id}` (and list items of `GET /processes`),
 * discriminated on `published`: drafts may lack `startDate`/`endDate`;
 * published processes always carry them. Narrow on `published` before reading
 * the dates.
 */
export type VotingProcessResponse = DraftVotingProcessResponse | PublishedVotingProcessResponse

export interface VotingProcessListResponse {
  processes: VotingProcessResponse[]
  pagination: Pagination
}

/** Public read of a single question; returned by `GET /processes/{id}/questions/{qId}`. */
export interface PublicQuestionResponse {
  id: string
  parentProcessId: string
  upstreamId?: string
  title: MultiLangString
  description?: MultiLangString
  choices: Choice[]
  ballotProtocol?: BallotProtocol
  census?: CensusSpec
  type?: string
  typeSetup?: QuestionTypeSetup
  secretUntilTheEnd: boolean
  status: QuestionStatus
  /** When this question was actually ended on-chain (ended early or cancelled). Serialized with `omitempty`. */
  endedAt?: string
  metadata?: Record<string, unknown>
  /**
   * On-chain vote-encryption public keys — only for `secretUntilTheEnd`
   * questions. The field is absent (not an empty array) until the keykeepers
   * publish the keys, so treat absence as "not yet published" and poll before
   * building an encrypted ballot.
   */
  encryptionKeys?: EncryptionKey[]
  /**
   * Live on-chain tally, present for any published question — see
   * {@link QuestionResults}.
   */
  results?: QuestionResults
}

/** Per-question entry in `GET /processes/{id}/results` — a {@link QuestionResults} plus ids. */
export interface VotingProcessQuestionResults extends QuestionResults {
  questionId: string
  upstreamId?: string
}

/** A published process's counters across its questions. */
export interface VotingProcessResults {
  /**
   * Highest question `voteCount`: a lower bound on distinct voters. Questions may have different
   * electorates, so don't subtract it from the other counters to get abstentions.
   */
  voteCount: number
  /** Current census size; clamp differences at 0. Manager/Admin-only, absent when unreadable. */
  totalCensus?: number
  /** Distinct voters who logged in while eligible for any question. Manager/Admin-only. */
  identifiedUsers?: number
}

/**
 * Response of `GET /processes/{id}/results`: the {@link VotingProcessResults} flattened at the root
 * (absent on a legacy projection or with no question on chain), plus one entry per question.
 */
export interface VotingProcessResultsResponse extends Partial<VotingProcessResults> {
  id: string
  questions: VotingProcessQuestionResults[]
}

/** Response of `GET /processes/{id}/check` — publish-readiness dry-run. */
export interface VotingProcessValidateResponse {
  valid: boolean
  errors?: string[]
}

/**
 * Named question types the backend accepts — lowercase only. CamelCase
 * variants (`"singleChoice"`, `"multiChoice"`) are rejected with
 * `unsupported type` (error code 40037), and there is no `"approval"` type.
 */
export const VOTING_PROCESS_QUESTION_TYPES = ['singlechoice', 'multichoice'] as const

/** Named question type — see {@link VOTING_PROCESS_QUESTION_TYPES}. */
export type VotingProcessQuestionType = (typeof VOTING_PROCESS_QUESTION_TYPES)[number]

/**
 * Question input for {@link CreateVotingProcessRequest}. Each question carries
 * its own ballot protocol.
 *
 * Each question requires EITHER a named `type` OR a raw `ballotProtocol`;
 * omitting both is rejected with "a type or a ballotProtocol is required".
 * When both are given, `ballotProtocol` wins.
 */
export interface VotingProcessQuestionRequest {
  title: LocalizedInput
  description?: LocalizedInput
  choices?: Choice[]
  /** Raw ballot protocol; overrides `type` + `typeSetup` when both are given. */
  ballotProtocol?: BallotProtocol
  /** Per-question member eligibility restriction. */
  census?: EligibilitySpec
  /**
   * Named question type. Lowercase only — the backend rejects `"singleChoice"`
   * / `"multiChoice"` with `unsupported type` (40037). Required unless
   * `ballotProtocol` is given (which takes precedence over it).
   */
  type?: VotingProcessQuestionType
  /**
   * Type-specific configuration, required for `"multichoice"`: `1 <= maxChoices <=`
   * the choice count (the non-blank count with a `blank` choice), `minChoices <= maxChoices`.
   * `"singlechoice"` ignores it. Multichoice rejects `uniqueChoices`, see {@link QuestionTypeSetup.uniqueChoices}.
   */
  typeSetup?: QuestionTypeSetup
  secretUntilTheEnd?: boolean
  metadata?: Record<string, unknown>
}

/** Body of `POST /processes` and `PUT /processes/{id}` — flat process draft with per-question ballot protocols. */
export interface CreateVotingProcessRequest {
  /**
   * Owner organization address; the request tolerates the `0x` form (verified live).
   * The wire reads back UNPREFIXED, and `@vocdoni/api-client` reads return `0x`-prefixed
   * lowercase (see {@link VotingProcessBase.orgAddress}).
   */
  orgAddress: string
  census?: CensusSpec
  title: LocalizedInput
  description?: LocalizedInput
  header?: string
  streamUri?: string
  startDate?: string
  endDate?: string
  /**
   * PUT replaces the stored add-ons: an update that omits `addOns` clears them.
   * Turning branding/customUrl on for a draft paid without them is refused with 409 40177,
   * unless the org already paid that add-on.
   */
  addOns?: ProcessAddOns
  questions: VotingProcessQuestionRequest[]
}

/** Response of `POST /processes`. */
export interface CreateVotingProcessResponse {
  /** New process id — a Mongo ObjectID (24-hex chars), never a `0x…` hex id. */
  processId: string
}

/** Identifies one target question by id inside {@link SetQuestionsStatusRequest}. */
export interface QuestionStatusID {
  id: string
}

/** Body of `PUT /processes/{id}/questions/status` — bulk question status change. */
export interface SetQuestionsStatusRequest {
  status: string
  /** Questions to transition; omitted/empty targets every published question. */
  questions?: QuestionStatusID[]
}

// ─── Vote relay ───────────────────────────────────────────────────────────────

export interface RelayVoteRequest {
  /** Hex of a marshaled SignedTx whose inner Tx is a Vote envelope. */
  txPayload: string
}

export interface RelayVoteResponse {
  /** Async job id — poll GET /jobs/{jobId} for the resulting vote nullifier. */
  jobId: string
}

/**
 * Body of `POST /votes` (saas-backend#610) — batch relay of already-signed
 * votes, at most 100 per call. The whole batch is validated synchronously and
 * accepted or rejected as a unit (every payload must decode to a Vote for a
 * known process, all must belong to one organization, and the queue must have
 * room for all): a rejected batch relays NOTHING, closing the half-voted
 * window of per-envelope relaying. Returns 202 with a single job covering the
 * batch — its {@link JobResult.votes} reports every envelope in request order.
 */
export interface RelayVotesRequest {
  /** Signed vote transactions, at most 100. */
  votes: RelayVoteRequest[]
}

/** Body of `POST /votes/verify` — at most 100 nullifiers (hex, with or without `0x`). */
export interface VerifyVotesRequest {
  nullifiers: string[]
}

/**
 * One nullifier's outcome in {@link VerifyVotesResponse}. Everything beyond
 * `verified` comes from the on-chain vote and is absent when it was not found.
 */
export interface VerifiedVote {
  /** The nullifier that was checked, echoed back as bare lowercase hex. */
  nullifier: string
  /** Whether the chain has a vote with this nullifier. */
  verified: boolean
  /** On-chain election id the vote belongs to (hex). */
  processId?: string
  /** Block the vote was registered in. */
  blockHeight?: number
  /** When the vote was registered on chain (RFC 3339). */
  date?: string
  /** Hash of the transaction that carried the vote (hex). */
  txHash?: string
}

/**
 * Response of `POST /votes/verify` — one entry per requested nullifier, in
 * request order. An unknown nullifier is `verified: false`; a chain that cannot
 * be reached fails the whole call instead.
 */
export interface VerifyVotesResponse {
  votes: VerifiedVote[]
}

// ─── Jobs (async transaction outcomes) ─────────────────────────────────────────

export type JobStatus = 'pending' | 'completed' | 'failed'

export type JobType =
  | 'org_members'
  | 'census_participants'
  | 'publish_process'
  | 'set_process_status'
  | 'set_process_census'
  | 'relay_vote'
  | 'relay_votes'
  | 'publish_voting_process'

/**
 * One envelope's outcome in a `relay_votes` batch job, index-aligned with the
 * {@link RelayVotesRequest.votes} that created it. `processId` and `nullifier`
 * are derived from the signed envelope and seeded at job creation, so they are
 * readable while the entry is still `pending`; `voteID` (the chain-assigned
 * id) or `error` arrive when the entry settles.
 */
export interface VoteJobResult {
  processId: string
  nullifier: string
  status: JobStatus
  voteID?: string
  error?: string
}

/**
 * One question's outcome in a `set_process_status` or `set_process_census` job,
 * in target order. On a census update, `noOp: true` means no tx was sent because
 * the election was no longer open on chain or already had the room.
 */
export interface QuestionJobResult {
  questionId: string
  status?: JobStatus
  error?: string
  noOp?: boolean
}

/** Unified job result — each field is only populated by the job types that produce it. */
export interface JobResult {
  address?: string
  status?: string
  /** Vote nullifier — present once a relay_vote job completes. */
  voteID?: string
  /**
   * Vote nullifier, derived from the signed envelope and seeded at job
   * creation (relay_vote) — readable while the job is still pending, unlike
   * `voteID` which the chain assigns on success.
   */
  nullifier?: string
  /** Voting process id the relayed vote targets — seeded at creation (relay_vote). */
  processId?: string
  /**
   * Per-envelope outcomes of a `relay_votes` batch, in request order. The job
   * completes when every entry succeeded and fails otherwise — read this array
   * (also present on a failed job) for the per-vote truth.
   */
  votes?: VoteJobResult[]
  /**
   * Per-question outcomes of status-change and census-update jobs, in target
   * order. A census-update job fails if any resize failed; the others still
   * apply and the job error names each failed question.
   */
  questions?: QuestionJobResult[]
  /** Members/census rows imported so far — produced by member/census import jobs. */
  added?: number
  /** Total rows to import — produced by member/census import jobs. */
  total?: number
  /** added / total * 100 — produced by member/census import jobs. */
  progress?: number
}

export interface JobStatusResponse {
  jobId: string
  status: JobStatus
  type: JobType
  result?: JobResult
  errors?: string[]
}

export interface EnqueuedResponse {
  jobId: string
}

// ─── CSP voter auth ─────────────────────────────────────────────────────────────
// The CSP / two-factor voter-auth flow lives on the process-scoped
// /processes/{processId}/* routes: a single verified authToken is reused across
// every election (question) of the process.
// Note: `weight` is wire-encoded as a hex string (e.g. "2a" === 42).

/** Auth step 0/1 bodies are free-form (they vary by census auth type). */
/**
 * Auth step 0 — identify the participant. Pass every field the census requires
 * in this one object; the census `authFields` lists which ones (one or several,
 * e.g. just `memberNumber`, or `name` + `surname` + `birthDate`). Extra fields
 * are ignored. For auth-only censuses (no 2FA) step 0 already returns a verified
 * token.
 */
export interface AuthRequest {
  name?: string
  surname?: string
  memberNumber?: string
  nationalId?: string
  birthDate?: string
  email?: string
  phone?: string
  /**
   * Client hash of the member password (64 lowercase hex, never the plaintext), required
   * when the census `authFields` include `'password'`; the same value {@link OrgMember.password}
   * was set with: `lowercase_hex(SHA-256(UTF-8("vocdoni-member-password:" + "0x" +
   * lowercase(orgAddress without any "0x") + ":" + trim(password).normalize("NFC"))))`.
   * NFC makes accented passwords hash alike whichever Unicode form they were typed in.
   * Test vector: org `0x00000000000000000000000000000000000000AA` and `s3cret` hash to
   * `2f7e83a0b19a82fa9a5dc6ecc6ff44ec82679ea87012a7187bd3313366bf277e`.
   * `hashMemberPassword` from `@vocdoni/api-client` computes it.
   * A wrong password answers 401 with error code 40802, like login data that matches no participant;
   * a malformed hash is 40005.
   */
  password?: string
  /**
   * Certificate census only (`census.certAuth`): the single-use code the
   * certificate gateway returned to the voting page in the URL fragment
   * (`#certCode=`). Sent with {@link codeVerifier} and, when the census has 2FA,
   * the email or phone; no other login field. An unknown, expired, used or
   * foreign code, or a wrong verifier, answers 40802.
   */
  certCode?: string
  /** PKCE verifier (43–128 base64url characters) of the `codeChallenge` sent to the gateway. */
  codeVerifier?: string
}

/** Auth step 1 — confirm the 2FA challenge. Not used by auth-only censuses. */
export interface AuthChallengeRequest {
  authToken: string
  /** Challenge solution(s); the OTP is `authData[0]`. */
  authData: string[]
}


/** Shared response shape of the auth, resend and sign endpoints. */
export interface AuthResponse {
  authToken?: string
  /** Hex CSP signature — present on the sign response. */
  signature?: string
  /** Hex-encoded census weight. */
  weight?: string
  /**
   * Certificate census, step 0 only: a stable reference of the voter on the
   * process (lowercase hex sha256), the same on every login. `auth0` binds the
   * tab's pending votes to it.
   */
  voterRef?: string
  /**
   * Server-provided resend cooldown in milliseconds; present on step-0 and
   * resend success responses when a code is pending. `0` means the voter may
   * resend immediately; absent when no code is pending (auth-only census or
   * the code has already been confirmed).
   */
  coolDownTime?: number
}

export interface AuthResendRequest {
  authToken: string
  email?: string
  phone?: string
}

/** Body of `POST /processes/{id}/check` (`handlers.CheckMembershipRequest`). */
export interface CheckMembershipRequest {
  authToken: string
  /** Optional Vochain election id filter; the check reports all questions without it. */
  electionId?: string
}

/** Why a question is not votable now, set only when {@link ProcessQuestionStatus.votableNow} is false. */
export type QuestionNotVotableReason =
  | 'not_in_census'
  | 'not_eligible'
  | 'zero_weight'
  | 'not_published'
  | 'canceled'
  | 'closed'
  | 'signature_limit_reached'
  | 'not_started'
  | 'paused'
  | 'unavailable'

/**
 * Why a sign request refused a ballot. Per ballot the backend sends not_eligible, closed, canceled,
 * not_started, paused or unknown_election; the whole-request reasons are not_in_census, zero_weight and unavailable.
 */
export type SignRefusalReason = QuestionNotVotableReason | 'unknown_election'

/** One ballot a sign request refused; `index` is its position in the request. */
export interface SignRefusal {
  index: number
  /** The refused ballot's election id, as sent (hex, no `0x`). */
  upstreamId: string
  reason: SignRefusalReason | (string & {})
}

/**
 * `data` of a refused `sign`, `sign-batch`, `blind-point` or `blind-sign`: `reason` when the
 * whole request is refused, `ballots` (every refused ballot, in request order) otherwise. Never both.
 */
export interface SignRefusalData {
  reason?: SignRefusalReason | (string & {})
  ballots?: SignRefusal[]
}

/** One question's eligibility/vote status in {@link ProcessCheckResponse}. */
export interface ProcessQuestionStatus {
  questionId: string
  /** Vochain election id of the question (64-hex). */
  upstreamId?: string
  /** Whether the voter is eligible for this question (eligibility subset). */
  canVote: boolean
  /**
   * Whether the voter's vote for this question is on chain. A backend without
   * {@link hasSigned} reports "the CSP signed" here instead. An anonymous census
   * always reports `false` on a backend with `hasSigned`: verify its nullifier
   * through `POST /votes/verify`.
   */
  hasVoted: boolean
  /**
   * Whether the CSP authorized (signed) a vote for this question. It may not be
   * on chain: compare with {@link hasVoted}. The only signal for an anonymous
   * census. Absent on a backend that predates it.
   */
  hasSigned?: boolean
  /**
   * Whether a sign request made now would pass every CSP check, so the question
   * can be voted right now. `false` only when it cannot (see {@link reason}).
   * Absent on a backend that predates it: unknown, not `false`.
   */
  votableNow?: boolean
  /** Why {@link votableNow} is `false`. Set only then. Absent on a backend that predates it. */
  reason?: QuestionNotVotableReason | (string & {})
}

/**
 * Response of `POST /processes/{id}/check` — the voter's status for a voting
 * process: census membership, weight, and per-question eligibility/vote status.
 * Ineligibility is reported as `belongsToProcess: false` with HTTP 200, not an
 * error.
 */
export interface ProcessCheckResponse {
  belongsToProcess: boolean
  questions: ProcessQuestionStatus[]
  /** Hex-encoded census weight. */
  weight?: string
}

export interface SignRequest {
  authToken: string
  electionId: string
  /** Hex address to be signed by the CSP. */
  payload: string
  /** Blinding R point — only used by blind-salted censuses. */
  tokenR?: string
}

// ─── Batch signing (plain + blind) ────────────────────────────────────────────

/**
 * Why a ballot could not be signed, in {@link SignBatchResult} and
 * {@link BlindPointResult}. Stable and machine-readable; the accompanying
 * `error` is a human string that may change.
 *
 * Retryable: `already_signing` (a concurrent request holds the lock),
 * `sign_failed` (transient signer/storage failure) and
 * `invalid_blinded_message` (re-blind against the SAME blind point — the
 * one-time nonce is not consumed). Terminal: `already_consumed`,
 * `auth_invalid` (re-authenticate), `address_mismatch`,
 * `blind_request_missing` (request a blind point first).
 */
export type SignFailureCode =
  | 'already_consumed'
  | 'already_signing'
  | 'auth_invalid'
  | 'address_mismatch'
  | 'sign_failed'
  | 'blind_request_missing'
  | 'invalid_blinded_message'

/** One ballot of a {@link SignBatchRequest}. */
export interface SignBatchBallot {
  /** Vochain election id of the question (64-hex). */
  upstreamId: string
  /** Hex address to be signed by the CSP for this question. */
  address: string
}

/**
 * Body of `POST /processes/{id}/sign-batch` (saas-backend#634) — the batch
 * form of {@link SignRequest}: one auth token, one ballot per question, signed
 * in a single call. Authorization is all-or-nothing; per-question failures
 * come back inline in the response.
 */
export interface SignBatchRequest {
  authToken: string
  ballots: SignBatchBallot[]
}

/**
 * One ballot's outcome in a batch sign. Exactly one of `signature` and `code`
 * is set. Also the element type of {@link BlindSignResponse}, where
 * `signature` is the raw blind-signature scalar to unblind rather than a
 * ready-to-use CSP signature.
 */
export interface SignBatchResult {
  /** Vochain election id of the question (64-hex). */
  upstreamId: string
  /** Hex CSP signature, on success. */
  signature?: string
  /** Hex-encoded census weight the ballot was signed with, on success. */
  weight?: string
  code?: SignFailureCode
  error?: string
}

/**
 * Response of `POST /processes/{id}/sign-batch` — one result per ballot, in
 * request order. Match entries by `upstreamId` rather than by position: a
 * dropped entry would otherwise shift every signature onto the wrong ballot.
 */
export interface SignBatchResponse {
  signatures: SignBatchResult[]
}

/**
 * Body of `POST /processes/{id}/blind-point` — round 1 of the anonymous (blind
 * CSP) flow. For each named on-chain election the CSP issues a fresh blind
 * point R the client blinds its CA bundle against. Atomic and idempotent: a
 * repeat for the same election returns the same R.
 */
export interface BlindPointRequest {
  authToken: string
  /** Vochain election ids (64-hex) of the questions to be voted. */
  electionIds: string[]
}

/**
 * One election's round-1 outcome. Exactly one of `tokenR` and `code` is set.
 * The `weight` is pinned here and salts round 2 — carry it verbatim into the
 * CA bundle, or the signature will not verify on chain.
 */
export interface BlindPointResult {
  /** Vochain election id of the question (64-hex). */
  upstreamId: string
  /** Blind point R, hex, compressed (33 bytes). */
  tokenR?: string
  /** Hex-encoded census weight authorized for this election. */
  weight?: string
  code?: SignFailureCode
  error?: string
}

/** Response of `POST /processes/{id}/blind-point` — one point per election, in request order. */
export interface BlindPointResponse {
  points: BlindPointResult[]
}

/** One ballot of a {@link BlindSignRequest}. */
export interface BlindSignBallot {
  /** Vochain election id of the question (64-hex). */
  upstreamId: string
  /** Hex blinded CA-bundle hash, blinded against this election's round-1 `tokenR`. */
  blindedMessage: string
}

/**
 * Body of `POST /processes/{id}/blind-sign` — round 2. The voter address is
 * never sent; that is what keeps the ballot unlinkable.
 */
export interface BlindSignRequest {
  authToken: string
  ballots: BlindSignBallot[]
}

/**
 * Response of `POST /processes/{id}/blind-sign` — one result per ballot, in
 * request order. Each `signature` is the raw blind-signature scalar; the client
 * unblinds it into the final `ProofCA` signature.
 */
export interface BlindSignResponse {
  signatures: SignBatchResult[]
}

export interface UserWeightRequest {
  authToken: string
}

export interface UserWeightResponse {
  /** Hex-encoded census weight. */
  weight?: string
}

// ─── Consumed address (sign-info) ──────────────────────────────────────────────

export interface ConsumedAddressRequest {
  authToken: string
}

/** One question's consumed voting info in {@link ProcessSignInfoResponse}. */
export interface QuestionConsumedAddress {
  questionId: string
  /** Vochain election id of the question (64-hex). */
  upstreamId: string
  /**
   * Ephemeral address that consumed the question's election. Absent for an
   * anonymous ({@link CensusSpec.anonymous}) census — the CSP never learns it.
   */
  address?: string
  /**
   * Vote nullifier. Absent for an anonymous census: with no address the CSP
   * cannot derive it, so an anonymous voter has no server-side way to recover
   * its vote id across reloads.
   */
  nullifier?: string
  /** Consumption timestamp. */
  at: string
}

/**
 * Response of `POST /processes/{id}/sign-info` — the voter's consumed
 * addresses/nullifiers across a voting process, one entry per question the
 * voter has already cast (questions not voted are omitted).
 */
export interface ProcessSignInfoResponse {
  consumed: QuestionConsumedAddress[]
}

/**
 * Member field the admin participants lookup can match on
 * (`GET /processes/{id}/participants?field=&value=`). Note this is narrower
 * than {@link OrgMemberAuthField}: name/surname/birthDate are not queryable.
 */
export type ProcessParticipantLookupField = 'email' | 'phone' | 'memberNumber' | 'nationalId'

/**
 * One question's voted status for a matched participant — `hasVoted` is true
 * when the member's vote is on chain, `hasSigned` when the CSP authorized it.
 * Questions not yet published (no `upstreamId`) are omitted from the list.
 */
export interface ProcessParticipantQuestionVote {
  questionId: string
  /** Vochain election id of the question (64-hex). */
  upstreamId?: string
  /** Whether the member's vote is on chain. */
  hasVoted: boolean
  /** Whether the CSP authorized a vote for the member. Absent on older backends. */
  hasSigned?: boolean
}

/** A matched org member that is also a participant of the process census. */
export interface ProcessParticipantEntry {
  memberId: string
  name?: string
  surname?: string
  email?: string
  memberNumber?: string
  questions: ProcessParticipantQuestionVote[]
}

/**
 * Response of `GET /processes/{id}/participants?field=&value=` — org members
 * matching the lookup that are participants of the process census, with their
 * per-question voted status. Manager/Admin only. Empty when none match.
 */
export interface ProcessParticipantsResponse {
  participants: ProcessParticipantEntry[]
}

/**
 * Response of `PUT /processes/{id}/census` — the number of members added to
 * the census synchronously, plus the async job id that raises each published
 * election's `maxCensusSize` on-chain. `jobId` is absent when no election can
 * grow: only READY/PAUSED questions are resized, so e.g. a process whose
 * elections already ended returns 200 with no job. Callers must skip
 * `jobs.waitFor` when `jobId` is absent. Only published processes can have their
 * census extended; drafts are edited through `PUT /processes/{id}` instead (409
 * otherwise).
 */
export interface UpdateProcessCensusResponse {
  jobId?: string
  added: number
  errors?: string[]
}

// ─── Pagination ─────────────────────────────────────────────────────────────────

export interface Pagination {
  totalItems: number
  previousPage: number | null
  currentPage: number
  nextPage: number | null
  lastPage: number
}

// ─── Organizations (full SaaS shape) ───────────────────────────────────────────
// The integrator / managed-org flows use the same `apicommon.OrganizationInfo`
// schema as {@link Organization}. Kept as an alias so existing call sites keep
// working without duplicating the field list.

export type OrganizationInfo = Organization

/**
 * Body of `POST /integrator/organizations` — creates a managed organization.
 * Same shape as {@link CreateOrganizationRequest} plus `ownerEmail`; setting
 * `integrator: true` on the underlying org-create fields opts the new managed
 * org into the free integrator plan.
 */
export type CreateManagedOrganizationRequest = CreateOrganizationRequest & {
  /**
   * Optionally assign an existing user (by email) as the managed org's admin,
   * defaults to the calling user.
   */
  ownerEmail?: string
}

/** A managed org as its integrator sees it. `spendCapCents` null = unlimited; `spentCents` = what its processes hold debited now. */
export interface ManagedOrganizationInfo extends OrganizationInfo {
  spendCapCents: number | null
  spentCents: number
}

export interface ManagedOrganizationsResponse {
  organizations: ManagedOrganizationInfo[]
  pagination?: Pagination
}

/** Body of `PUT /integrator/organizations/{orgAddress}`. Required, the only key; `null` lifts the cap, negative is a 400. */
export interface UpdateManagedOrganizationRequest {
  spendCapCents: number | null
}

// ─── Pay-per-process billing ──────────────────────────────────────────────────
// All amounts are EUR cents, VAT excluded.

/** Paid per-process options. 2FA add-ons are not here: they derive from census twoFaFields. */
export interface ProcessAddOns {
  signedCertificate?: boolean
  customUrl?: boolean
  branding?: boolean
}

export type QuoteLineKind =
  | 'base'
  | 'emailTwoFA'
  | 'smsTwoFA'
  | 'signedCertificate'
  | 'customUrl'
  | 'branding'
  | 'minimumCharge'

export interface QuoteLine {
  kind: QuoteLineKind | (string & {})
  description: string
  amountCents: number
}

/** `quoteRecommended`: census > 15 000. `quoteRequired`: census > 50 000, no price at all (`lines` [], `totalCents` 0 is NOT free) and nothing can be paid self-service. */
export interface ProcessQuote {
  lines: QuoteLine[]
  totalCents: number
  quoteRecommended: boolean
  quoteRequired: boolean
}

export type ProcessPaymentStatus = 'pending' | 'failed' | 'paid' | 'refunded'

/** `GET /processes/{id}/price` and `GET /pricing`. `paymentStatus` absent when no payment exists (always absent on `/pricing`). */
export interface ProcessPriceResponse extends ProcessQuote {
  currency: string
  paymentStatus?: ProcessPaymentStatus
}

/** Query of the public `GET /pricing` calculator. `voters` >= 1. */
export interface PricingParams {
  voters: number
  emailTwoFA?: boolean
  smsTwoFA?: boolean
  signedCertificate?: boolean
  customUrl?: boolean
  branding?: boolean
}

/** `returnURL`: Stripe appends the session id. */
export interface ProcessCheckoutRequest {
  returnURL: string
  locale?: string
}

/** Embedded Stripe checkout of a wallet top-up. */
export interface ProcessCheckoutResponse {
  clientSecret: string
  sessionId: string
  amountCents: number
  currency: string
}

export interface ProcessPaymentStatusResponse {
  status: ProcessPaymentStatus
  amountCents: number
  currency: string
  paidAt?: string
  sessionStatus?: 'open' | 'complete' | 'expired' | (string & {})
  sessionPaymentStatus?: 'paid' | 'unpaid' | 'no_payment_required' | (string & {})
}

export interface ProcessCensusCheckoutRequest {
  censusSize: number
  /** Stripe appends the session id. */
  returnURL: string
  locale?: string
}

export type WalletLedgerKind = 'topup' | 'payment' | 'creditBack' | 'refund'

/** `amountCents` is signed as applied (negative for payment/refund). `processOrgAddress`: the managed org a payment was for. */
export interface WalletLedgerEntry {
  id: string
  orgAddress: string
  amountCents: number
  kind: WalletLedgerKind | (string & {})
  processId?: string
  processOrgAddress?: string
  createdAt: string
}

export interface WalletResponse {
  balanceCents: number
  currency: string
  history: WalletLedgerEntry[]
  pagination: Pagination
}

/** €1–€100 000 (100–10 000 000 cents); Stripe Tax adds VAT on top. */
export interface WalletTopUpRequest {
  amountCents: number
  /** Stripe appends the session id. */
  returnURL: string
  locale?: string
}

/**
 * Backend error codes (the `code` of an API error): the pay-per-process billing
 * flow and the CSP voter and census-validation routes.
 */
export const ApiErrorCode = {
  IntegratorOrgCannotOwnProcess: 40174, // 403
  InsufficientWalletBalance: 40175, // 402, integrator wallet short for a managed org's debit
  QuoteRequired: 40176, // 422, census > 50 000
  PaymentSessionConflict: 40177, // 409, checkout open/completing, draft already paid, payment being refunded, add-on after payment
  PaymentRequired: 40178, // 402, standard org wallet short at publish, or census growth past the paid price
  ManagedOrgHasNoWallet: 40181, // 403
  MaxWritersReached: 40182, // 400, 5 admins/managers incl. pending invites
  SpendCapReached: 40183, // 402
  InvalidData: 40037, // 400, census validation carries CensusValidationErrorData
  CensusParticipantNotFound: 40029, // 404, older backends' answer for an unknown CSP participant
  CspAuthFailed: 40802, // 401, unknown participant or wrong credentials (same answer by design)
  VerificationMaxAttempts: 40017, // 400, rate limited, carries RateLimitedData
  AttemptCooldown: 40103, // 401, cooldown between attempts, carries AttemptCooldownData
  ZeroWeightVoter: 40801, // 401, the voter's census weight is zero
  QuestionChangePending: 40905, // 409, a status or end-date change of the question is being confirmed; retry in a few seconds
  InvalidBallot: 40187, // 400, the relay refuses a plaintext ballot that breaks its question's rules
  Maintenance: 50304, // 503, writes refused during scheduled maintenance window
  MfaChallengeInvalid: 40168, // 401, the mfaToken or passkey ceremony is invalid, used or expired
  MfaThrottled: 40169, // 429, too many attempts; see retryAfterMs
  MfaInvalidCode: 40186, // 401, wrong TOTP or recovery code
  MfaMethodUnavailable: 40192, // 403, the account has no such factor, or TOTP is paused
  PasskeyCeremonyFailed: 40193, // 401, the passkey assertion or attestation was refused
  StepUpRequired: 40194, // 401, repeat with auth.stepUp / the step-up passkey calls, then retry
  SessionExpired: 40195, // 401, sign in again
  OrgRequiresMfaEnroll: 40196, // 403, the organization requires MFA and the user has no factor
  OrgRequiresMfaStepUp: 40197, // 403, the organization requires MFA; prove the factor in this session
  MfaRequiredByOrg: 40198, // 409, an organization of the user requires MFA, so the last factor cannot be removed
  MfaUnavailable: 50306, // 503, the server has no MFA configuration
  NotSupported: 40025, // 400, not supported for this request (no provider or keys on the backend, or this number/account); err.message says which
} as const

export type ApiErrorCode = (typeof ApiErrorCode)[keyof typeof ApiErrorCode]

/** 40178 data at publish: the quote flattened plus the wallet balance and what it lacks. */
export interface PaymentRequiredData extends ProcessQuote {
  balanceCents: number
  shortfallCents: number
}

/** 40178 data on census growth past the paid envelope; buy it with `censusCheckout(processId, { censusSize })`. */
export interface CensusGrowthQuote {
  processId: string
  lines: QuoteLine[]
  totalCents: number
  paidCents: number
  dueCents: number
  censusSize: number
  currency: string
  balanceCents: number
  shortfallCents: number
}

export interface InsufficientWalletBalanceData {
  requiredCents: number
  availableCents: number
}

export interface SpendCapReachedData {
  capCents: number
  spentCents: number
  requiredCents: number
}

/** 40017 data: seconds until the rate-limit window resets (at least 1). Absent on some answers. */
export interface RateLimitedData {
  retryAfter: number
}

/** 40103 data: cooldown between attempts, in milliseconds. */
export interface AttemptCooldownData {
  coolDownTime: number
}

/**
 * 40037 data on `POST /processes/census/validation`. `null` stands for an empty
 * list. A refused blind round's 40037 carries a {@link SignRefusalData}; others carry no data.
 */
export interface CensusValidationErrorData {
  /** Members that pass the check. */
  memberIds: string[] | null
  /** Members whose chosen fields collide with another member's. */
  duplicates: string[] | null
  /** Members lacking a chosen field. */
  missingData: string[] | null
  /** Requested member ids matching no organization member (explicit `memberIds` only). */
  notFound: string[] | null
}

/**
 * The `data` each error code carries. Codes typed `| undefined` can arrive
 * without data (e.g. 40183 when the backend cannot re-read the wallet). Read a sign
 * refusal with api-client's `signRefusal()`: it also covers 40037 `unavailable`.
 */
export interface ApiErrorDataByCode {
  40001: SignRefusalData | undefined
  40017: RateLimitedData | undefined
  40018: SignRefusalData | undefined
  // A blind round's refusal also arrives as 400 40037 (`{ reason: 'unavailable' }`).
  40037: CensusValidationErrorData | SignRefusalData | undefined
  40103: AttemptCooldownData
  40175: InsufficientWalletBalanceData
  40178: PaymentRequiredData | CensusGrowthQuote
  40183: SpendCapReachedData | undefined
  40801: SignRefusalData | undefined
}

// ─── Organization members (memberbase) ──────────────────────────────────────────

export interface OrgMember {
  /** Internal member id (member UID); assigned by the backend. */
  id?: string
  email?: string
  phone?: string
  memberNumber?: string
  nationalId?: string
  name?: string
  surname?: string
  birthDate?: string
  /**
   * Census weight as a decimal string (`"42"`), unlike the hex weights of the
   * CSP voter routes. Defaults to `1`; only a weighted census uses it.
   */
  weight?: string
  /**
   * Write-only client hash of the member password ({@link AuthRequest.password}); plaintext
   * is a 400. Stored argon2-hashed, never returned; on update `''` clears it, omitting keeps it.
   */
  password?: string
  /** Read-only: whether the member has a password. Ignored on writes. */
  hasPassword?: boolean
  other?: Record<string, unknown>
}

export interface AddMembersRequest {
  members: OrgMember[]
}

/** Response of `POST /organizations/{address}/members`. Async for large batches. */
export interface AddMembersResponse {
  added: number
  /** `null` when there is nothing to report, including on async adds. */
  errors?: string[] | null
  /** Present when the add runs asynchronously — poll via `GET /jobs/{jobId}` (`jobs.waitFor`). */
  jobId?: string
  /**
   * Jobs raising the on-chain `maxCensusSize` of live elections whose census
   * just grew, one per organization — poll each via `jobs.waitFor`. Only
   * reported by synchronous adds: absent on an async one even when a live
   * census grew.
   */
  censusJobIds?: string[]
}

/** Response of `PUT /organizations/{address}/members`: the id, not the member. */
export interface UpsertOrgMemberResponse {
  /** The created or updated member's id. */
  id: string
  /**
   * Jobs raising the on-chain `maxCensusSize` of the elections a new member
   * grew — poll each via `jobs.waitFor`.
   */
  censusJobIds?: string[]
  /**
   * Per-census problems that did not stop the member from being written: it
   * exists either way, but may be missing from a live census or lack the
   * on-chain room to vote.
   */
  errors?: string[]
}

export interface OrganizationMembersResponse {
  members: OrgMember[]
  pagination?: Pagination
}

export interface DeleteMembersRequest {
  ids?: string[]
  all?: boolean
}

export interface DeleteMembersResponse {
  count: number
  /**
   * Jobs raising the on-chain `maxCensusSize` of elections whose questions the
   * deletion opened to the whole census — poll each via `jobs.waitFor`.
   */
  censusJobIds?: string[]
  /** Resize problems that did not stop the deletion. */
  errors?: string[]
}

// ─── Organization member groups ─────────────────────────────────────────────────
// Uploading members auto-creates the "All members" auto group, listed first.

export interface OrganizationGroup {
  id: string
  title?: string
  description?: string
  memberIds?: string[]
  censusIds?: string[]
  membersCount?: number
  /** The auto-generated "All members" group (cannot be deleted/edited). */
  isAutoGroup?: boolean
  createdAt?: string
  updatedAt?: string
}

export interface OrganizationGroupsResponse {
  groups: OrganizationGroup[]
  pagination?: Pagination
}

export interface CreateGroupRequest {
  title: string
  description?: string
  /** Optional when `includeAllMembers` is true. */
  memberIds?: string[]
  includeAllMembers?: boolean
}

export interface CreateGroupResponse {
  id: string
}

export interface UpdateGroupRequest {
  title?: string
  description?: string
  addMembers?: string[]
  removeMembers?: string[]
}

/**
 * Response of `PUT` and `DELETE /organizations/{address}/groups/{groupId}`
 * when there is something to report; a bare OK (`undefined`) otherwise.
 */
export interface UpdateGroupResponse {
  /** Jobs raising the on-chain `maxCensusSize` of elections whose census grew or reopened. */
  censusJobIds?: string[]
  /** Per-census problems that did not stop the group change. */
  errors?: string[]
}

export interface ListGroupMembersResponse {
  members: OrgMember[]
  pagination?: Pagination
}

// ─── API keys (integrator) ──────────────────────────────────────────────────────

export interface CreateApiKeyRequest {
  label: string
  /** Subset of: quota:read, managed:read, managed:write, voting:write, members:write. */
  scopes: string[]
  expiresAt?: string
}

export interface ApiKeyInfo {
  id: string
  label: string
  prefix: string
  scopes: string[]
  createdBy: string
  createdAt: string
  lastUsedAt?: string
  expiresAt?: string
  revoked: boolean
}

/** Returned once at creation — `secret` is never retrievable again. */
export interface CreateApiKeyResponse extends ApiKeyInfo {
  secret: string
}

export interface ListApiKeysResponse {
  apiKeys: ApiKeyInfo[]
}

// ─── Organization meta ──────────────────────────────────────────────────────────

export interface OrganizationMetaRequest {
  meta: Record<string, unknown>
}

export interface OrganizationMetaResponse {
  meta: Record<string, unknown>
}

// ─── Misc reads ─────────────────────────────────────────────────────────────────

export interface OrganizationAddresses {
  addresses: string[]
  /**
   * Organizations the session cannot act on because they require MFA: `enroll` (no factor yet)
   * or `stepup` (factor not proven in this session). Omitted when none.
   */
  mfaBlocked?: Record<string, 'enroll' | 'stepup'>
}

export interface JobsResponse {
  jobs: JobStatusResponse[]
  pagination?: Pagination
}

export interface OrganizationRole {
  role: string
  name: string
  organizationWritePermission: boolean
  processWritePermission: boolean
}

export interface OrganizationType {
  type: string
  name: string
}

export interface OrganizationCensusesResponse {
  censuses: OrganizationCensus[]
}

export interface SubscriptionDetails {
  planId: string
  startDate: string
  renewalDate: string
  lastPaymentDate: string
  active: boolean
  email: string
}

export interface SubscriptionUsage {
  /** Number of voting processes created. */
  processes: number
  /** Number of emails sent. */
  sentEmails: number
  /** Number of SMS messages sent. */
  sentSMS: number
  /** Number of votes relayed. */
  sentVotes: number
  /** Number of sub-organizations created. */
  subOrgs: number
  /** Number of users in the organization. */
  users: number
}

/** A subscription plan (`GET /plans`). Nested limit objects are left open-ended. */
export interface SubscriptionPlan {
  id: string
  name: string
  monthlyPrice: number
  yearlyPrice: number
  default: boolean
  organization?: unknown
  votingTypes?: unknown
  features?: unknown
  integratorLimits?: unknown
}

export interface OrganizationSubscriptionInfo {
  subscriptionDetails: SubscriptionDetails
  usage: SubscriptionUsage
  plan: SubscriptionPlan
}

export interface DeleteManagedOrganizationResponse {
  address: string
}

// ─── Service info ─────────────────────────────────────────────────────────────

/**
 * Response of the public `GET /info` — service version, Go build version, and
 * the Vocdoni chain id.
 *
 * `chainId` here is the service's CURRENT Vochain chain id — NOT necessarily
 * the chain id a given process's votes must sign against: a process published
 * before a chain migration signs against its own, older chain id. Always read
 * `chainId` off the (public) process read itself.
 */
export interface InfoResponse {
  chainId: string
  version: string
  goVersion: string
  /** Scheduled downtime window, present until it ends (RFC 3339 strings). */
  maintenance?: { from: string; until: string }
}

// ─── Client config ────────────────────────────────────────────────────────────

export interface ApiClientConfig {
  apiUrl: string
  authToken?: string | (() => string | null | undefined) | (() => Promise<string | null | undefined>)
  /**
   * Language for backend-rendered content, including OTP emails/SMS.
   * Sent as ?lang= on each request; sync/async getters are resolved each time.
   * Unset or empty values use the backend fallback.
   */
  lang?: string | (() => string | null | undefined) | (() => Promise<string | null | undefined>)
}
