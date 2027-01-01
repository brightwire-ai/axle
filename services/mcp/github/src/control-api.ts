/**
 * Typed HTTP client delegating Axle-managed GitHub operations to the hub Control API.
 *
 * This pod never mounts or reads any GitHub App private key. Every call forwards:
 *   - Authorization: Bearer <CONTROL_API_TOKEN>
 *   - X-Axle-Tenant: <slug>
 *   - X-Axle-Persona: <persona> (when present)
 *   - X-Axle-Request-Id: <requestId> (when present)
 *
 * Routing:
 *   - Spoke tenants (slug !== 'hub'): /api/tenants/:slug/hub-repo/* and /api/tenants/:slug/hub-issue
 *   - Hub (slug === 'hub'): /api/repos/:repo/* (with encodeURIComponent(repo)), /api/repos,
 *     and /api/tenants/hub/hub-issue for issue_status.
 *   - github_pull_merge is hard-refused locally (403) for non-hub spokes as defense in depth.
 */
import { readFileSync } from 'node:fs';

export const DEFAULT_CONTROL_API_URL = 'http://control-api.platform.svc.cluster.local:8080';
export const DEFAULT_CONTROL_API_TIMEOUT_MS = 30_000;

const REPO_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA_RE = /^[0-9a-fA-F]{40}$/;

export class ControlApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlApiConfigError';
  }
}

export class ControlApiValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlApiValidationError';
  }
}

export class ControlApiHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ControlApiHttpError';
    this.status = status;
  }
}

function scrubPatterns(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED]')
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[REDACTED]',
    )
    .replace(
      /"(token|access_token|secret|password|authorization)"\s*:\s*"[^"]*"/gi,
      '"$1":"[REDACTED]"',
    );
}

/**
 * Scrub token-like strings from error messages or logs before returning to callers.
 */
export function scrubText(text: string, max = 600, extraSecrets: string[] = []): string {
  let out = scrubPatterns(text);
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 8) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out.slice(0, max);
}

const SECRET_KEY_RE =
  /secret|password|passwd|authorization|access_token|refresh_token|id_token|api[_-]?key|private[_-]?key|^token$/i;

export function redactSecrets<T>(value: T): T {
  return redactValue(value, 0) as T;
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 16) return '[truncated]';
  if (value == null) return value;
  if (typeof value === 'string') {
    return scrubPatterns(value);
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY_RE.test(k) ? '[REDACTED]' : redactValue(v, depth + 1);
  }
  return out;
}

/** Validate and normalize an `owner/name` repository identifier. */
export function validateRepo(raw: string): string {
  const repo = raw.trim();
  if (!REPO_RE.test(repo)) {
    throw new ControlApiValidationError(
      `Invalid repository '${scrubText(repo, 80)}': expected 'owner/name'`,
    );
  }
  const [owner, name] = repo.split('/');
  if (
    !owner ||
    !name ||
    owner.includes('..') ||
    name.includes('..') ||
    owner === '.' ||
    name === '.'
  ) {
    throw new ControlApiValidationError(
      `Invalid repository '${scrubText(repo, 80)}': path traversal segments are forbidden`,
    );
  }
  return repo;
}

/** Validate a positive integer issue/PR number or comment id. */
export function validatePositiveInt(raw: number | string, field: string): number {
  const n = typeof raw === 'string' ? Number(raw.trim()) : raw;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new ControlApiValidationError(`${field} must be a positive integer`);
  }
  return n;
}

export function validateOptionalSha(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (!SHA_RE.test(s)) {
    throw new ControlApiValidationError('sha must be a 40-character hexadecimal commit SHA');
  }
  return s.toLowerCase();
}

/** Require a 40-hex commit SHA. Empty or missing values fail closed. */
export function validateRequiredSha(raw: string | undefined): string {
  const sha = validateOptionalSha(raw);
  if (!sha) {
    throw new ControlApiValidationError(
      'sha is required and must be a 40-character hexadecimal commit SHA',
    );
  }
  return sha;
}

export interface CallerContext {
  slug: string;
  persona: string | null;
  requestId: string | null;
  actorKind?: 'human' | 'autonomous';
  humanSubject?: string | null;
  humanEmail?: string | null;
  turnId?: string | null;
}

