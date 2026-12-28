/**
 * Deterministic, fail-closed repo-to-backend router for mcp-github.
 *
 * Dispatches each call to either:
 *   - `control-api`     (Axle-managed repositories via hub Control API)
 *   - `customer-github` (Tenant-owned GitHub orgs/repos via direct https://api.github.com)
 *
 * Invariants:
 *   1. Global kill switch `MCP_GITHUB_CUSTOMER_ORGS_ENABLED` defaults `false`. When false,
 *      100% of requests route to `ControlApiClient` without touching customer credentials.
 *   2. When enabled, tenant credentials and tenant policy are loaded at request time for
 *      the VERIFIED `ctx.slug` only. Invalid policy or invalid credentials ALWAYS fail closed.
 *   3. Overlap / ambiguity detection: before routing any matching repo to `CustomerGithubClient`
 *      (or returning merged `github_list_repos`), when `ControlApiClient.configured` is true,
 *      the router fetches the tenant's authorized Axle-managed repos (30s per-(slug, persona)
 *      cache) and fails closed:
 *        - Control API unreachable -> 502 (cannot prove non-overlap)
 *        - Exact repo overlap OR org overlap with any Axle-managed repo owner -> 409 RoutingAmbiguityError
 *   4. `github_pull_merge` on customer-owned repos is hard-refused (403) unless BOTH
 *      `MCP_GITHUB_DESTRUCTIVE_ENABLED=true` (with writes enabled) AND
 *      `tenantPolicy.<slug>.allowPullMerge === true`.
 */
import {
  type CallerContext,
  type ControlApiClient,
  ControlApiHttpError,
  scrubText,
  validateRepo,
} from './control-api.js';
import type { CustomerGithubClient, CustomerRepoSummary } from './customer-github.js';
import {
  type EffectiveScope,
  type GlobalPolicyFlags,
  isCustomerPullMergeAllowed,
  isEffectiveDestructiveEnabled,
  isEffectiveWritesEnabled,
  narrowScope,
  type TenantPolicySource,
  type TenantPolicyStatus,
} from './tenant-policy.js';
import type { CustomerGithubCreds, TenantCredsResolver } from './tenants.js';

export type BackendKind = 'control-api' | 'customer-github';
export type ToolTier = 'read' | 'write' | 'destructive';

export const DEFAULT_AXLE_REPOS_CACHE_TTL_MS = 30_000;
const MAX_AXLE_CACHE_ENTRIES = 200;

export class RoutingAmbiguityError extends ControlApiHttpError {
  constructor(message: string) {
    super(409, message);
    this.name = 'RoutingAmbiguityError';
  }
}

export class TenantPolicyError extends ControlApiHttpError {
  constructor(message: string) {
    super(403, message);
    this.name = 'TenantPolicyError';
  }
}

export class CustomerCredsError extends ControlApiHttpError {
  constructor(message: string) {
    super(500, message);
    this.name = 'CustomerCredsError';
  }
}

export interface RoutedResult<T = unknown> {
  backend: BackendKind;
  data: T;
}

export interface GithubBackendRouterDeps {
  controlApi: ControlApiClient;
  customerGithub: CustomerGithubClient;
  tenantCreds: TenantCredsResolver;
  tenantPolicy: TenantPolicySource;
  policy: GlobalPolicyFlags;
  now?: () => number;
  axleCacheTtlMs?: number;
}

interface AxleReposCacheEntry {
  repos: Set<string>;
  owners: Set<string>;
  raw: unknown;
  expMs: number;
}

type RouteDecision =
  | { backend: 'control-api'; repo: string }
  | { backend: 'customer-github'; repo: string; creds: CustomerGithubCreds; scope: EffectiveScope };

