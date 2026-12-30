import {
  type AcceptBuildInput,
  type BuildAcceptanceRecord,
  normalizeBuildAcceptanceRecord,
} from './build-acceptance';
import type { WebsitePageGroup } from './config';
/**
 * Control API client (PRD 12, 22). The only write path out of Pulse.
 *
 * Pulse calls the tenant-scoped routes with the tenant token (Secret
 * pulse-secrets key CONTROL_API_TOKEN, synced from Secret Manager
 * tenant--<slug>--CONTROL_API_TOKEN). Anything the API does not offer yet is
 * reported as `notAvailable` so the UI can say "coming via the Control API"
 * instead of touching the cluster (the legacy Kubernetes / Secret Manager
 * writes were removed from this image).
 */
import { getConfig } from './config';
import {
  type ControlApiAuditEvent,
  ControlApiError,
  type ControlApiRequest,
  type ControlApiTelemetry,
  type ControlApiTenant,
  normalizePublisherConfirmation,
  normalizeSiteReviewCompare,
  normalizeSiteReviewHistory,
  normalizeSiteReviewInventory,
  normalizeSiteReviewStatus,
  normalizeTeamsPackage,
  PENDING_ACTIONS,
  type PendingAction,
  type PublisherConfirmation,
  REQUEST_KINDS,
  type RequestKind,
  type SitePromoteResult,
  type SiteReviewCompare,
  type SiteReviewHistory,
  type SiteReviewInventory,
  type SiteReviewStatus,
  type TeamsPackage,
  type TeamsPackageMeta,
} from './control-api-types';
import type { GithubGovernanceDashboard } from './github-governance';
import type {
  AssistantProviderId,
  ModelAuthDirectiveParams,
  ModelAuthDirectiveType,
  ModelAuthProviderKind,
  ModelAuthTenant,
} from './model-auth';
import { type SpecialistAuditView, specialistAuditEvents } from './specialist-audit';
import type { SpecialistChannel, SpecialistChannelState } from './specialist-channel';
import type { SpecialistPlankaSeat, SpecialistPlankaSeatState } from './specialist-planka-seat';

/** `POST /api/tenants/:slug/model-auth/default-model` answer (C90.1): the draft fleet PR that was opened or reused. */
export interface DefaultModelProposal {
  slug: string;
  family: ModelAuthProviderKind;
  model: string;
  from: string | null;
  path: string;
  key: string;
  pr: { number: number; url: string; branch: string; sha: string; reused: boolean; draft: boolean };
}

/**
 * `POST /api/tenants/:slug/model-auth/default-model/save` answer (Casey 2026-11-19): the hub Save. The Control API
 * re-runs the C90.1 checks, opens the one-key fleet pull request and merges it itself once its checks are green
 * (the fleet hubAgent.mergeWhenGreen grant) — `merged` is false only when those checks were still pending past its
 * bounded wait, in which case the pull request stays open (never a draft) and `reason` says so. For `hub-assistant`,
 * preferences persist directly in Control API (`persisted: true`) with no fleet pull request.
 */
export interface DefaultModelSave {
  slug: string;
  family: ModelAuthProviderKind | AssistantProviderId;
  provider?: string;
  model: string;
  modelId?: string;
  from: string | null;
  path?: string;
  key?: string;
  pr?: {
    number: number;
    url: string;
    branch: string;
    sha: string;
    reused: boolean;
    draft: boolean;
  };
  merged: boolean;
  persisted?: boolean;
  state?: string;
  applied?: boolean;
  reconciled?: boolean;
  outstanding?: string[];
  currentModel?: string | null;
  requestedModel?: string | null;
  continueOutsideRequest?: boolean;
  mergeSha?: string | null;
  reason?: string | null;
  mergeClass?: string;
  approval?: string;
  /** `hub` writes hub/agents-values.yaml and names the seats. `spoke` writes spokes/<slug>/values.yaml. `hub-assistant` persists to Control API. */
  target?: 'hub' | 'spoke' | 'hub-assistant';
  seats?: string[];
  unchanged?: string[];
  failoverOrder?: AssistantProviderId[];
  defaultModels?: Record<string, string>;
}

export * from './control-api-types';

