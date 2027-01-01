/**
 * Direct customer-owned GitHub REST + GraphQL API client for mcp-github.
 *
 * Security invariants:
 *   - Hardcoded default base URL `https://api.github.com` (NEVER env-configurable so an
 *     environment variable cannot exfiltrate tokens; constructor DI `apiBaseUrl` is for
 *     local unit tests only).
 *   - Every fetch uses `redirect: 'error'` so Authorization headers never leave the host.
 *   - Per-tenant credential isolation: every method takes a verified `CustomerGithubCreds`
 *     for `ctx.slug`. Installation access token cache keys include
 *     `${slug}:${appId}:${installationId}:${sha256(privateKeyPem)}`, preventing cross-tenant
 *     reuse and immediately invalidating on key rotation.
 *   - Never mounts or reads any fleet GitHub App key.
 *   - Enforces 256 KiB cap on `getFile` / `getPullDiff`, rejects binary / symlink /
 *     submodule / directory on `getFile`, strips caller-supplied `repo:`/`org:`/`user:`
 *     qualifiers on `searchCode`, and scrubs secrets (including the active PAT,
 *     installation token, and private key) in both 200 responses and errors.
 */
import { createHash, createPrivateKey, createSign } from 'node:crypto';
import {
  ControlApiHttpError,
  ControlApiValidationError,
  redactSecrets,
  scrubText,
  validateOptionalSha,
  validatePositiveInt,
  validateRepo,
  validateRequiredSha,
} from './control-api.js';
import type { CustomerGithubCreds } from './tenants.js';

export const GITHUB_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_CUSTOMER_GITHUB_TIMEOUT_MS = 30_000;
export const MAX_CONTENT_BYTES = 256 * 1024;
const TOKEN_REFRESH_SKEW_MS = 60_000;
const MAX_TOKEN_CACHE_ENTRIES = 500;
const GITHUB_API_VERSION = '2022-11-28';

/** Cursor unit of the diff pagination fields, matching control-api (DIFF_CURSOR_UNIT). */
export const DIFF_CURSOR_UNIT = 'utf8-bytes';

/** Largest index at or before `index` (clamped to the buffer) that starts a UTF-8 sequence. */
function utf8BoundaryAtOrBefore(buf: Buffer, index: number): number {
  let i = Math.min(Math.max(index, 0), buf.length);
  while (i > 0 && i < buf.length && ((buf[i] ?? 0) & 0xc0) === 0x80) i--;
  return i;
}

/**
 * Whole characters of `buf` between byte positions `from` and `to`. Each bound that lands inside a
 * multibyte sequence moves back to the start of that sequence, so a window never splits a character
 * (a UTF-16 surrogate pair is one 4-byte sequence) and adjacent windows concatenate exactly.
 */
export function utf8Window(
  buf: Buffer,
  from: number,
  to: number,
): { text: string; start: number; end: number } {
  const start = utf8BoundaryAtOrBefore(buf, from);
  const end = Math.max(start, utf8BoundaryAtOrBefore(buf, to));
  return { text: buf.toString('utf8', start, end), start, end };
}

/**
 * Slice for a read by `offset`: `utf8Window` from `offset` for `limit` bytes. When `limit` is
 * smaller than the character at `offset`, the slice holds that one whole character, so a walk by
 * `nextOffset` always moves forward and ends.
 */
export function utf8OffsetSlice(
  buf: Buffer,
  offset: number,
  limit: number,
): { text: string; start: number; end: number } {
  const window = utf8Window(buf, offset, utf8BoundaryAtOrBefore(buf, offset) + limit);
  if (window.end > window.start || window.start >= buf.length || limit < 1) return window;
  let end = window.start + 1;
  while (end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) end++;
  return { text: buf.toString('utf8', window.start, end), start: window.start, end };
}

/** Floor of a finite number at or above zero; `dflt` for a missing or non-finite value. */
function nonNegativeInt(n: number | undefined, dflt: number): number {
  return n !== undefined && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : dflt;
}

export interface CustomerGithubClientOptions {
  /** Test-only base URL override (never read from process.env). Defaults to https://api.github.com. */
  apiBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  userAgent?: string;
}

interface CachedInstallationToken {
  token: string;
  expMs: number;
}

function b64url(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

/** Mint an RS256 GitHub App JWT (`iat = now - 30s`, `exp = iat + 540s`). */
export function mintAppJwt(
  appId: string,
  privateKeyPem: string,
  now: () => number = Date.now,
): string {
  const iat = Math.floor(now() / 1000) - 30;
  const exp = iat + 540;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat, exp, iss: String(appId) }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const sig = signer.sign(createPrivateKey(privateKeyPem)).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

export function looksLikeText(buf: Buffer): boolean {
  if (!buf.length) return true;
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) return false;
  const decoded = sample.toString('utf8');
  let bad = 0;
  for (const ch of decoded) {
    if (ch === '\uFFFD') bad += 1;
  }
  return bad <= Math.max(2, decoded.length / 200);
}