function extractControlApiRepoEntries(payload: unknown): {
  entries: Record<string, unknown>[];
  repos: Set<string>;
  owners: Set<string>;
} {
  const rawList = Array.isArray(payload)
    ? payload
    : payload &&
        typeof payload === 'object' &&
        Array.isArray((payload as Record<string, unknown>).repos)
      ? ((payload as Record<string, unknown>).repos as unknown[])
      : [];

  const entries: Record<string, unknown>[] = [];
  const repos = new Set<string>();
  const owners = new Set<string>();

  for (const item of rawList) {
    let repoName: string | null = null;
    let obj: Record<string, unknown> | null = null;
    if (typeof item === 'string') {
      repoName = item.trim();
      obj = { repo: repoName };
    } else if (item && typeof item === 'object') {
      obj = { ...(item as Record<string, unknown>) };
      const candidate = obj.repo ?? obj.fullName ?? obj.full_name;
      if (typeof candidate === 'string') {
        repoName = candidate.trim();
        obj.repo = repoName;
      }
    }
    if (!repoName || !obj) continue;
    const norm = repoName.toLowerCase();
    const owner = norm.split('/')[0] ?? '';
    if (owner) {
      repos.add(norm);
      owners.add(owner);
    }
    entries.push({ ...obj, backend: 'control-api' });
  }
  return { entries, repos, owners };
}

export class GithubBackendRouter {
  readonly controlApi: ControlApiClient;
  readonly customerGithub: CustomerGithubClient;
  readonly tenantCreds: TenantCredsResolver;
  readonly tenantPolicy: TenantPolicySource;
  readonly policy: GlobalPolicyFlags;
  private readonly now: () => number;
  private readonly axleCacheTtlMs: number;
  private readonly axleCache = new Map<string, AxleReposCacheEntry>();

  constructor(deps: GithubBackendRouterDeps) {
    this.controlApi = deps.controlApi;
    this.customerGithub = deps.customerGithub;
    this.tenantCreds = deps.tenantCreds;
    this.tenantPolicy = deps.tenantPolicy;
    this.policy = deps.policy;
    this.now = deps.now ?? Date.now;
    this.axleCacheTtlMs = deps.axleCacheTtlMs ?? DEFAULT_AXLE_REPOS_CACHE_TTL_MS;
  }

  private axleCacheKey(ctx: CallerContext): string {
    return `${ctx.slug}\0${ctx.persona ?? ''}`;
  }

  private async getAxleRepos(
    ctx: CallerContext,
    forceRefresh = false,
  ): Promise<{ repos: Set<string>; owners: Set<string>; raw: unknown }> {
    const key = this.axleCacheKey(ctx);
    const hit = this.axleCache.get(key);
    if (!forceRefresh && hit && hit.expMs > this.now()) {
      return { repos: hit.repos, owners: hit.owners, raw: hit.raw };
    }
    let raw: unknown;
    try {
      raw = await this.controlApi.listRepos(ctx);
    } catch (e: unknown) {
      const detail = e instanceof Error ? e.message : String(e);
      throw new ControlApiHttpError(
        502,
        `Cannot prove non-overlap with Axle-managed repositories (Control API listRepos failed): ${scrubText(detail, 300)}`,
      );
    }
    const { repos, owners } = extractControlApiRepoEntries(raw);
    this.axleCache.set(key, {
      repos,
      owners,
      raw,
      expMs: this.now() + this.axleCacheTtlMs,
    });
    if (this.axleCache.size > MAX_AXLE_CACHE_ENTRIES) {
      const oldest = this.axleCache.keys().next().value;
      if (oldest !== undefined) this.axleCache.delete(oldest);
    }
    return { repos, owners, raw };
  }

  private enforceGlobalTierGate(tier: ToolTier, tool: string): void {
    if (tier === 'write' && !this.policy.writesEnabled) {
      throw new TenantPolicyError(`${tool} is disabled: MCP_GITHUB_WRITES_ENABLED is not true`);
    }
    if (tier === 'destructive') {
      if (!this.policy.writesEnabled) {
        throw new TenantPolicyError(`${tool} is disabled: MCP_GITHUB_WRITES_ENABLED is not true`);
      }
      if (!this.policy.destructiveEnabled) {
        throw new TenantPolicyError(
          `${tool} is disabled: MCP_GITHUB_DESTRUCTIVE_ENABLED is not true`,
        );
      }
    }
  }

