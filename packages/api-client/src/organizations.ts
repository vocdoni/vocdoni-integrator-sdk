import type {
  AddMembersResponse,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreateGroupRequest,
  CreateManagedOrganizationRequest,
  CreateOrganizationRequest,
  DeleteManagedOrganizationResponse,
  DeleteMembersRequest,
  DeleteMembersResponse,
  IntegratorInfo,
  ListApiKeysResponse,
  ManagedOrganizationInfo,
  ManagedOrganizationsResponse,
  Organization,
  OrganizationCensusesResponse,
  OrganizationGroup,
  OrganizationGroupsResponse,
  OrganizationInfo,
  OrganizationMembersResponse,
  OrganizationMetaRequest,
  OrganizationMetaResponse,
  OrganizationRole,
  OrganizationSubscriptionInfo,
  OrganizationType,
  OrgMember,
  OrgMFAResponse,
  ProcessCheckoutResponse,
  SubscriptionPlan,
  UpdateGroupRequest,
  UpdateGroupResponse,
  UpdateManagedOrganizationRequest,
  UpsertOrgMemberResponse,
  WalletResponse,
  WalletTopUpRequest,
} from '@vocdoni/api-types'
import type { UpFetch } from 'up-fetch'
import { handleError } from './errors'
import { path } from './path'

export class OrganizationsClient {
  constructor(private readonly fetch: UpFetch) {}

  // ─── Organizations ────────────────────────────────────────────────────────

  async get(address: string): Promise<Organization> {
    return this.fetch<Organization>(path`/organizations/${address}`).catch(handleError)
  }

  async create(data: CreateOrganizationRequest): Promise<Organization> {
    return this.fetch<Organization>('/organizations', {
      method: 'POST',
      body: data,
    }).catch(handleError)
  }

  async update(address: string, data: Partial<CreateOrganizationRequest>): Promise<Organization> {
    return this.fetch<Organization>(path`/organizations/${address}`, {
      method: 'PUT',
      body: data,
    }).catch(handleError)
  }

  // ─── Integrator / managed organizations ───────────────────────────────────

  async getIntegratorInfo(): Promise<IntegratorInfo> {
    return this.fetch<IntegratorInfo>('/integrator').catch(handleError)
  }

  /** Each item carries `spendCapCents` and `spentCents` (see {@link ManagedOrganizationInfo}). */
  async listManaged(page?: number): Promise<ManagedOrganizationsResponse> {
    return this.fetch<ManagedOrganizationsResponse>('/integrator/organizations', {
      params: page !== undefined ? { page } : undefined,
    }).catch(handleError)
  }

  async createManaged(data: CreateManagedOrganizationRequest): Promise<OrganizationInfo> {
    return this.fetch<OrganizationInfo>('/integrator/organizations', {
      method: 'POST',
      body: data,
    }).catch(handleError)
  }

  /**
   * Set the managed org's spend cap (`null` = unlimited). Admin JWT or a `managed:write` key;
   * 404 if the org is not managed by the caller's integrator.
   */
  async updateManaged(orgAddress: string, body: UpdateManagedOrganizationRequest): Promise<ManagedOrganizationInfo> {
    return this.fetch<ManagedOrganizationInfo>(path`/integrator/organizations/${orgAddress}`, {
      method: 'PUT',
      body,
    }).catch(handleError)
  }

  async deleteManaged(orgAddress: string): Promise<DeleteManagedOrganizationResponse> {
    return this.fetch<DeleteManagedOrganizationResponse>(
      path`/integrator/organizations/${orgAddress}`,
      { method: 'DELETE' },
    ).catch(handleError)
  }

  // ─── Wallet ────────────────────────────────────────────────────────────────

  /**
   * Wallet balance and ledger via `GET /organizations/{address}/wallet`. Admin/Manager, or a
   * `quota:read` key of that same org (another org's key gets 403 40157). A managed org has
   * no wallet (403 40181): its integrator's pays.
   */
  async getWallet(address: string, params: { page?: number; limit?: number } = {}): Promise<WalletResponse> {
    const wallet = await this.fetch<WalletResponse>(path`/organizations/${address}/wallet`, { params }).catch(handleError)
    // An empty ledger arrives as `history: null`.
    return { ...wallet, history: wallet.history ?? [] }
  }