export interface SpecialistApproval {
  page?: string;
  hubPage?: string;
  approver?: string;
  spokeAdminGroup?: boolean;
  relay?: string;
}

export interface SpecialistRow {
  id: string;
  status: string;
  spec?: {
    name?: string;
    description?: string;
    modelTier?: string;
    dataAccess?: string[];
    extraTools?: string[];
    delegate?: string;
    channel?: SpecialistChannel | null;
    plankaSeat?: SpecialistPlankaSeat | null;
  };
  proposal?: {
    extraTools?: string[];
    spendCapUsd?: number;
    channel?: SpecialistChannel | null;
    channelRequestedBy?: string | null;
    plankaSeat?: SpecialistPlankaSeat | null;
    plankaSeatRequestedBy?: string | null;
  } | null;
  channelState?: SpecialistChannelState | null;
  plankaSeat?: SpecialistPlankaSeatState | null;
  spendCapUsd?: number;
  idle?: boolean;
  lastActivityAt?: string | null;
  createdAt?: string;
}

export interface ControlApiClientOptions {
  baseUrl?: string;
  token?: string;
  slug?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface TenantSpendBucket {
  spendUsd?: number;
  requests?: number;
  tokens?: { prompt?: number; completion?: number; total?: number };
}

/** `GET /api/tenants/:slug/spend`. Dollars are LiteLLM metered spend, not a subscription price. */
export interface TenantSpend {
  since?: string;
  until?: string;
  windowSpendUsd?: number;
  requests?: number;
  byPersona?: Record<string, TenantSpendBucket>;
  byModel?: Record<string, TenantSpendBucket>;
  truncated?: boolean;
}

export class ControlApiClient {
  readonly baseUrl: string;
  readonly slug: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: ControlApiClientOptions = {}) {
    const cfg = opts.baseUrl && opts.slug ? null : getConfig();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    this.baseUrl = (opts.baseUrl ?? cfg!.controlApi.url).replace(/\/+$/, '');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    this.slug = opts.slug ?? cfg!.tenant.slug;
    this.token = opts.token ?? (process.env.CONTROL_API_TOKEN ?? '').trim();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  get configured(): boolean {
    return Boolean(this.token);
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    opts: { headers?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<T> {
    if (!this.token) throw new ControlApiError(0, 'CONTROL_API_TOKEN not configured', path);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(opts.headers ?? {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
        cache: 'no-store',
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = `${res.status}`;
        let errBody: Record<string, unknown> | null = null;
        try {
          const j = JSON.parse(text) as { error?: string; message?: string };
          if (j && typeof j === 'object' && !Array.isArray(j))
            errBody = j as Record<string, unknown>;
          msg = j.error ?? j.message ?? msg;
        } catch {
          msg = text.slice(0, 200) || msg;
        }
        throw new ControlApiError(res.status, msg, path, errBody);
      }
      return (text ? JSON.parse(text) : null) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private tenantPath(suffix = ''): string {
    return `/api/tenants/${encodeURIComponent(this.slug)}${suffix}`;
  }

  getTenant(): Promise<ControlApiTenant> {
    return this.call<ControlApiTenant>('GET', this.tenantPath());
  }

  getGithubGovernance(repos?: string): Promise<GithubGovernanceDashboard> {
    const q = new URLSearchParams();
    if (repos?.trim()) q.set('repos', repos.trim());
    const qs = q.toString();
    return this.call<GithubGovernanceDashboard>(
      'GET',
      this.tenantPath(`/github/governance${qs ? `?${qs}` : ''}`),
    );
  }

  getTelemetry(history = 20): Promise<ControlApiTelemetry> {
    return this.call<ControlApiTelemetry>('GET', this.tenantPath(`/telemetry?history=${history}`));
  }

  listAudit(opts: { event?: string; limit?: number } = {}): Promise<ControlApiAuditEvent[]> {
    const q = new URLSearchParams();
    if (opts.event) q.set('event', opts.event);
    q.set('limit', String(opts.limit ?? 50));
    return this.call<ControlApiAuditEvent[]>('GET', this.tenantPath(`/audit?${q}`));
  }

  async listSpecialistAudit(): Promise<SpecialistAuditView> {
    const body = await this.call<unknown>('GET', this.tenantPath('/specialist-audit'));
    if (
      !body ||
      typeof body !== 'object' ||
      typeof (body as { ingestConfigured?: unknown }).ingestConfigured !== 'boolean'
    )
      throw new Error('Specialist audit configuration unavailable');
    return {
      ingestConfigured: (body as { ingestConfigured: boolean }).ingestConfigured,
      events: specialistAuditEvents(body, this.slug),
    };
  }

  /**
   * Subscription model sign-in status (MS04, contract model-auth v1). The tenant's own account email is included
   * (MS04b); spoke Pulse shows it to pulse-admins only (lib/model-auth.ts spokeTile).
   */
  getModelAuth(): Promise<ModelAuthTenant> {
    return this.call<ModelAuthTenant>('GET', this.tenantPath('/model-auth'));
  }

  /** LiteLLM window spend for this tenant (`GET /api/tenants/:slug/spend`). `since` is `24h`, `7d`, or an ISO time. */
  getSpend(since = '24h'): Promise<TenantSpend> {
    const q = new URLSearchParams();
    if (since) q.set('since', since);
    return this.call<TenantSpend>('GET', this.tenantPath(`/spend?${q}`));
  }

  /**
   * Start a model sign-in, sign-out or status refresh for this tenant (MS04b). The Control API admits only the three
   * model-auth types for a tenant token, on its own slug; `actor` names the signed-in pulse-admin for the audit.
   */
  createModelAuthDirective(input: {
    type: ModelAuthDirectiveType;
    reason: string;
    params: ModelAuthDirectiveParams;
    actor?: { email: string; name?: string } | null;
  }): Promise<unknown> {
    return this.call<unknown>('POST', this.tenantPath('/directives'), {
      type: input.type,
      reason: input.reason,
      params: input.params,
      ...(input.actor ? { actor: input.actor } : {}),
    });
  }

  /**
   * Subscription default-model picker (C90.1): ask the Control API to open a DRAFT fleet pull request that sets this
   * spoke's `sidecar.modelAuthChain.<family>Model`. The Control API checks the model against the signed-in
   * subscription's list and the running gateway image; it never merges, syncs or restarts anything.
   */
  proposeDefaultModel(input: {
    family: ModelAuthProviderKind;
    model: string;
    target?: 'hub' | 'spoke';
  }): Promise<DefaultModelProposal> {
    return this.call<DefaultModelProposal>('POST', this.tenantPath('/model-auth/default-model'), {
      family: input.family,
      model: input.model,
      ...(input.target ? { target: input.target } : {}),
    });
  }

  /**
   * The hub subscription default Save (Casey 2026-11-19): set this spoke's one `sidecar.modelAuthChain.<family>Model`
   * fleet key. Unlike proposeDefaultModel this is called with the signed-in hub admin's own token (the Control API
   * admits only a hub-realm hub-admin human on the save route; the tenant token keeps the draft Propose change): the
   * Control API re-runs the C90.1 checks and returns promptly with a pending status when review or checks are
   * outstanding while gated merge processing continues outside the HTTP request.
   */
  saveDefaultModel(input: {
    family: ModelAuthProviderKind | AssistantProviderId;
    model: string;
    target?: 'hub' | 'spoke';
  }): Promise<DefaultModelSave> {
    return this.call<DefaultModelSave>(
      'POST',
      this.tenantPath('/model-auth/default-model/save'),
      {
        family: input.family,
        model: input.model,
        ...(input.target ? { target: input.target } : {}),
      },
      { timeoutMs: Math.max(this.timeoutMs, 45_000) },
    );
  }

  /** Saved per-role subscription overrides and the models this gateway can serve. */
  readRoleModels(): Promise<{
    slug: string;
    roles: string[];
    roleModels: Record<string, string>;
    options: { id: string; family: string }[];
  }> {
    return this.call('GET', this.tenantPath('/model-auth/role-models'));
  }

  /** Set one role to a subscription ref, or `inherit` to clear it. */
  saveRoleModel(input: { role: string; model: string | null }): Promise<{
    slug: string;
    role: string;
    model: string | null;
    roleModels: Record<string, string>;
    inherited: boolean;
  }> {
    return this.call('POST', this.tenantPath('/model-auth/role-models'), {
      role: input.role,
      model: input.model,
    });
  }

  /** One directive of this tenant (the caller keeps only model-auth ones: lib/model-auth.ts directiveView). */
  getDirective(id: string): Promise<unknown> {
    return this.call<unknown>('GET', this.tenantPath(`/directives/${encodeURIComponent(id)}`));
  }

  /** Cancel a running model sign-in of this tenant (the Control API refuses other directive types with 404). */
  cancelModelAuthDirective(
    id: string,
    actor?: { email: string; name?: string } | null,
  ): Promise<unknown> {
    return this.call<unknown>(
      'POST',
      this.tenantPath(`/directives/${encodeURIComponent(id)}/cancel`),
      actor ? { actor } : {},
    );
  }

  listRequests(): Promise<ControlApiRequest[]> {
    return this.call<ControlApiRequest[]>('GET', this.tenantPath('/requests'));
  }

  async createRequest(input: {
    kind: RequestKind;
    summary: string;
    payload?: Record<string, unknown>;
  }): Promise<ControlApiRequest> {
    if (!REQUEST_KINDS.includes(input.kind))
      throw new ControlApiError(
        400,
        `unknown request kind ${input.kind}`,
        this.tenantPath('/requests'),
      );
    if (!input.summary?.trim())
      throw new ControlApiError(400, 'summary is required', this.tenantPath('/requests'));
    return this.call<ControlApiRequest>('POST', this.tenantPath('/requests'), {
      kind: input.kind,
      summary: input.summary.trim().slice(0, 500),
      payload: input.payload ?? {},
    });
  }

  // ---- Website review read model (plan 2.2; tenant token, requests:read) ----

  async getSiteReviewStatus(): Promise<SiteReviewStatus> {
    return normalizeSiteReviewStatus(
      await this.call<unknown>('GET', this.tenantPath('/site-review')),
    );
  }

  /** Inventory rows; page groups travel as `groups=<id>:<glob>,<id>:<glob>`. */
  async getSiteReviewInventory(groups: WebsitePageGroup[] = []): Promise<SiteReviewInventory> {
    const q = groups.length
      ? `?${new URLSearchParams({ groups: groups.map((g) => `${g.id}:${g.glob}`).join(',') })}`
      : '';
    // Cold, the Control API reads one file per page from GitHub (9 s seen on brightwire); a warm or stale answer is
    // immediate. Wait longer than the default so the panel shows the list instead of a timeout.
    return normalizeSiteReviewInventory(
      await this.call<unknown>('GET', this.tenantPath(`/site-review/inventory${q}`), undefined, {
        timeoutMs: Math.max(this.timeoutMs, 30_000),
      }),
    );
  }

  async getSiteReviewHistory(
    opts: { env?: 'dev' | 'prod'; route?: string } = {},
  ): Promise<SiteReviewHistory> {
    const q = new URLSearchParams();
    if (opts.env) q.set('env', opts.env);
    if (opts.route) q.set('route', opts.route);
    const qs = q.toString();
    return normalizeSiteReviewHistory(
      await this.call<unknown>('GET', this.tenantPath(`/site-review/history${qs ? `?${qs}` : ''}`)),
    );
  }

  async compareSiteReview(a: string, b: string): Promise<SiteReviewCompare> {
    return normalizeSiteReviewCompare(
      await this.call<unknown>(
        'GET',
        this.tenantPath(`/site-review/compare?${new URLSearchParams({ a, b })}`),
      ),
    );
  }

  /**
   * Non-blocking promote-current-dev step (`POST /api/tenants/:slug/site-promote`).
   * `start` opens or reuses the exact-SHA promotion PR (or files directly when dev is on main).
   * `continue` checks the merge gate once; green merges and files a needs-human site-publish.
   */
  promoteSite(input: {
    action: 'start' | 'continue';
    sha?: string | null;
    pr?: number | null;
  }): Promise<SitePromoteResult> {
    const body: Record<string, unknown> = { action: input.action };
    if (input.sha) body.sha = input.sha;
    if (typeof input.pr === 'number' && Number.isInteger(input.pr) && input.pr > 0)
      body.pr = input.pr;
    return this.call<SitePromoteResult>('POST', this.tenantPath('/site-promote'), body);
  }

  // ---- Microsoft Teams app package (docs/plan/pulse-teams-package-plan.md 2.2) ----

  /** Package status without the zip (`?meta=1`). */
  /** Mercury tile status: permitted, configured or not. Metadata only; no credential value. */
  getMercuryIntegration(): Promise<unknown> {
    return this.call<unknown>('GET', this.tenantPath('/integrations/mercury'));
  }

  /** Run mercury_status for this tenant. The answer is pass/fail and a redacted detail. */
  testMercuryIntegration(): Promise<unknown> {
    return this.call<unknown>('POST', this.tenantPath('/integrations/mercury/test'), {});
  }

  /** Declared vs live Microsoft Graph permissions and copy-paste Cloud Shell block (#1644). */
  getMicrosoftPermissions(): Promise<unknown> {
    return this.call<unknown>('GET', this.tenantPath('/integrations/microsoft-permissions'));
  }

  async getTeamsPackageMeta(): Promise<TeamsPackageMeta> {
    const path = this.tenantPath('/teams/package?meta=1');
    const p = normalizeTeamsPackage(await this.call<unknown>('GET', path), path, false);
    delete p.zipBase64;
    return p;
  }

  /**
   * The full package (zip as base64). `onBehalfOf` is the signed-in user's
   * email; the Control API records it as the actor of `teams.package.built`.
   */
  async getTeamsPackage(opts: { onBehalfOf?: string | null } = {}): Promise<TeamsPackage> {
    const path = this.tenantPath('/teams/package');
    const who = opts.onBehalfOf?.replace(/[\r\n]+/g, '').trim();
    const raw = await this.call<unknown>('GET', path, undefined, {
      headers: who ? { 'x-axle-on-behalf-of': who } : {},
      timeoutMs: Math.max(this.timeoutMs, 30_000),
    });
    return normalizeTeamsPackage(raw, path, true);
  }

  // ---- Publisher approval through Pulse (plan 2.3; tenant token) ----

  getRequest(id: string): Promise<ControlApiRequest> {
    return this.call<ControlApiRequest>('GET', `/api/requests/${encodeURIComponent(id)}`);
  }

  /** File a site-publish for `sha` on the Pulse channel (the Control API leaves it open for the Pulse approval). */
  createSitePublishRequest(input: {
    sha: string;
    hostnames?: string[];
    requestedBy?: string;
    summary?: string;
  }): Promise<ControlApiRequest> {
    if (!/^[0-9a-f]{7,40}$/i.test(input.sha))
      throw new ControlApiError(
        400,
        'site-publish needs a commit SHA',
        this.tenantPath('/requests'),
      );
    const payload: Record<string, unknown> = { sha: input.sha, channel: 'pulse', via: 'pulse' };
    if (input.hostnames?.length) payload.hostnames = input.hostnames;
    if (input.requestedBy) payload.requestedBy = input.requestedBy;
    return this.call<ControlApiRequest>('POST', this.tenantPath('/requests'), {
      kind: 'site-publish',
      summary: (
        input.summary ?? `Publish the website at ${input.sha.slice(0, 8)} (Pulse review)`
      ).slice(0, 500),
      payload,
    });
  }

  /**
   * File a site-publish on channel pulse-link. The Control API leaves the row open on every gate.
   * Filing is not the approval. `rollback` marks an older commit than the one the dev site serves.
   */
  createSitePublishLinkRequest(input: {
    sha: string;
    rollback?: boolean;
    hostnames?: string[];
    requestedBy?: string;
    summary?: string;
  }): Promise<ControlApiRequest> {
    if (!/^[0-9a-f]{7,40}$/i.test(input.sha))
      throw new ControlApiError(
        400,
        'site-publish needs a commit SHA',
        this.tenantPath('/requests'),
      );
    const payload: Record<string, unknown> = {
      sha: input.sha,
      channel: 'pulse-link',
      via: 'pulse-link',
    };
    if (input.rollback === true) payload.rollback = true;
    if (input.hostnames?.length) payload.hostnames = input.hostnames;
    if (input.requestedBy) payload.requestedBy = input.requestedBy;
    const short = input.sha.slice(0, 8);
    const summary =
      input.summary ??
      (input.rollback === true
        ? `Roll the website back to ${short} (Pulse link)`
        : `Publish the website at ${short} (Pulse link)`);
    return this.call<ControlApiRequest>('POST', this.tenantPath('/requests'), {
      kind: 'site-publish',
      summary: summary.slice(0, 500),
      payload,
    });
  }

  /**
   * Website setup (WR17, PRD S1): `module-optin {module: "site"}` with the
   * signed-in user's fresh tenant-realm ID token as requester evidence
   * (Control API siteprovision.js verifies it and lists that user as first
   * publisher). Not in REQUEST_KINDS: the admin request form never offers it.
   */
  createSiteSetupRequest(input: { idToken: string; title?: string }): Promise<ControlApiRequest> {
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(input.idToken))
      throw new ControlApiError(
        400,
        'website setup needs the step-up ID token',
        this.tenantPath('/requests'),
      );
    const title =
      input.title
        ?.replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 120) || undefined;
    return this.call<ControlApiRequest>('POST', this.tenantPath('/requests'), {
      kind: 'module-optin',
      summary: `Website for ${title ?? this.slug}`.slice(0, 500),
      payload: { module: 'site', ...(title ? { title } : {}), idToken: input.idToken },
    });
  }

  async preparePublisherConfirmation(requestId: string): Promise<PublisherConfirmation> {
    const path = this.tenantPath(
      `/requests/${encodeURIComponent(requestId)}/publisher-confirmation`,
    );
    const c = normalizePublisherConfirmation(await this.call<unknown>('POST', path, {}));
    if (!c)
      throw new ControlApiError(
        502,
        'publisher confirmation answer lacks confirmationId or nonce',
        path,
      );
    return c;
  }

  /** Step-up evidence (idToken) or session evidence (accessToken + nonce, no second Keycloak login). */
  private publisherEvidence(input: {
    idToken?: string;
    accessToken?: string;
    nonce?: string;
  }): Record<string, string> {
    if (input.idToken) return { idToken: input.idToken };
    return { accessToken: input.accessToken ?? '', nonce: input.nonce ?? '' };
  }

  publisherApprove(
    requestId: string,
    input: {
      confirmationId: string;
      idToken?: string;
      accessToken?: string;
      nonce?: string;
      link?: boolean;
    },
  ): Promise<ControlApiRequest> {
    return this.call<ControlApiRequest>(
      'POST',
      this.tenantPath(`/requests/${encodeURIComponent(requestId)}/publisher-approve`),
      {
        confirmationId: input.confirmationId,
        ...this.publisherEvidence(input),
        ...(input.link === true ? { link: true } : {}),
      },
    );
  }

  publisherReject(
    requestId: string,
    input: {
      confirmationId: string;
      idToken?: string;
      accessToken?: string;
      nonce?: string;
      note: string;
    },
  ): Promise<ControlApiRequest> {
    return this.call<ControlApiRequest>(
      'POST',
      this.tenantPath(`/requests/${encodeURIComponent(requestId)}/publisher-reject`),
      {
        confirmationId: input.confirmationId,
        ...this.publisherEvidence(input),
        note: input.note,
      },
    );
  }

  /**
   * Withdraw step 1 (rollout RO01): a one-use confirmation bound to the request, not to a dev build, so a publisher
   * can clear a request that a newer preview or build superseded. Same step-up sign-in as approve.
   */
  async preparePublisherWithdrawConfirmation(requestId: string): Promise<PublisherConfirmation> {
    const path = this.tenantPath(
      `/requests/${encodeURIComponent(requestId)}/publisher-withdraw-confirmation`,
    );
    const c = normalizePublisherConfirmation(await this.call<unknown>('POST', path, {}));
    if (!c)
      throw new ControlApiError(
        502,
        'publisher withdraw confirmation answer lacks confirmationId or nonce',
        path,
      );
    return c;
  }

  /** Withdraw step 2: the request becomes `rejected` (terminal) and stops blocking new publish requests. */
  publisherWithdraw(
    requestId: string,
    input: {
      confirmationId: string;
      idToken?: string;
      accessToken?: string;
      nonce?: string;
      note?: string;
    },
  ): Promise<ControlApiRequest> {
    return this.call<ControlApiRequest>(
      'POST',
      this.tenantPath(`/requests/${encodeURIComponent(requestId)}/publisher-withdraw`),
      {
        confirmationId: input.confirmationId,
        ...this.publisherEvidence(input),
        ...(input.note ? { note: input.note } : {}),
      },
    );
  }

  /** Cancel step 1: confirmation bound to the request only. The Control API checks the step-up token's role. */
  async preparePublisherCancelConfirmation(requestId: string): Promise<PublisherConfirmation> {
    const path = this.tenantPath(
      `/requests/${encodeURIComponent(requestId)}/publisher-cancel-confirmation`,
    );
    const c = normalizePublisherConfirmation(await this.call<unknown>('POST', path, {}));
    if (!c)
      throw new ControlApiError(
        502,
        'publisher cancel confirmation answer lacks confirmationId or nonce',
        path,
      );
    return c;
  }

  /** Cancel step 2: the request becomes `cancelled`. Nothing is published. */
  publisherCancel(
    requestId: string,
    input: {
      confirmationId: string;
      idToken?: string;
      accessToken?: string;
      nonce?: string;
      reason: string;
    },
  ): Promise<ControlApiRequest> {
    return this.call<ControlApiRequest>(
      'POST',
      this.tenantPath(`/requests/${encodeURIComponent(requestId)}/publisher-cancel`),
      {
        confirmationId: input.confirmationId,
        ...this.publisherEvidence(input),
        reason: input.reason,
      },
    );
  }

  /** Runtime specialists on this spoke (tenant token). Proposals and the approval surface are included. */
  listSpecialists(): Promise<{
    specialists: SpecialistRow[];
    approvalSurface: SpecialistApproval | null;
  }> {
    return this.call('GET', this.tenantPath('/specialists'));
  }

  /** Spoke build lane acceptance record bound to an exact commit SHA (PL F9, Q5(c), unit L303/L309). */
  async getBuildAcceptance(
    buildId: string,
    opts: { currentCommitSha?: string | null } = {},
  ): Promise<BuildAcceptanceRecord> {
    const q = new URLSearchParams();
    if (opts.currentCommitSha) q.set('currentCommitSha', opts.currentCommitSha);
    const qs = q.toString();
    const path = this.tenantPath(
      `/builds/${encodeURIComponent(buildId)}/acceptance${qs ? `?${qs}` : ''}`,
    );
    const raw = await this.call<unknown>('GET', path);
    return normalizeBuildAcceptanceRecord(raw, { slug: this.slug, buildId });
  }

  /** Submit a verified build acceptance bound to an exact commit SHA to Control API (L303). */
  async acceptBuild(buildId: string, input: AcceptBuildInput): Promise<BuildAcceptanceRecord> {
    const path = this.tenantPath(`/builds/${encodeURIComponent(buildId)}/accept`);
    const raw = await this.call<unknown>('POST', path, {
      commitSha: input.commitSha,
      requester: input.requester,
      ...(input.target ? { target: input.target } : {}),
      ...(input.acceptanceLines?.length ? { acceptanceLines: input.acceptanceLines } : {}),
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.accessToken ? { accessToken: input.accessToken } : {}),
      ...(input.idToken ? { idToken: input.idToken } : {}),
    });
    return normalizeBuildAcceptanceRecord(raw, { slug: this.slug, buildId });
  }

  /** Uniform answer for UI actions the API does not offer yet. */
  static pending(action: PendingAction): {
    ok: false;
    pending: true;
    action: PendingAction;
    message: string;
  } {
    return {
      ok: false,
      pending: true,
      action,
      message: `Coming via the Control API: ${PENDING_ACTIONS[action]}`,
    };
  }
}

let shared: ControlApiClient | null = null;
export function controlApi(): ControlApiClient {
  if (!shared) shared = new ControlApiClient();
  return shared;
}
export function resetControlApiForTests(): void {
  shared = null;
}