  private enforceTenantTierGate(
    tier: ToolTier,
    tool: string,
    slug: string,
    tenantStatus: TenantPolicyStatus,
  ): void {
    if (tenantStatus.state === 'invalid') {
      throw new TenantPolicyError(
        `GitHub tenant policy for '${slug}' is invalid (${tenantStatus.error ?? 'malformed'}); refusing ${tool} (fail closed)`,
      );
    }
    if (tier === 'write' && !isEffectiveWritesEnabled(this.policy, tenantStatus)) {
      throw new TenantPolicyError(
        `${tool} is disabled for tenant '${slug}' by hub tenantPolicy (writesEnabled=false)`,
      );
    }
    if (tier === 'destructive' && !isEffectiveDestructiveEnabled(this.policy, tenantStatus)) {
      const reason =
        tenantStatus.policy.writesEnabled === false
          ? 'writesEnabled=false'
          : 'destructiveEnabled=false';
      throw new TenantPolicyError(
        `${tool} is disabled for tenant '${slug}' by hub tenantPolicy (${reason})`,
      );
    }
  }

  private async decideRoute(
    ctx: CallerContext,
    rawRepo: string,
    tier: ToolTier,
    tool: string,
  ): Promise<RouteDecision> {
    this.enforceGlobalTierGate(tier, tool);
    const repo = validateRepo(rawRepo);

    if (!this.policy.customerOrgsEnabled) {
      return { backend: 'control-api', repo };
    }

    const tenantStatus = this.tenantPolicy.load(ctx.slug);
    this.enforceTenantTierGate(tier, tool, ctx.slug, tenantStatus);

    const credsResult = this.tenantCreds.resolve(ctx.slug);
    if (credsResult.state === 'invalid') {
      throw new CustomerCredsError(
        `Customer GitHub credentials for tenant '${ctx.slug}' are invalid (${credsResult.error}); refusing ${tool} (fail closed)`,
      );
    }

    if (credsResult.state === 'none' || tenantStatus.policy.customerOrgEnabled === false) {
      return { backend: 'control-api', repo };
    }

    const effScope = narrowScope(credsResult.creds, tenantStatus.policy);
    const normRepo = repo.toLowerCase();
    const normOwner = normRepo.split('/')[0] ?? '';
    const effRepos = new Set(effScope.repos);
    const effOrgs = new Set(effScope.orgs);
    const customerMatches = effRepos.has(normRepo) || effOrgs.has(normOwner);

    if (customerMatches) {
      if (this.controlApi.configured) {
        const axle = await this.getAxleRepos(ctx);
        const exactOverlap = axle.repos.has(normRepo);
        const orgOverlap = effOrgs.has(normOwner) && axle.owners.has(normOwner);
        if (exactOverlap || orgOverlap) {
          const reason = exactOverlap
            ? `repository '${repo}' is authorized on both Control API and customer-org credentials`
            : `org '${normOwner}' in customer-org ORGS overlaps an Axle-managed repository owner`;
          throw new RoutingAmbiguityError(
            `Routing ambiguity for tenant '${ctx.slug}': ${reason}; refusing ${tool} without calling either backend`,
          );
        }
      }

      if (tool === 'github_pull_merge' && !isCustomerPullMergeAllowed(this.policy, tenantStatus)) {
        throw new TenantPolicyError(
          `github_pull_merge on customer-owned repository '${repo}' is refused for tenant '${ctx.slug}': requires MCP_GITHUB_DESTRUCTIVE_ENABLED=true and tenantPolicy.${ctx.slug}.allowPullMerge=true`,
        );
      }

      return {
        backend: 'customer-github',
        repo,
        creds: credsResult.creds,
        scope: effScope,
      };
    }

    if (this.controlApi.configured) {
      return { backend: 'control-api', repo };
    }

    throw new ControlApiHttpError(
      403,
      `Repository '${repo}' is not in tenant '${ctx.slug}' customer-org allowlist (and Control API is not configured)`,
    );
  }