export interface ControlApiClientOptions {
  baseUrl?: string;
  token?: string | null;
  tokenFile?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function loadControlApiOptions(
  env: NodeJS.ProcessEnv = process.env,
): ControlApiClientOptions {
  const baseUrl = (env.CONTROL_API_URL ?? DEFAULT_CONTROL_API_URL).trim().replace(/\/+$/, '');
  const tokenFile = (env.CONTROL_API_TOKEN_FILE ?? '').trim() || null;
  const token = (env.CONTROL_API_TOKEN ?? '').trim() || null;
  const rawTimeout = parseInt(env.CONTROL_API_TIMEOUT_MS ?? '', 10);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 1000 ? rawTimeout : DEFAULT_CONTROL_API_TIMEOUT_MS;
  return {
    baseUrl: baseUrl || DEFAULT_CONTROL_API_URL,
    token,
    tokenFile,
    timeoutMs,
  };
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') qs.set(k, String(v));
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

export class ControlApiClient {
  readonly baseUrl: string;
  private readonly tokenValue: string | null;
  private readonly tokenFile: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ControlApiClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_CONTROL_API_URL).trim().replace(/\/+$/, '');
    this.tokenValue = opts.token?.trim() || null;
    this.tokenFile = opts.tokenFile?.trim() || null;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CONTROL_API_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Whether a non-empty bearer token is currently available (never exposes the token). */
  get configured(): boolean {
    try {
      return this.readToken().length > 0;
    } catch {
      return false;
    }
  }

  get tokenSource(): 'file' | 'env' | 'none' {
    if (this.tokenFile) return 'file';
    if (this.tokenValue) return 'env';
    return 'none';
  }

  private readToken(): string {
    if (this.tokenFile) {
      let raw: string;
      try {
        raw = readFileSync(this.tokenFile, 'utf8').trim();
      } catch {
        throw new ControlApiConfigError(
          'Control API token file could not be read (CONTROL_API_TOKEN_FILE)',
        );
      }
      if (!raw) {
        throw new ControlApiConfigError('Control API token file is empty (CONTROL_API_TOKEN_FILE)');
      }
      return raw;
    }
    if (this.tokenValue) return this.tokenValue;
    throw new ControlApiConfigError(
      'Control API token is not configured (set CONTROL_API_TOKEN_FILE or CONTROL_API_TOKEN)',
    );
  }

  private isHub(ctx: CallerContext): boolean {
    return ctx.slug === 'hub';
  }

  private spokeBase(ctx: CallerContext): string {
    return `/api/tenants/${encodeURIComponent(ctx.slug)}`;
  }

  private hubRepoBase(repo: string): string {
    return `/api/repos/${encodeURIComponent(repo)}`;
  }

  private async request(
    ctx: CallerContext,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    pathWithQuery: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const token = this.readToken();
    const url = `${this.baseUrl}${pathWithQuery}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'x-axle-tenant': ctx.slug,
    };
    if (ctx.persona) headers['x-axle-persona'] = ctx.persona;
    if (ctx.requestId) headers['x-axle-request-id'] = ctx.requestId;
    if (ctx.actorKind) headers['x-axle-actor-kind'] = ctx.actorKind;
    if (ctx.humanSubject) headers['x-axle-human-subject'] = ctx.humanSubject;
    if (ctx.humanEmail) headers['x-axle-human-email'] = ctx.humanEmail;
    if (ctx.turnId) headers['x-axle-turn-id'] = ctx.turnId;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ControlApiHttpError(
        502,
        `Control API request failed: ${scrubText(msg, 300, [token])}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const rawText = await res.text();
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const detail =
        parsed &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : parsed &&
              typeof parsed === 'object' &&
              'message' in parsed &&
              typeof (parsed as { message?: unknown }).message === 'string'
            ? (parsed as { message: string }).message
            : rawText || res.statusText || 'request failed';
      throw new ControlApiHttpError(
        res.status,
        `Control API HTTP ${res.status}: ${scrubText(detail, 500, [token])}`,
      );
    }

    if (parsed !== null) return parsed;
    return rawText ? { text: rawText } : { ok: true };
  }

  // --- Read operations ---