  /**
   * Open a wallet top-up via `POST /organizations/{address}/wallet/topup`. The balance moves only
   * when the verified webhook credits it. Admin JWT only.
   */
  async topUpWallet(address: string, body: WalletTopUpRequest): Promise<ProcessCheckoutResponse> {
    return this.fetch<ProcessCheckoutResponse>(path`/organizations/${address}/wallet/topup`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  // ─── Members (memberbase) ──────────────────────────────────────────────────

  async listMembers(address: string, page?: number): Promise<OrganizationMembersResponse> {
    return this.fetch<OrganizationMembersResponse>(path`/organizations/${address}/members`, {
      params: page !== undefined ? { page } : undefined,
    }).catch(handleError)
  }

  /**
   * Add members to the org memberbase. Subject to the plan's member quota.
   * With `{ async: true }` (or when the backend decides a large batch runs
   * async) the response carries a `jobId` — poll it via
   * `client.jobs.waitFor(jobId)` (progress in `job.result.added/total/progress`).
   */
  async addMembers(
    address: string,
    members: OrgMember[],
    opts: { async?: boolean } = {},
  ): Promise<AddMembersResponse> {
    return this.fetch<AddMembersResponse>(path`/organizations/${address}/members`, {
      method: 'POST',
      params: opts.async !== undefined ? { async: opts.async } : undefined,
      body: { members },
    }).catch(handleError)
  }

  /**
   * Create a member (no `id`, or an unused one) or update one. On an update a
   * field left out keeps its stored value; for `weight` only since
   * saas-backend v3.1.2, earlier ones reset it to `1`. Resolves to the
   * member's id, not the member — poll any `censusJobIds` via
   * `client.jobs.waitFor(jobId)`.
   */
  async upsertMember(address: string, member: OrgMember): Promise<UpsertOrgMemberResponse> {
    return this.fetch<UpsertOrgMemberResponse>(path`/organizations/${address}/members`, {
      method: 'PUT',
      body: member,
    }).catch(handleError)
  }

  async deleteMembers(address: string, body: DeleteMembersRequest): Promise<DeleteMembersResponse> {
    return this.fetch<DeleteMembersResponse>(path`/organizations/${address}/members`, {
      method: 'DELETE',
      body,
    }).catch(handleError)
  }

  // ─── Member groups ─────────────────────────────────────────────────────────

  async listGroups(address: string): Promise<OrganizationGroupsResponse> {
    return this.fetch<OrganizationGroupsResponse>(path`/organizations/${address}/groups`).catch(
      handleError,
    )
  }

  async createGroup(address: string, body: CreateGroupRequest): Promise<OrganizationGroup> {
    return this.fetch<OrganizationGroup>(path`/organizations/${address}/groups`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  async getGroup(address: string, groupId: string): Promise<OrganizationGroup> {
    return this.fetch<OrganizationGroup>(path`/organizations/${address}/groups/${groupId}`).catch(
      handleError,
    )
  }

  /** Resolves to `undefined` unless there are census resize jobs or errors to report. */
  async updateGroup(
    address: string,
    groupId: string,
    body: UpdateGroupRequest,
  ): Promise<UpdateGroupResponse | undefined> {
    return this.fetch<UpdateGroupResponse | undefined>(path`/organizations/${address}/groups/${groupId}`, {
      method: 'PUT',
      body,
    }).catch(handleError)
  }

  /** Resolves to `undefined` unless there are census resize jobs or errors to report. */
  async deleteGroup(address: string, groupId: string): Promise<UpdateGroupResponse | undefined> {
    return this.fetch<UpdateGroupResponse | undefined>(path`/organizations/${address}/groups/${groupId}`, {
      method: 'DELETE',
    }).catch(handleError)
  }

  /**
   * Require (or stop requiring) a second factor from every member of the organization. Admin
   * only; fails with `ApiErrorCode.StepUpRequired` until the session has stepped up.
   */
  async setMfaRequired(address: string, required: boolean): Promise<OrgMFAResponse> {
    return this.fetch<OrgMFAResponse>(path`/organizations/${address}/mfa`, {
      method: 'PUT',
      body: { required },
    }).catch(handleError)
  }

  async listGroupMembers(address: string, groupId: string): Promise<OrganizationMembersResponse> {
    return this.fetch<OrganizationMembersResponse>(
      path`/organizations/${address}/groups/${groupId}/members`,
    ).catch(handleError)
  }

  // ─── Scoped reads ──────────────────────────────────────────────────────────

  async listCensuses(address: string): Promise<OrganizationCensusesResponse> {
    return this.fetch<OrganizationCensusesResponse>(path`/organizations/${address}/censuses`).catch(
      handleError,
    )
  }

  async getSubscription(address: string): Promise<OrganizationSubscriptionInfo> {
    return this.fetch<OrganizationSubscriptionInfo>(
      path`/organizations/${address}/subscription`,
    ).catch(handleError)
  }

  // ─── Meta ──────────────────────────────────────────────────────────────────

  async getMeta(address: string): Promise<OrganizationMetaResponse> {
    return this.fetch<OrganizationMetaResponse>(path`/organizations/${address}/meta`).catch(handleError)
  }

  async addMeta(address: string, body: OrganizationMetaRequest): Promise<void> {
    return this.fetch<void>(path`/organizations/${address}/meta`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  async updateMeta(address: string, body: OrganizationMetaRequest): Promise<void> {
    return this.fetch<void>(path`/organizations/${address}/meta`, {
      method: 'PUT',
      body,
    }).catch(handleError)
  }

  async deleteMeta(address: string): Promise<void> {
    return this.fetch<void>(path`/organizations/${address}/meta`, { method: 'DELETE' }).catch(
      handleError,
    )
  }

  // ─── API keys (integrator) ─────────────────────────────────────────────────
  // Admin-only; API keys are integrator-only — the organization at `address`
  // must be enabled as an integrator (see {@link getIntegratorInfo}).

  /** Returns the org's API keys' metadata (never the secret). Admin-only. */
  async listApiKeys(address: string): Promise<ListApiKeysResponse> {
    return this.fetch<ListApiKeysResponse>(path`/integrator/organizations/${address}/apikeys`).catch(
      handleError,
    )
  }

  /**
   * Creates an API key for the organization at `address`. The org must be
   * enabled as an integrator. Valid scopes are a subset of: `quota:read`,
   * `managed:read`, `managed:write`, `voting:write`, `members:write`. The
   * response's `secret` (prefixed `vsk_`) is the plaintext key, returned only
   * once — it cannot be retrieved again.
   */
  async createApiKey(address: string, body: CreateApiKeyRequest): Promise<CreateApiKeyResponse> {
    return this.fetch<CreateApiKeyResponse>(path`/integrator/organizations/${address}/apikeys`, {
      method: 'POST',
      body,
    }).catch(handleError)
  }

  /** Permanently revokes the given API key. Admin-only. */
  async revokeApiKey(address: string, keyId: string): Promise<void> {
    return this.fetch<void>(path`/integrator/organizations/${address}/apikeys/${keyId}`, {
      method: 'DELETE',
    }).catch(handleError)
  }

  // ─── Reference data ────────────────────────────────────────────────────────

  async listRoles(): Promise<OrganizationRole[]> {
    return this.fetch<OrganizationRole[]>('/organizations/roles').catch(handleError)
  }

  async listTypes(): Promise<OrganizationType[]> {
    return this.fetch<OrganizationType[]>('/organizations/types').catch(handleError)
  }

  async listPlans(): Promise<SubscriptionPlan[]> {
    return this.fetch<SubscriptionPlan[]>('/plans').catch(handleError)
  }
}