  /** Build `github_status` payload (never exposes secrets, makes zero upstream calls). */
  status(
    identity: { slug: string; persona: string | null },
    version: string,
    verifyingGatewaySignature: boolean,
  ): Record<string, unknown> {
    const globalCustomerEnabled = Boolean(this.policy.customerOrgsEnabled);
    if (!globalCustomerEnabled) {
      return {
        tenant: identity.slug,
        persona: identity.persona,
        server: 'github',
        version,
        mode: identity.slug === 'hub' ? 'hub' : 'spoke',
        configured: this.controlApi.configured,
        tokenSource: this.controlApi.tokenSource,
        writesEnabled: this.policy.writesEnabled,
        destructiveEnabled: this.policy.writesEnabled && this.policy.destructiveEnabled,
        verifyingGatewaySignature,
        controlApi: {
          configured: this.controlApi.configured,
          tokenSource: this.controlApi.tokenSource,
        },
        customerOrg: {
          enabled: false,
          state: 'disabled',
          authMode: null,
          orgs: [],
          repos: [],
          source: 'disabled',
          policyState: 'none',
          allowPullMerge: false,
        },
      };
    }

    const tenantStatus = this.tenantPolicy.load(identity.slug);
    const credsResult = this.tenantCreds.resolve(identity.slug);
    const tenantCustomerEnabled =
      tenantStatus.state !== 'invalid' && tenantStatus.policy.customerOrgEnabled !== false;
    const effScope =
      credsResult.state === 'configured' && tenantStatus.state !== 'invalid'
        ? narrowScope(credsResult.creds, tenantStatus.policy)
        : { orgs: [], repos: [] };

    const customerActive = tenantCustomerEnabled && credsResult.state === 'configured';
    const effectiveWrites = isEffectiveWritesEnabled(this.policy, tenantStatus);
    const effectiveDestructive = isEffectiveDestructiveEnabled(this.policy, tenantStatus);

    return {
      tenant: identity.slug,
      persona: identity.persona,
      server: 'github',
      version,
      mode: identity.slug === 'hub' ? 'hub' : 'spoke',
      configured: this.controlApi.configured || customerActive,
      tokenSource: this.controlApi.tokenSource,
      writesEnabled: effectiveWrites,
      destructiveEnabled: effectiveDestructive,
      verifyingGatewaySignature,
      controlApi: {
        configured: this.controlApi.configured,
        tokenSource: this.controlApi.tokenSource,
      },
      customerOrg: {
        enabled: tenantCustomerEnabled,
        state: credsResult.state,
        authMode: credsResult.state === 'configured' ? credsResult.creds.auth.mode : null,
        orgs: effScope.orgs,
        repos: effScope.repos,
        source: credsResult.state === 'configured' ? credsResult.creds.source : credsResult.source,
        policyState: tenantStatus.state,
        allowPullMerge: isCustomerPullMergeAllowed(this.policy, tenantStatus),
        ...(credsResult.state === 'invalid' ? { error: scrubText(credsResult.error, 200) } : {}),
        ...(tenantStatus.state === 'invalid' && tenantStatus.error
          ? { policyError: scrubText(tenantStatus.error, 200) }
          : {}),
      },
    };
  }