  async listRepos(ctx: CallerContext): Promise<unknown> {
    if (this.isHub(ctx)) {
      return this.request(ctx, 'GET', '/api/repos');
    }
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/repos`);
  }

  async getTree(
    ctx: CallerContext,
    args: { repo: string; path?: string; ref?: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    if (this.isHub(ctx)) {
      const q = buildQuery({ path: args.path, ref: args.ref });
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/tree${q}`);
    }
    const q = buildQuery({ repo, path: args.path, ref: args.ref });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/tree${q}`);
  }

  async getFile(
    ctx: CallerContext,
    args: { repo: string; path: string; ref?: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const path = args.path.trim();
    if (!path) throw new ControlApiValidationError('path is required');
    if (this.isHub(ctx)) {
      const q = buildQuery({ path, ref: args.ref });
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/file${q}`);
    }
    const q = buildQuery({ repo, path, ref: args.ref });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/file${q}`);
  }

  async searchCode(
    ctx: CallerContext,
    args: { repo: string; q: string; page?: number; per_page?: number },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const query = args.q.trim();
    if (!query) throw new ControlApiValidationError('q is required');
    if (this.isHub(ctx)) {
      const q = buildQuery({
        q: query,
        kind: 'code',
        page: args.page,
        per_page: args.per_page,
      });
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/search${q}`);
    }
    const q = buildQuery({
      repo,
      q: query,
      page: args.page,
      per_page: args.per_page,
    });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/search${q}`);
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
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    if (this.isHub(ctx)) {
      const q = buildQuery({
        state: args.state,
        page: args.page,
        per_page: args.per_page,
        from: args.from,
        affects: args.affects,
      });
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/issues${q}`);
    }
    const q = buildQuery({
      repo,
      state: args.state,
      page: args.page,
      per_page: args.per_page,
    });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/issues${q}`);
  }

  async getIssue(ctx: CallerContext, args: { repo: string; number: number }): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    if (this.isHub(ctx)) {
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/issues/${num}`);
    }
    const q = buildQuery({ repo });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/issues/${num}${q}`);
  }

  async listComments(
    ctx: CallerContext,
    args: { repo: string; number: number; page?: number; per_page?: number },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    if (this.isHub(ctx)) {
      const q = buildQuery({ page: args.page, per_page: args.per_page });
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/issues/${num}/comments${q}`);
    }
    const q = buildQuery({ repo, page: args.page, per_page: args.per_page });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/issues/${num}/comments${q}`);
  }

  async getComment(
    ctx: CallerContext,
    args: { repo: string; id: number | string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const id = validatePositiveInt(args.id, 'id');
    if (this.isHub(ctx)) {
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/comments/${id}`);
    }
    const q = buildQuery({ repo });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/comments/${id}${q}`);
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
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const shared = {
      state: args.state,
      page: args.page,
      per_page: args.per_page,
      head: args.head,
      base: args.base,
      sort: args.sort,
      direction: args.direction,
    };
    if (this.isHub(ctx)) {
      const q = buildQuery(shared);
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/pulls${q}`);
    }
    const q = buildQuery({ repo, ...shared });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/pulls${q}`);
  }

  async getPull(ctx: CallerContext, args: { repo: string; number: number }): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    if (this.isHub(ctx)) {
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/pulls/${num}`);
    }
    const q = buildQuery({ repo });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/pulls/${num}${q}`);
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
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    const headSha = validateOptionalSha(args.head_sha);
    const paging = {
      page: args.page,
      offset: args.offset,
      limit: args.limit,
      headSha,
    };
    if (this.isHub(ctx)) {
      const q = buildQuery(paging);
      return this.request(ctx, 'GET', `${this.hubRepoBase(repo)}/pulls/${num}/diff${q}`);
    }
    const q = buildQuery({ repo, ...paging });
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-repo/pulls/${num}/diff${q}`);
  }

  async issueStatus(ctx: CallerContext): Promise<unknown> {
    return this.request(ctx, 'GET', `${this.spokeBase(ctx)}/hub-issue`);
  }

  // --- Write operations ---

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
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const title = args.title.trim();
    const body = args.body.trim();
    if (!title) throw new ControlApiValidationError('title is required');
    if (!body) throw new ControlApiValidationError('body is required');
    if (this.isHub(ctx)) {
      const payload: Record<string, unknown> = { title, body };
      if (args.labels && args.labels.length > 0) payload.labels = args.labels;
      if (args.affects) payload.affects = args.affects;
      if (args.request_id) payload.requestId = args.request_id;
      return this.request(ctx, 'POST', `${this.hubRepoBase(repo)}/issues`, payload);
    }
    return this.request(ctx, 'POST', `${this.spokeBase(ctx)}/hub-issue`, {
      repo,
      title,
      body,
    });
  }

  async createComment(
    ctx: CallerContext,
    args: { repo: string; number: number; body: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    const body = args.body.trim();
    if (!body) throw new ControlApiValidationError('body is required');
    if (this.isHub(ctx)) {
      return this.request(ctx, 'POST', `${this.hubRepoBase(repo)}/issues/${num}/comments`, {
        body,
      });
    }
    return this.request(ctx, 'POST', `${this.spokeBase(ctx)}/hub-repo/issues/${num}/comments`, {
      repo,
      body,
    });
  }

  async updateComment(
    ctx: CallerContext,
    args: { repo: string; id: number | string; body: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const id = validatePositiveInt(args.id, 'id');
    const body = args.body.trim();
    if (!body) throw new ControlApiValidationError('body is required');
    if (this.isHub(ctx)) {
      return this.request(ctx, 'PATCH', `${this.hubRepoBase(repo)}/comments/${id}`, {
        body,
      });
    }
    return this.request(ctx, 'PATCH', `${this.spokeBase(ctx)}/hub-repo/comments/${id}`, {
      repo,
      body,
    });
  }

  async manageLabels(
    ctx: CallerContext,
    args: { repo: string; number: number; add?: string[]; remove?: string[] },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    const add = args.add ?? [];
    const remove = args.remove ?? [];
    if (add.length === 0 && remove.length === 0) {
      throw new ControlApiValidationError('at least one of add or remove must be non-empty');
    }
    if (this.isHub(ctx)) {
      return this.request(ctx, 'POST', `${this.hubRepoBase(repo)}/issues/${num}/labels`, {
        add,
        remove,
      });
    }
    return this.request(ctx, 'POST', `${this.spokeBase(ctx)}/hub-repo/issues/${num}/labels`, {
      repo,
      add,
      remove,
    });
  }

  async pullDraftReady(
    ctx: CallerContext,
    args: { repo: string; number: number; draft: boolean },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    const action = args.draft ? 'draft' : 'ready';
    if (this.isHub(ctx)) {
      return this.request(ctx, 'POST', `${this.hubRepoBase(repo)}/pulls/${num}/${action}`, {});
    }
    return this.request(ctx, 'POST', `${this.spokeBase(ctx)}/hub-repo/pulls/${num}/${action}`, {
      repo,
    });
  }

  async pullReview(
    ctx: CallerContext,
    args: {
      repo: string;
      number: number;
      event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
      body?: string;
    },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    const body = args.body?.trim();
    if (args.event !== 'APPROVE' && !body) {
      throw new ControlApiValidationError(`body is required for review event ${args.event}`);
    }
    if (this.isHub(ctx)) {
      const payload: Record<string, unknown> = { event: args.event };
      if (body) payload.body = body;
      return this.request(ctx, 'POST', `${this.hubRepoBase(repo)}/pulls/${num}/reviews`, payload);
    }
    const payload: Record<string, unknown> = { repo, event: args.event };
    if (body) payload.body = body;
    return this.request(
      ctx,
      'POST',
      `${this.spokeBase(ctx)}/hub-repo/pulls/${num}/reviews`,
      payload,
    );
  }

  // --- Destructive operations ---

  async deleteComment(
    ctx: CallerContext,
    args: { repo: string; id: number | string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const id = validatePositiveInt(args.id, 'id');
    if (this.isHub(ctx)) {
      return this.request(ctx, 'DELETE', `${this.hubRepoBase(repo)}/comments/${id}`);
    }
    const q = buildQuery({ repo });
    return this.request(ctx, 'DELETE', `${this.spokeBase(ctx)}/hub-repo/comments/${id}${q}`);
  }

  async pullMerge(
    ctx: CallerContext,
    args: { repo: string; number: number; sha?: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    const sha = validateOptionalSha(args.sha);
    if (!this.isHub(ctx)) {
      throw new ControlApiHttpError(
        403,
        `Pull request merge is refused for spoke tenant '${ctx.slug}': only hub principals may merge pull requests`,
      );
    }
    const payload: Record<string, unknown> = {};
    if (sha) payload.sha = sha;
    return this.request(ctx, 'POST', `${this.hubRepoBase(repo)}/pulls/${num}/merge`, payload);
  }

  async closeIssue(
    ctx: CallerContext,
    args: { repo: string; number: number; state?: 'closed' | 'open' },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    const state = args.state ?? 'closed';
    if (this.isHub(ctx)) {
      return this.request(ctx, 'POST', `${this.hubRepoBase(repo)}/issues/${num}`, { state });
    }
    return this.request(ctx, 'POST', `${this.spokeBase(ctx)}/hub-repo/issues/${num}/state`, {
      repo,
      state,
    });
  }

  async closePull(
    ctx: CallerContext,
    args: { repo: string; number: number; state?: 'closed' | 'open' },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const num = validatePositiveInt(args.number, 'number');
    const state = args.state ?? 'closed';
    if (this.isHub(ctx)) {
      return this.request(ctx, 'POST', `${this.hubRepoBase(repo)}/pulls/${num}`, { state });
    }
    return this.request(ctx, 'POST', `${this.spokeBase(ctx)}/hub-repo/pulls/${num}/state`, {
      repo,
      state,
    });
  }
}