/**
 * Strip caller-supplied `repo:`, `org:`, `user:`, and `owner:` search qualifiers
 * (including negated `-repo:`/`+repo:` and quoted values) so a caller cannot escape
 * repo scope via GitHub search syntax.
 */
export function stripSearchScopeQualifiers(raw: string): string {
  return raw
    .replace(/[+-]?\b(?:repo|org|user|owner):(?:"[^"]*"|[^\s)]+)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scrubExtraSecretsDeep(value: unknown, extraSecrets: string[], depth = 0): unknown {
  const validSecrets = extraSecrets.filter((s) => s && s.length >= 8);
  if (depth > 16 || value == null) return value;
  if (typeof value === 'string') {
    let out = value;
    for (const secret of validSecrets) {
      out = out.split(secret).join('[REDACTED]');
    }
    return out;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v) => scrubExtraSecretsDeep(v, validSecrets, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = scrubExtraSecretsDeep(v, validSecrets, depth + 1);
  }
  return out;
}

function redactResponse<T>(value: T, extraSecrets: string[]): T {
  return scrubExtraSecretsDeep(redactSecrets(value), extraSecrets) as T;
}

function validateRepoPath(raw: string, allowEmpty: boolean): string {
  const trimmed = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!trimmed) {
    if (allowEmpty) return '';
    throw new ControlApiValidationError('path is required');
  }
  if (trimmed.includes('\0')) {
    throw new ControlApiValidationError('path contains invalid NUL byte');
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new ControlApiValidationError('path traversal segments are forbidden');
    }
  }
  return segments.join('/');
}

function encodePathSegments(path: string): string {
  return path
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
}

function clampPage(n: number | undefined, max = 100): number {
  if (n === undefined) return 1;
  const x = Math.trunc(Number(n));
  if (!Number.isFinite(x) || x < 1) return 1;
  return Math.min(x, max);
}

function clampPerPage(n: number | undefined, dflt: number, max = 100): number {
  if (n === undefined) return dflt;
  const x = Math.trunc(Number(n));
  if (!Number.isFinite(x) || x < 1) return dflt;
  return Math.min(x, max);
}