  /**
   * Merge Axle-managed repos (`control-api`) + customer-owned repos (`customer-github`).
   * Fails closed (409) on any exact repo overlap or org overlap with an Axle repo owner.
   */
  async listRepos(ctx: CallerContext): Promise<unknown> {
    if (!this.policy.customerOrgsEnabled) {
      return this.controlApi.listRepos(ctx);
    }

    const tenantStatus = this.tenantPolicy.load(ctx.slug);
    if (tenantStatus.state === 'invalid') {
      throw new TenantPolicyError(
        `GitHub tenant policy for '${ctx.slug}' is invalid (${tenantStatus.error ?? 'malformed'}); refusing github_list_repos (fail closed)`,
      );
    }

    const credsResult = this.tenantCreds.resolve(ctx.slug);
    if (credsResult.state === 'invalid') {
      throw new CustomerCredsError(
        `Customer GitHub credentials for tenant '${ctx.slug}' are invalid (${credsResult.error}); refusing github_list_repos (fail closed)`,
      );
    }

    if (credsResult.state === 'none' || tenantStatus.policy.customerOrgEnabled === false) {
      return this.controlApi.listRepos(ctx);
    }

    const effScope = narrowScope(credsResult.creds, tenantStatus.policy);

    let axleEntries: Record<string, unknown>[] = [];
    let axleRepos = new Set<string>();
    let axleOwners = new Set<string>();

    if (this.controlApi.configured) {
      const axle = await this.getAxleRepos(ctx, true);
      const parsed = extractControlApiRepoEntries(axle.raw);
      axleEntries = parsed.entries;
      axleRepos = parsed.repos;
      axleOwners = parsed.owners;

      for (const org of effScope.orgs) {
        if (axleOwners.has(org)) {
          throw new RoutingAmbiguityError(
            `Routing ambiguity for tenant '${ctx.slug}': org '${org}' in customer-org ORGS overlaps an Axle-managed repository owner`,
          );
        }
      }
      for (const r of effScope.repos) {
        if (axleRepos.has(r)) {
          throw new RoutingAmbiguityError(
            `Routing ambiguity for tenant '${ctx.slug}': repository '${r}' appears in both Control API and customer-org allowlist`,
          );
        }
      }
    }

    const customerRepos: CustomerRepoSummary[] = await this.customerGithub.listRepos(
      credsResult.creds,
      effScope,
    );

    for (const r of customerRepos) {
      if (axleRepos.has(r.repo.toLowerCase())) {
        throw new RoutingAmbiguityError(
          `Routing ambiguity for tenant '${ctx.slug}': repository '${r.repo}' appears in both Control API and customer-org backends`,
        );
      }
    }

    const merged = [...axleEntries, ...customerRepos].sort((a, b) => {
      const ra = String((a as { repo?: unknown }).repo ?? '').toLowerCase();
      const rb = String((b as { repo?: unknown }).repo ?? '').toLowerCase();
      return ra < rb ? -1 : ra > rb ? 1 : 0;
    });

    return {
      slug: ctx.slug,
      count: merged.length,
      repos: merged,
      backends: {
        controlApi: axleEntries.length,
        customerGithub: customerRepos.length,
      },
    };
  }

  /** Axle-managed hub-issue status only (never routed to customer GitHub). */
  async issueStatus(ctx: CallerContext): Promise<unknown> {
    return this.controlApi.issueStatus(ctx);
  }

  // --- Repo-scoped read operations (10) ---