function commentParentNumber(c: Record<string, unknown>): number | null {
  const url = String(c.issue_url ?? c.pull_request_url ?? '');
  const m = url.match(/\/(?:issues|pulls)\/(\d+)(?:$|[?#])/);
  return m ? Number(m[1]) : null;
}

function mapComment(c: Record<string, unknown>) {
  const user = c.user as Record<string, unknown> | null | undefined;
  return {
    id: c.id ?? null,
    issueNumber: commentParentNumber(c),
    author: typeof user?.login === 'string' ? user.login : null,
    body: String(c.body ?? ''),
    createdAt: typeof c.created_at === 'string' ? c.created_at : null,
    updatedAt: typeof c.updated_at === 'string' ? c.updated_at : null,
    url: typeof c.html_url === 'string' ? c.html_url : null,
    path: typeof c.path === 'string' ? c.path : null,
    line: (c.line ?? c.original_line ?? null) as number | null,
  };
}

function mapLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((l) => (typeof l === 'string' ? l : (l as Record<string, unknown> | null)?.name))
    .filter((v): v is string => typeof v === 'string' && v.length > 0);
}

function mapIssue(issue: Record<string, unknown>) {
  const user = issue.user as Record<string, unknown> | null | undefined;
  return {
    number: issue.number,
    title: String(issue.title ?? ''),
    body: String(issue.body ?? ''),
    author: typeof user?.login === 'string' ? user.login : null,
    state: typeof issue.state === 'string' ? issue.state : 'open',
    pullRequest: Boolean(issue.pull_request),
    createdAt: typeof issue.created_at === 'string' ? issue.created_at : null,
    updatedAt: typeof issue.updated_at === 'string' ? issue.updated_at : null,
    closedAt: typeof issue.closed_at === 'string' ? issue.closed_at : null,
    url: typeof issue.html_url === 'string' ? issue.html_url : null,
    labels: mapLabels(issue.labels),
  };
}

function mapPull(pr: Record<string, unknown>) {
  const user = pr.user as Record<string, unknown> | null | undefined;
  const head = pr.head as Record<string, unknown> | null | undefined;
  const headRepo = head?.repo as Record<string, unknown> | null | undefined;
  const base = pr.base as Record<string, unknown> | null | undefined;
  return {
    number: pr.number,
    title: String(pr.title ?? ''),
    body: String(pr.body ?? ''),
    author: typeof user?.login === 'string' ? user.login : null,
    state: typeof pr.state === 'string' ? pr.state : 'open',
    draft: Boolean(pr.draft),
    merged: Boolean(pr.merged_at),
    mergeCommit: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
    mergeable: pr.mergeable == null ? null : Boolean(pr.mergeable),
    mergeableState: typeof pr.mergeable_state === 'string' ? pr.mergeable_state : 'unknown',
    createdAt: typeof pr.created_at === 'string' ? pr.created_at : null,
    updatedAt: typeof pr.updated_at === 'string' ? pr.updated_at : null,
    mergedAt: typeof pr.merged_at === 'string' ? pr.merged_at : null,
    url: typeof pr.html_url === 'string' ? pr.html_url : null,
    headRef: typeof head?.ref === 'string' ? head.ref : null,
    headRepo: typeof headRepo?.full_name === 'string' ? headRepo.full_name : null,
    baseRef: typeof base?.ref === 'string' ? base.ref : null,
    headSha: typeof head?.sha === 'string' ? head.sha : null,
    labels: mapLabels(pr.labels),
  };
}

export interface CustomerRepoSummary {
  repo: string;
  name: string;
  description: string | null;
  defaultBranch: string;
  private: boolean;
  url: string | null;
  pushedAt: string | null;
  backend: 'customer-github';
}

function mapRepoSummary(r: Record<string, unknown>): CustomerRepoSummary | null {
  if (typeof r.full_name !== 'string' || !r.full_name) return null;
  return {
    repo: r.full_name,
    name: typeof r.name === 'string' ? r.name : (r.full_name.split('/')[1] ?? r.full_name),
    description: typeof r.description === 'string' ? r.description : null,
    defaultBranch: typeof r.default_branch === 'string' ? r.default_branch : 'main',
    private: Boolean(r.private),
    url: typeof r.html_url === 'string' ? r.html_url : null,
    pushedAt: typeof r.pushed_at === 'string' ? r.pushed_at : null,
    backend: 'customer-github',
  };
}

export class CustomerGithubClient {
  readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly userAgent: string;
  private readonly tokenCache = new Map<string, CachedInstallationToken>();

  constructor(opts: CustomerGithubClientOptions = {}) {
    this.apiBaseUrl = (opts.apiBaseUrl ?? GITHUB_API_BASE_URL).trim().replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CUSTOMER_GITHUB_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.userAgent = opts.userAgent ?? 'axle-mcp-github';
  }

  private installationCacheKey(
    slug: string,
    appId: string,
    installationId: string,
    privateKeyPem: string,
  ): string {
    const keyHash = createHash('sha256').update(privateKeyPem, 'utf8').digest('hex');
    return `${slug}:${appId}:${installationId}:${keyHash}`;
  }

  private async resolveAuthToken(
    creds: CustomerGithubCreds,
  ): Promise<{ token: string; secrets: string[] }> {
    if (creds.auth.mode === 'pat') {
      return { token: creds.auth.token, secrets: [creds.auth.token] };
    }
    const { appId, installationId, privateKeyPem } = creds.auth;
    const cacheKey = this.installationCacheKey(creds.slug, appId, installationId, privateKeyPem);
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expMs - TOKEN_REFRESH_SKEW_MS > this.now()) {
      return { token: cached.token, secrets: [cached.token, privateKeyPem] };
    }

    const jwt = mintAppJwt(appId, privateKeyPem, this.now);
    const url = `${this.apiBaseUrl}/app/installations/${encodeURIComponent(installationId)}/access_tokens`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    let rawText: string;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': GITHUB_API_VERSION,
          'user-agent': this.userAgent,
        },
        redirect: 'error',
        signal: controller.signal,
      });
      rawText = await res.text();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ControlApiHttpError(
        502,
        `Customer GitHub App token request failed: ${scrubText(msg, 300, [jwt, privateKeyPem])}`,
      );
    } finally {
      clearTimeout(timer);
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      const detail =
        typeof parsed?.message === 'string' ? parsed.message : rawText || res.statusText;
      throw new ControlApiHttpError(
        res.status,
        `Customer GitHub App token HTTP ${res.status}: ${scrubText(detail, 400, [jwt, privateKeyPem])}`,
      );
    }

    const token = typeof parsed?.token === 'string' ? parsed.token : '';
    if (!token) {
      throw new ControlApiHttpError(
        502,
        'Customer GitHub App token response missing installation token',
      );
    }
    const expMs =
      typeof parsed?.expires_at === 'string' ? Date.parse(parsed.expires_at) : Number.NaN;
    if (Number.isFinite(expMs)) {
      this.tokenCache.set(cacheKey, { token, expMs });
      if (this.tokenCache.size > MAX_TOKEN_CACHE_ENTRIES) {
        const oldest = this.tokenCache.keys().next().value;
        if (oldest !== undefined) this.tokenCache.delete(oldest);
      }
    }
    return { token, secrets: [token, privateKeyPem] };
  }

  private async requestRaw(
    creds: CustomerGithubCreds,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    pathWithQuery: string,
    opts: { body?: unknown; accept?: string } = {},
  ): Promise<{ status: number; text: string; secrets: string[] }> {
    const { token, secrets } = await this.resolveAuthToken(creds);
    const url = `${this.apiBaseUrl}${pathWithQuery}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: opts.accept ?? 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': this.userAgent,
    };
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        redirect: 'error',
        signal: controller.signal,
      });
      text = await res.text();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new ControlApiHttpError(
        502,
        `Customer GitHub request failed: ${scrubText(msg, 300, secrets)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      let detail = text || res.statusText || 'request failed';
      try {
        const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
        if (typeof parsed?.message === 'string') {
          detail = parsed.message;
        }
      } catch {
        // use raw text
      }
      throw new ControlApiHttpError(
        res.status,
        `Customer GitHub HTTP ${res.status}: ${scrubText(detail, 600, secrets)}`,
      );
    }
    return { status: res.status, text, secrets };
  }

  private async requestJson(
    creds: CustomerGithubCreds,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    pathWithQuery: string,
    opts: { body?: unknown; accept?: string } = {},
  ): Promise<{ data: unknown; secrets: string[] }> {
    const { text, secrets } = await this.requestRaw(creds, method, pathWithQuery, opts);
    if (!text) return { data: null, secrets };
    try {
      return { data: JSON.parse(text) as unknown, secrets };
    } catch {
      throw new ControlApiHttpError(
        502,
        `Customer GitHub returned non-JSON response: ${scrubText(text, 200, secrets)}`,
      );
    }
  }

  // --- Read operations ---

  async listRepos(
    creds: CustomerGithubCreds,
    scope: { orgs: string[]; repos: string[] },
  ): Promise<CustomerRepoSummary[]> {
    const effOrgs = new Set(scope.orgs.map((o) => o.toLowerCase()));
    const effRepos = new Set(scope.repos.map((r) => r.toLowerCase()));
    const byName = new Map<string, CustomerRepoSummary>();
    let activeSecrets: string[] = [];

    const matchesScope = (fullName: string): boolean => {
      const lower = fullName.toLowerCase();
      const owner = lower.split('/')[0] ?? '';
      return effRepos.has(lower) || effOrgs.has(owner);
    };

    const addSummary = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const summary = mapRepoSummary(raw as Record<string, unknown>);
      if (!summary) return;
      if (!matchesScope(summary.repo)) return;
      byName.set(summary.repo.toLowerCase(), summary);
    };

    if (effOrgs.size > 0 && creds.auth.mode === 'app') {
      for (let page = 1; page <= 5; page++) {
        const { data, secrets } = await this.requestJson(
          creds,
          'GET',
          `/installation/repositories?per_page=100&page=${page}`,
        );
        activeSecrets = secrets;
        const batch = Array.isArray((data as Record<string, unknown> | null)?.repositories)
          ? ((data as Record<string, unknown>).repositories as unknown[])
          : [];
        for (const item of batch) addSummary(item);
        if (batch.length < 100) break;
      }
    } else if (effOrgs.size > 0 && creds.auth.mode === 'pat') {
      for (const org of effOrgs) {
        let useUsersEndpoint = false;
        for (let page = 1; page <= 5; page++) {
          const endpoint = useUsersEndpoint
            ? `/users/${encodeURIComponent(org)}/repos?per_page=100&page=${page}`
            : `/orgs/${encodeURIComponent(org)}/repos?per_page=100&page=${page}`;
          let data: unknown;
          try {
            const res = await this.requestJson(creds, 'GET', endpoint);
            data = res.data;
            activeSecrets = res.secrets;
          } catch (e: unknown) {
            if (
              !useUsersEndpoint &&
              page === 1 &&
              e instanceof ControlApiHttpError &&
              e.status === 404
            ) {
              useUsersEndpoint = true;
              const fallback = await this.requestJson(
                creds,
                'GET',
                `/users/${encodeURIComponent(org)}/repos?per_page=100&page=1`,
              );
              data = fallback.data;
              activeSecrets = fallback.secrets;
            } else {
              throw e;
            }
          }
          const batch = Array.isArray(data) ? data : [];
          for (const item of batch) addSummary(item);
          if (batch.length < 100) break;
        }
      }
    }

    for (const r of effRepos) {
      if (byName.has(r)) continue;
      const [owner, name] = r.split('/');
      const { data, secrets } = await this.requestJson(
        creds,
        'GET',
        `/repos/${encodeURIComponent(owner as string)}/${encodeURIComponent(name as string)}`,
      );
      activeSecrets = secrets;
      addSummary(data);
    }

    const sorted = [...byName.values()].sort((a, b) =>
      a.repo.toLowerCase() < b.repo.toLowerCase() ? -1 : 1,
    );
    return redactResponse(sorted, activeSecrets);
  }

  async getTree(
    creds: CustomerGithubCreds,
    args: { repo: string; path?: string; ref?: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const dir = validateRepoPath(args.path ?? '', true);
    const suffix = dir ? `/${encodePathSegments(dir)}` : '';
    const refQuery = args.ref ? `?ref=${encodeURIComponent(args.ref)}` : '';
    const { data, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents${suffix}${refQuery}`,
    );
    if (!Array.isArray(data)) {
      throw new ControlApiHttpError(400, `${dir || '/'} is not a directory`);
    }
    const entries = data
      .map((e) => {
        const row = e as Record<string, unknown>;
        return {
          name: String(row.name ?? ''),
          path: String(row.path ?? ''),
          type: String(row.type ?? 'file'),
          size: Number(row.size) || 0,
          sha: typeof row.sha === 'string' ? row.sha : null,
        };
      })
      .sort((a, b) => (a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.path < b.path ? -1 : 1));
    return redactResponse(
      { repo, path: dir, ref: args.ref ?? null, count: entries.length, entries },
      secrets,
    );
  }

  async getFile(
    creds: CustomerGithubCreds,
    args: { repo: string; path: string; ref?: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const path = validateRepoPath(args.path, false);
    const refQuery = args.ref ? `?ref=${encodeURIComponent(args.ref)}` : '';
    const { data, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encodePathSegments(path)}${refQuery}`,
    );
    if (Array.isArray(data)) {
      throw new ControlApiHttpError(400, `${path} is a directory (use github_get_tree)`);
    }
    const entry = data as Record<string, unknown> | null;
    if (!entry || typeof entry !== 'object') {
      throw new ControlApiHttpError(502, 'Customer GitHub returned invalid file metadata');
    }
    if (entry.type === 'dir') {
      throw new ControlApiHttpError(400, `${path} is a directory (use github_get_tree)`);
    }
    if (entry.type === 'symlink' || entry.type === 'submodule' || entry.type !== 'file') {
      throw new ControlApiHttpError(
        415,
        `${path} is a ${String(entry.type ?? 'non-file')}, not a text file`,
      );
    }
    const reportedSize = Number(entry.size) || 0;
    if (reportedSize > MAX_CONTENT_BYTES) {
      throw new ControlApiHttpError(
        413,
        `${path} is ${reportedSize} bytes; the cap is ${MAX_CONTENT_BYTES} bytes`,
      );
    }
    if (entry.encoding !== 'base64' || typeof entry.content !== 'string') {
      throw new ControlApiHttpError(502, 'Customer GitHub returned no inline base64 file content');
    }
    const buf = Buffer.from(entry.content, 'base64');
    if (buf.length > MAX_CONTENT_BYTES) {
      throw new ControlApiHttpError(
        413,
        `${path} is ${buf.length} bytes; the cap is ${MAX_CONTENT_BYTES} bytes`,
      );
    }
    if (!looksLikeText(buf)) {
      throw new ControlApiHttpError(415, `${path} is not a text file`);
    }
    return redactResponse(
      {
        repo,
        path,
        ref: args.ref ?? null,
        sha: typeof entry.sha === 'string' ? entry.sha : null,
        size: buf.length,
        text: buf.toString('utf8'),
        url: typeof entry.html_url === 'string' ? entry.html_url : null,
      },
      secrets,
    );
  }

  async searchCode(
    creds: CustomerGithubCreds,
    args: { repo: string; q: string; page?: number; per_page?: number },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const sanitized = stripSearchScopeQualifiers(args.q);
    if (!sanitized) {
      throw new ControlApiValidationError(
        'q must contain search terms after removing repository/org/user scope qualifiers',
      );
    }
    const page = clampPage(args.page, 10);
    const perPage = clampPerPage(args.per_page, 20, 100);
    const fullQuery = `${sanitized} repo:${repo}`;
    const qs = new URLSearchParams({
      q: fullQuery,
      per_page: String(perPage),
      page: String(page),
    });
    const { data, secrets } = await this.requestJson(creds, 'GET', `/search/code?${qs}`, {
      accept: 'application/vnd.github.text-match+json',
    });
    const body = (data as Record<string, unknown> | null) ?? {};
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const expectedRepoLower = repo.toLowerCase();
    const scopedItems = rawItems.filter((raw) => {
      const it = raw as Record<string, unknown> | null;
      const itemRepo = it?.repository as Record<string, unknown> | null | undefined;
      if (itemRepo && typeof itemRepo.full_name === 'string') {
        return itemRepo.full_name.toLowerCase() === expectedRepoLower;
      }
      return true;
    });
    const items = scopedItems.map((raw) => {
      const it = raw as Record<string, unknown>;
      const matches = Array.isArray(it.text_matches) ? it.text_matches : [];
      return {
        path: String(it.path ?? ''),
        name: String(it.name ?? ''),
        sha: typeof it.sha === 'string' ? it.sha : null,
        url: typeof it.html_url === 'string' ? it.html_url : null,
        score: typeof it.score === 'number' ? it.score : null,
        fragments: matches.map((m) =>
          String((m as Record<string, unknown>)?.fragment ?? '').slice(0, 600),
        ),
      };
    });
    const filteredOut = rawItems.length - scopedItems.length;
    const total = Math.max(items.length, (Number(body.total_count) || items.length) - filteredOut);
    return redactResponse(
      {
        repo,
        q: sanitized,
        kind: 'code',
        page,
        perPage,
        total,
        incomplete: Boolean(body.incomplete_results),
        count: items.length,
        hasNext: page * perPage < total,
        items,
      },
      secrets,
    );
  }

  async listIssues(
    creds: CustomerGithubCreds,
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
    const [owner, name] = repo.split('/') as [string, string];
    const state = args.state ?? 'open';
    const page = clampPage(args.page, 100);
    const perPage = clampPerPage(args.per_page, 30, 100);
    const qs = new URLSearchParams({
      state,
      sort: 'updated',
      direction: 'desc',
      per_page: String(perPage),
      page: String(page),
    });
    const labels: string[] = [];
    if (args.from) labels.push(`from:${args.from}`);
    if (args.affects) labels.push(`affects:${args.affects}`);
    if (labels.length > 0) qs.set('labels', labels.join(','));

    const { data, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues?${qs}`,
    );
    const issues = (Array.isArray(data) ? data : []).map((row) =>
      mapIssue(row as Record<string, unknown>),
    );
    return redactResponse({ repo, state, page, perPage, count: issues.length, issues }, secrets);
  }

  async getIssue(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const { data, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${num}`,
    );
    return redactResponse({ repo, ...mapIssue((data as Record<string, unknown>) ?? {}) }, secrets);
  }

  async listComments(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number; page?: number; per_page?: number },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const page = clampPage(args.page, 100);
    const perPage = clampPerPage(args.per_page, 100, 100);
    const qs = new URLSearchParams({ per_page: String(perPage), page: String(page) });
    const { data, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${num}/comments?${qs}`,
    );
    const comments = (Array.isArray(data) ? data : []).map((row) =>
      mapComment(row as Record<string, unknown>),
    );
    return redactResponse(
      { repo, number: num, page, perPage, count: comments.length, comments },
      secrets,
    );
  }

  async getComment(
    creds: CustomerGithubCreds,
    args: { repo: string; id: number | string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const id = validatePositiveInt(args.id, 'id');
    const { data, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/comments/${id}`,
    );
    return redactResponse(
      { repo, ...mapComment((data as Record<string, unknown>) ?? {}) },
      secrets,
    );
  }

  async listPulls(
    creds: CustomerGithubCreds,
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
    const [owner, name] = repo.split('/') as [string, string];
    const state = args.state ?? 'open';
    const page = clampPage(args.page, 100);
    const perPage = clampPerPage(args.per_page, 30, 100);
    const qs = new URLSearchParams({
      state,
      sort: args.sort ?? 'updated',
      direction: args.direction ?? 'desc',
      per_page: String(perPage),
      page: String(page),
    });
    if (args.head) qs.set('head', args.head);
    if (args.base) qs.set('base', args.base);
    const { data, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?${qs}`,
    );
    const pulls = (Array.isArray(data) ? data : []).map((row) =>
      mapPull(row as Record<string, unknown>),
    );
    return redactResponse({ repo, state, page, perPage, count: pulls.length, pulls }, secrets);
  }

  async getPull(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const { data, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${num}`,
    );
    return redactResponse({ repo, ...mapPull((data as Record<string, unknown>) ?? {}) }, secrets);
  }

  async getPullDiff(
    creds: CustomerGithubCreds,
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
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const wantSha = validateOptionalSha(args.head_sha);
    let liveHeadSha: string | null = null;
    if (wantSha) {
      const { data: prData } = await this.requestJson(
        creds,
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${num}`,
      );
      const pr = mapPull((prData as Record<string, unknown>) ?? {});
      liveHeadSha = typeof pr.headSha === 'string' ? pr.headSha.toLowerCase() : null;
      if (!liveHeadSha || liveHeadSha !== wantSha) {
        throw new ControlApiHttpError(
          409,
          `pull request ${repo}#${num} head_sha moved from ${wantSha} to ${liveHeadSha || 'unknown'}`,
        );
      }
    }
    const { text, secrets } = await this.requestRaw(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${num}`,
      { accept: 'application/vnd.github.diff' },
    );
    const redacted = redactResponse({ text }, secrets).text;
    const hasPagination =
      args.page !== undefined || args.offset !== undefined || args.limit !== undefined;
    const resolvedLimit =
      args.limit !== undefined && Number.isFinite(args.limit)
        ? Math.min(Math.max(Math.floor(args.limit), 1024), 200 * 1024)
        : MAX_CONTENT_BYTES;
    // Same cursor contract as the Control API diff route: offsets and counts are UTF-8 bytes of
    // the redacted diff, and a slice never splits a character.
    const buf = Buffer.from(redacted, 'utf8');
    const totalBytes = buf.length;
    const gridStart = (k: number) => utf8BoundaryAtOrBefore(buf, (k - 1) * resolvedLimit);
    // Grid page whose byte range holds `pos`. A grid boundary inside a character moves back to
    // the start of that character, so a position just before it can belong to the next page.
    const gridPageOf = (pos: number) => {
      const k = Math.floor(pos / resolvedLimit) + 1;
      return k * resolvedLimit < totalBytes && gridStart(k + 1) <= pos ? k + 1 : k;
    };
    let window: { text: string; start: number; end: number };
    let page: number;
    let nextPage: number | null = null;
    if (args.offset !== undefined) {
      window = utf8OffsetSlice(buf, nonNegativeInt(args.offset, 0), resolvedLimit);
      page = gridPageOf(window.start);
      if (window.end < totalBytes) {
        // Offer a page cursor only when that page starts exactly where this slice ends.
        const candidate = gridPageOf(window.end);
        if (gridStart(candidate) === window.end) nextPage = candidate;
      }
    } else {
      page = Math.max(1, nonNegativeInt(args.page, 1));
      // Both ends of the page grid move back the same way, so page k ends where page k+1 starts.
      window = utf8Window(buf, (page - 1) * resolvedLimit, page * resolvedLimit);
      if (window.end < totalBytes) nextPage = page + 1;
    }
    const slice = window.text;
    const startOffset = window.start;
    const endOffset = window.end;
    const returnedBytes = endOffset - startOffset;
    const hasNext = endOffset < totalBytes;
    const totalPages = Math.max(1, Math.ceil(totalBytes / resolvedLimit));
    const capped =
      !hasPagination && hasNext
        ? `${slice}\n... [diff truncated at ${resolvedLimit} bytes]\n`
        : slice;
    return redactResponse(
      {
        repo,
        number: num,
        ...(liveHeadSha ? { headSha: liveHeadSha } : {}),
        cursorUnit: DIFF_CURSOR_UNIT,
        offset: startOffset,
        limit: resolvedLimit,
        returnedBytes,
        totalBytes,
        page,
        totalPages,
        hasNext,
        nextOffset: hasNext ? endOffset : null,
        nextPage,
        truncated: hasNext,
        paginationComplete: !hasNext,
        complete: !hasNext,
        diff: capped,
      },
      secrets,
    );
  }

  // --- Write operations ---

  async fileIssue(
    creds: CustomerGithubCreds,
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
    const [owner, name] = repo.split('/') as [string, string];
    const title = args.title.trim();
    const body = args.body.trim();
    if (!title) throw new ControlApiValidationError('title is required');
    if (!body) throw new ControlApiValidationError('body is required');
    const payload: Record<string, unknown> = { title, body };
    if (args.labels && args.labels.length > 0) payload.labels = args.labels;
    const { data, secrets } = await this.requestJson(
      creds,
      'POST',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`,
      { body: payload },
    );
    const j = (data as Record<string, unknown>) ?? {};
    return redactResponse(
      {
        repo,
        number: j.number,
        url: typeof j.html_url === 'string' ? j.html_url : null,
        state: typeof j.state === 'string' ? j.state : 'open',
        labels: mapLabels(j.labels),
      },
      secrets,
    );
  }

  async createComment(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number; body: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const body = args.body.trim();
    if (!body) throw new ControlApiValidationError('body is required');
    const { data, secrets } = await this.requestJson(
      creds,
      'POST',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${num}/comments`,
      { body: { body } },
    );
    const j = (data as Record<string, unknown>) ?? {};
    return redactResponse(
      {
        repo,
        number: num,
        id: j.id ?? null,
        url: typeof j.html_url === 'string' ? j.html_url : null,
      },
      secrets,
    );
  }

  async updateComment(
    creds: CustomerGithubCreds,
    args: { repo: string; id: number | string; body: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const id = validatePositiveInt(args.id, 'id');
    const body = args.body.trim();
    if (!body) throw new ControlApiValidationError('body is required');
    const { data, secrets } = await this.requestJson(
      creds,
      'PATCH',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/comments/${id}`,
      { body: { body } },
    );
    const j = (data as Record<string, unknown>) ?? {};
    return redactResponse(
      {
        repo,
        id: j.id ?? id,
        url: typeof j.html_url === 'string' ? j.html_url : null,
      },
      secrets,
    );
  }

  async manageLabels(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number; add?: string[]; remove?: string[] },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const add = (args.add ?? []).map((s) => s.trim()).filter(Boolean);
    const remove = (args.remove ?? []).map((s) => s.trim()).filter(Boolean);
    if (add.length === 0 && remove.length === 0) {
      throw new ControlApiValidationError('at least one of add or remove must be non-empty');
    }
    let labels: string[] = [];
    let activeSecrets: string[] = [];
    if (add.length > 0) {
      const { data, secrets } = await this.requestJson(
        creds,
        'POST',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${num}/labels`,
        { body: { labels: add } },
      );
      labels = mapLabels(data);
      activeSecrets = secrets;
    }
    for (const label of remove) {
      const { data, secrets } = await this.requestJson(
        creds,
        'DELETE',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${num}/labels/${encodeURIComponent(label)}`,
      );
      if (Array.isArray(data)) {
        labels = mapLabels(data);
      } else {
        labels = labels.filter((l) => l !== label);
      }
      activeSecrets = secrets;
    }
    return redactResponse(
      { repo, number: num, added: add, removed: remove, labels },
      activeSecrets,
    );
  }

  async pullDraftReady(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number; draft: boolean },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const { data: prRaw, secrets } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${num}`,
    );
    const pr = (prRaw as Record<string, unknown>) ?? {};
    if (!args.draft && typeof pr.state === 'string' && pr.state !== 'open') {
      throw new ControlApiHttpError(409, `pull request ${repo}#${num} is ${pr.state}`);
    }
    if (args.draft && pr.draft) {
      return redactResponse(
        { repo, number: num, draft: true, ready: false, already: true },
        secrets,
      );
    }
    if (!args.draft && !pr.draft) {
      return redactResponse(
        { repo, number: num, draft: false, ready: true, already: true },
        secrets,
      );
    }
    const nodeId = typeof pr.node_id === 'string' ? pr.node_id : '';
    if (!nodeId) {
      throw new ControlApiHttpError(502, `pull request ${repo}#${num} has no GraphQL node_id`);
    }

    const query = args.draft
      ? 'mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { pullRequest { isDraft } } }'
      : 'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }';
    const { data: gqlRaw, secrets: gqlSecrets } = await this.requestJson(
      creds,
      'POST',
      '/graphql',
      { body: { query, variables: { id: nodeId } } },
    );
    const gql = (gqlRaw as Record<string, unknown>) ?? {};
    if (Array.isArray(gql.errors) && gql.errors.length > 0) {
      throw new ControlApiHttpError(
        502,
        `Customer GitHub GraphQL error: ${scrubText(JSON.stringify(gql.errors), 400, gqlSecrets)}`,
      );
    }
    const dataObj = (gql.data as Record<string, unknown> | undefined) ?? {};
    const field = args.draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
    const resultPr = (dataObj[field] as Record<string, unknown> | undefined)?.pullRequest as
      | Record<string, unknown>
      | undefined;
    const isDraft = Boolean(resultPr?.isDraft);
    return redactResponse(
      { repo, number: num, draft: isDraft, ready: !isDraft, already: false },
      gqlSecrets,
    );
  }

  async pullReview(
    creds: CustomerGithubCreds,
    args: {
      repo: string;
      number: number;
      event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
      body?: string;
    },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const body = args.body?.trim();
    if (args.event !== 'APPROVE' && !body) {
      throw new ControlApiValidationError(`body is required for review event ${args.event}`);
    }
    const payload: Record<string, unknown> = { event: args.event };
    if (body) payload.body = body;
    const { data, secrets } = await this.requestJson(
      creds,
      'POST',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${num}/reviews`,
      { body: payload },
    );
    const j = (data as Record<string, unknown>) ?? {};
    return redactResponse(
      {
        repo,
        number: num,
        id: j.id ?? null,
        state: typeof j.state === 'string' ? j.state : args.event,
        url: typeof j.html_url === 'string' ? j.html_url : null,
      },
      secrets,
    );
  }

  // --- Destructive operations ---

  async deleteComment(
    creds: CustomerGithubCreds,
    args: { repo: string; id: number | string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const id = validatePositiveInt(args.id, 'id');
    const { secrets } = await this.requestRaw(
      creds,
      'DELETE',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/comments/${id}`,
    );
    return redactResponse({ repo, id, deleted: true }, secrets);
  }

  async pullMerge(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number; sha?: string },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const sha = validateRequiredSha(args.sha);
    const { data: prData } = await this.requestJson(
      creds,
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${num}`,
    );
    const pr = mapPull((prData as Record<string, unknown>) ?? {});
    const liveSha = typeof pr.headSha === 'string' ? pr.headSha.toLowerCase() : '';
    if (!liveSha || liveSha !== sha) {
      throw new ControlApiHttpError(
        409,
        `pull request ${repo}#${num} head SHA does not match the expected commit`,
      );
    }
    if (pr.draft) {
      throw new ControlApiHttpError(409, `pull request ${repo}#${num} is a draft`);
    }
    if (pr.mergeableState !== 'clean') {
      throw new ControlApiHttpError(
        409,
        `pull request ${repo}#${num} mergeable_state is not clean`,
      );
    }
    const payload: Record<string, unknown> = { merge_method: 'squash', sha };
    const { data, secrets } = await this.requestJson(
      creds,
      'PUT',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${num}/merge`,
      { body: payload },
    );
    const j = (data as Record<string, unknown>) ?? {};
    return redactResponse(
      {
        repo,
        number: num,
        merged: Boolean(j.merged),
        sha: typeof j.sha === 'string' ? j.sha : null,
        message: typeof j.message === 'string' ? j.message : null,
      },
      secrets,
    );
  }

  async closeIssue(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number; state?: 'closed' | 'open' },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const state = args.state ?? 'closed';
    const { data, secrets } = await this.requestJson(
      creds,
      'PATCH',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${num}`,
      { body: { state } },
    );
    return redactResponse({ repo, ...mapIssue((data as Record<string, unknown>) ?? {}) }, secrets);
  }

  async closePull(
    creds: CustomerGithubCreds,
    args: { repo: string; number: number; state?: 'closed' | 'open' },
  ): Promise<unknown> {
    const repo = validateRepo(args.repo);
    const [owner, name] = repo.split('/') as [string, string];
    const num = validatePositiveInt(args.number, 'number');
    const state = args.state ?? 'closed';
    const { data, secrets } = await this.requestJson(
      creds,
      'PATCH',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${num}`,
      { body: { state } },
    );
    return redactResponse({ repo, ...mapPull((data as Record<string, unknown>) ?? {}) }, secrets);
  }
}