  async getTree(
    ctx: CallerContext,
    args: { repo: string; path?: string; ref?: string },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_get_tree');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.getTree(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.getTree(ctx, { ...args, repo: route.repo }),
    };
  }

  async getFile(
    ctx: CallerContext,
    args: { repo: string; path: string; ref?: string },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_get_file');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.getFile(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.getFile(ctx, { ...args, repo: route.repo }),
    };
  }

  async searchCode(
    ctx: CallerContext,
    args: { repo: string; q: string; page?: number; per_page?: number },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_search_code');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.searchCode(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.searchCode(ctx, { ...args, repo: route.repo }),
    };
  }

  async listIssues(
    ctx: CallerContext,
    args: {
      repo: string;
      state?: 'open' | 'closed' | 'all';
      page?: number;
      per_page?: number;
      from?: string;
      affects?: string;
    },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_list_issues');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.listIssues(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.listIssues(ctx, { ...args, repo: route.repo }),
    };
  }

  async getIssue(
    ctx: CallerContext,
    args: { repo: string; number: number },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_get_issue');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.getIssue(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.getIssue(ctx, { ...args, repo: route.repo }),
    };
  }

  async listComments(
    ctx: CallerContext,
    args: { repo: string; number: number; page?: number; per_page?: number },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_list_comments');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.listComments(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.listComments(ctx, { ...args, repo: route.repo }),
    };
  }

  async getComment(
    ctx: CallerContext,
    args: { repo: string; id: number | string },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_get_comment');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.getComment(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.getComment(ctx, { ...args, repo: route.repo }),
    };
  }

  async listPulls(
    ctx: CallerContext,
    args: {
      repo: string;
      state?: 'open' | 'closed' | 'all';
      page?: number;
      per_page?: number;
      head?: string;
      base?: string;
      sort?: 'created' | 'updated' | 'popularity' | 'long-running';
      direction?: 'asc' | 'desc';
    },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_list_pulls');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.listPulls(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.listPulls(ctx, { ...args, repo: route.repo }),
    };
  }

  async getPull(ctx: CallerContext, args: { repo: string; number: number }): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_get_pull');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.getPull(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.getPull(ctx, { ...args, repo: route.repo }),
    };
  }

  async getPullDiff(
    ctx: CallerContext,
    args: {
      repo: string;
      number: number;
      page?: number;
      offset?: number;
      limit?: number;
      head_sha?: string;
    },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'read', 'github_get_pull_diff');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.getPullDiff(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.getPullDiff(ctx, { ...args, repo: route.repo }),
    };
  }

  // --- Repo-scoped write operations (6) ---

  async fileIssue(
    ctx: CallerContext,
    args: {
      repo: string;
      title: string;
      body: string;
      labels?: string[];
      affects?: string;
      request_id?: string;
    },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'write', 'github_file_issue');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.fileIssue(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.fileIssue(ctx, { ...args, repo: route.repo }),
    };
  }

  async createComment(
    ctx: CallerContext,
    args: { repo: string; number: number; body: string },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'write', 'github_create_comment');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.createComment(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.createComment(ctx, { ...args, repo: route.repo }),
    };
  }

  async updateComment(
    ctx: CallerContext,
    args: { repo: string; id: number | string; body: string },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'write', 'github_update_comment');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.updateComment(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.updateComment(ctx, { ...args, repo: route.repo }),
    };
  }

  async manageLabels(
    ctx: CallerContext,
    args: { repo: string; number: number; add?: string[]; remove?: string[] },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'write', 'github_manage_labels');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.manageLabels(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.manageLabels(ctx, { ...args, repo: route.repo }),
    };
  }

  async pullDraftReady(
    ctx: CallerContext,
    args: { repo: string; number: number; draft: boolean },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'write', 'github_pull_draft_ready');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.pullDraftReady(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.pullDraftReady(ctx, { ...args, repo: route.repo }),
    };
  }

  async pullReview(
    ctx: CallerContext,
    args: {
      repo: string;
      number: number;
      event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
      body?: string;
    },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'write', 'github_pull_review');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.pullReview(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.pullReview(ctx, { ...args, repo: route.repo }),
    };
  }

  // --- Repo-scoped destructive operations (4) ---

  async deleteComment(
    ctx: CallerContext,
    args: { repo: string; id: number | string },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'destructive', 'github_delete_comment');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.deleteComment(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.deleteComment(ctx, { ...args, repo: route.repo }),
    };
  }

  async pullMerge(
    ctx: CallerContext,
    args: { repo: string; number: number; sha?: string },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'destructive', 'github_pull_merge');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.pullMerge(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.pullMerge(ctx, { ...args, repo: route.repo }),
    };
  }

  async closeIssue(
    ctx: CallerContext,
    args: { repo: string; number: number; state?: 'closed' | 'open' },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'destructive', 'github_close_issue');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.closeIssue(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.closeIssue(ctx, { ...args, repo: route.repo }),
    };
  }

  async closePull(
    ctx: CallerContext,
    args: { repo: string; number: number; state?: 'closed' | 'open' },
  ): Promise<RoutedResult> {
    const route = await this.decideRoute(ctx, args.repo, 'destructive', 'github_close_pull');
    if (route.backend === 'customer-github') {
      return {
        backend: 'customer-github',
        data: await this.customerGithub.closePull(route.creds, { ...args, repo: route.repo }),
      };
    }
    return {
      backend: 'control-api',
      data: await this.controlApi.closePull(ctx, { ...args, repo: route.repo }),
    };
  }
}
