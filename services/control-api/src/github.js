// GitHub App client for the fleet repository (PRD 12.3, 13.3 step 1): the
// Control API opens PRs and, on an explicit hub merge, squash-merges through
// the merge-class gate. It never pushes to the default branch. Authentication:
// an RS256 app JWT signed in-process with the app's private key (Secret Manager
// platform--control-api--GITHUB_APP_PRIVATE_KEY), exchanged for a short-lived
// installation token (cached until expiry). The token is the App installation's
// own permissions; this client does not request a narrower set. No SDK: REST over fetch.

import { createHash, createPrivateKey, createSign } from 'node:crypto';
import { checksFromProtection, checksFromRuleset } from './factory-drift.js';
import { enqueueOrMerge } from './merge-queue.js';

const API = 'https://api.github.com';
const QUEUE_PREFIX = 'gh-readonly-queue/';
const QUEUE_SPEC_RE = /^(?:pr-[1-9][0-9]*-[0-9a-fA-F]+)(?:-pr-[1-9][0-9]*-[0-9a-fA-F]+)*$/;
const QUEUE_PR_RE = /pr-([1-9][0-9]*)-([0-9a-fA-F]+)/g;

/**
 * Parse PR numbers from a GitHub merge-queue ref
 * (`gh-readonly-queue/<base>/pr-<n>-<sha>`, optionally with `-pr-<n>-<sha>` repeats,
 * with or without `refs/heads/`). Returns `[]` for any other ref shape (fail closed).
 */
export function parseQueuePullNumbers(rawRef) {
  let ref = String(rawRef || '').trim();
  if (ref.startsWith('refs/heads/')) ref = ref.slice('refs/heads/'.length);
  if (!ref.startsWith(QUEUE_PREFIX)) return [];
  const rest = ref.slice(QUEUE_PREFIX.length);
  const slash = rest.lastIndexOf('/');
  if (slash <= 0) return [];
  const spec = rest.slice(slash + 1);
  if (!QUEUE_SPEC_RE.test(spec)) return [];
  const out = [];
  const seen = new Set();
  for (const match of spec.matchAll(QUEUE_PR_RE)) {
    const num = Number.parseInt(match[1], 10);
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      out.push(num);
    }
  }
  return out;
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

/** Truncate a response body for an error message and blank anything token-shaped. */
export function redactBody(text, cap = 300) {
  const t = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  return (t.length > cap ? `${t.slice(0, cap)}…` : t).replace(
    /\b(gh[a-z]_|axt_|axh_|axr_)[A-Za-z0-9_]{8,}/g,
    '$1[redacted]',
  );
}

function clampPage(n, max = 100) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 1;
  return Math.min(Math.max(Math.trunc(x), 1), max);
}

function clampPerPage(n, dflt, max = 100) {
  const x = Number(n);
  if (!Number.isFinite(x) || x <= 0) return dflt;
  return Math.min(Math.max(Math.trunc(x), 1), max);
}

function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) return v == null ? null : String(v);
  }
  return null;
}

function rejectRedirect(res, label) {
  if (
    res?.redirected === true ||
    res?.type === 'opaqueredirect' ||
    (res?.status >= 300 && res?.status < 400)
  ) {
    const err = new Error(`${label} -> ${res?.status || 302}: unexpected redirect refused`);
    err.status = res?.status >= 300 && res?.status < 400 ? res.status : 502;
    throw err;
  }
}

/**
 * Parse an RFC 8288 `Link` header fail-closed.
 * Supports commas inside `<uri>` and quoted parameters, splits space-separated `rel` tokens
 * case-insensitively (e.g. `rel="prev next"`), and verifies every link target URL parses as
 * http(s) with origin matching `expectedOrigin` when supplied.
 */
export function parseLinkHeader(linkHeader, expectedOrigin = null) {
  if (linkHeader == null || (typeof linkHeader === 'string' && !linkHeader.trim())) {
    return { present: false, valid: true, hasNext: null };
  }
  if (typeof linkHeader !== 'string') {
    return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
  }
  const s = linkHeader;
  const len = s.length;
  let i = 0;
  let count = 0;
  let hasNext = false;

  const skipWs = () => {
    while (i < len && (s[i] === ' ' || s[i] === '\t')) i++;
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    if (s[i] !== '<') {
      return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
    }
    i++;
    const urlStart = i;
    while (i < len && s[i] !== '>') {
      const code = s.charCodeAt(i);
      if (s[i] === '<' || code <= 0x20 || code === 0x7f) {
        return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
      }
      i++;
    }
    if (i >= len || s[i] !== '>') {
      return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
    }
    const rawUrl = s.slice(urlStart, i);
    i++;

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
    }
    if (expectedOrigin && parsedUrl.origin !== expectedOrigin) {
      return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
    }

    let entryRel = null;
    while (i < len) {
      skipWs();
      if (i >= len) break;
      if (s[i] === ',') {
        i++;
        skipWs();
        if (i >= len) {
          return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
        }
        break;
      }
      if (s[i] !== ';') {
        return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
      }
      i++;
      skipWs();
      const nameStart = i;
      while (i < len && /[A-Za-z0-9!#$%&'*+\-.^_`|~]/.test(s[i])) i++;
      const name = s.slice(nameStart, i).toLowerCase();
      if (!name) {
        return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
      }
      skipWs();
      let val = '';
      if (i < len && s[i] === '=') {
        i++;
        skipWs();
        if (i < len && s[i] === '"') {
          i++;
          let closed = false;
          while (i < len) {
            if (s[i] === '\\' && i + 1 < len) {
              val += s[i + 1];
              i += 2;
              continue;
            }
            if (s[i] === '"') {
              i++;
              closed = true;
              break;
            }
            val += s[i];
            i++;
          }
          if (!closed) {
            return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
          }
        } else {
          const valStart = i;
          while (i < len && s[i] !== ';' && s[i] !== ',' && s[i] !== ' ' && s[i] !== '\t') {
            i++;
          }
          val = s.slice(valStart, i);
          if (!val) {
            return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
          }
        }
      }
      if (name === 'rel' && entryRel === null) {
        entryRel = val;
      }
    }

    count++;
    if (entryRel != null) {
      const tokens = entryRel
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((t) => t.toLowerCase());
      if (tokens.includes('next')) {
        hasNext = true;
      }
    }
  }

  if (count === 0) {
    return { present: true, valid: false, hasNext: false, reason: 'invalid_link_header' };
  }
  return { present: true, valid: true, hasNext };
}

/** Parse GitHub's RFC 8288 Link header for rel="next". Returns true, false, or null if absent/invalid. */
export function parseHasNextLink(linkHeader, expectedOrigin = null) {
  const parsed = parseLinkHeader(linkHeader, expectedOrigin);
  if (!parsed.present || !parsed.valid) return null;
  return parsed.hasNext;
}

/** One pull request, including the fields a by-number lookup needs (draft, mergeable, head sha). */
export function mapPull(pr) {
  return {
    number: pr.number,
    title: String(pr.title || ''),
    body: String(pr.body || ''),
    author: pr.user?.login || null,
    state: pr.state,
    draft: Boolean(pr.draft),
    draftKnown: typeof pr.draft === 'boolean',
    merged: Boolean(pr.merged_at),
    mergeCommit: pr.merge_commit_sha || null,
    mergeable: pr.mergeable == null ? null : Boolean(pr.mergeable),
    mergeableState: pr.mergeable_state || 'unknown',
    createdAt: pr.created_at || null,
    updatedAt: pr.updated_at || null,
    mergedAt: pr.merged_at || null,
    pushedAt: pr.head?.repo?.pushed_at || null,
    url: pr.html_url,
    headRef: pr.head?.ref || null,
    headRepo: pr.head?.repo?.full_name || null,
    baseRef: pr.base?.ref || null,
    baseRepo: pr.base?.repo?.full_name || null,
    headSha: pr.head?.sha || null,
    labelsKnown: Array.isArray(pr.labels),
    labels: Array.isArray(pr.labels)
      ? pr.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
      : [],
  };
}

function mapPullReview(rv) {
  return {
    id: rv.id,
    author: rv.user?.login || null,
    state: rv.state,
    body: String(rv.body || ''),
    submittedAt: rv.submitted_at || null,
    // The head the review was submitted against; null counts as unpinnable (fail closed upstream).
    commitId: rv.commit_id || null,
    url: rv.html_url || null,
  };
}

function mapCommitActivity(c) {
  return {
    sha: c.sha || null,
    message: String(c.commit?.message || ''),
    author: c.author?.login || c.commit?.author?.name || null,
    authoredAt: c.commit?.author?.date || null,
    committedAt: c.commit?.committer?.date || null,
    date: c.commit?.committer?.date || c.commit?.author?.date || null,
    url: c.html_url || null,
  };
}

function commentParentNumber(c) {
  const url = String(c.issue_url || c.pull_request_url || '');
  const m = url.match(/\/(?:issues|pulls)\/(\d+)(?:$|[?#])/);
  return m ? Number(m[1]) : null;
}

function mapComment(c) {
  return {
    id: c.id,
    issueNumber: commentParentNumber(c),
    author: c.user?.login || null,
    body: String(c.body || ''),
    createdAt: c.created_at || null,
    updatedAt: c.updated_at || null,
    url: c.html_url || null,
    path: c.path || null,
    line: c.line ?? c.original_line ?? null,
  };
}

function mapIssue(issue) {
  const assignees = Array.isArray(issue.assignees)
    ? issue.assignees.map((a) => (typeof a === 'string' ? a : a?.login)).filter(Boolean)
    : [];
  if (!assignees.length && issue.assignee?.login) {
    assignees.push(issue.assignee.login);
  }
  return {
    number: issue.number,
    title: String(issue.title || ''),
    body: String(issue.body || ''),
    author: issue.user?.login || null,
    state: issue.state,
    pullRequest: Boolean(issue.pull_request),
    createdAt: issue.created_at || null,
    updatedAt: issue.updated_at || null,
    closedAt: issue.closed_at || null,
    url: issue.html_url,
    labels: Array.isArray(issue.labels)
      ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
      : [],
    assignees,
  };
}

/** RS256 JWT for GitHub App authentication (exp <= 10 min). */
export function appJwt({ appId, privateKeyPem, now = Date.now }) {
  const iat = Math.floor(now() / 1000) - 30;
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 9 * 60, iss: String(appId) }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const sig = signer.sign(createPrivateKey(privateKeyPem)).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

export class GitHubClient {
  constructor({
    appId,
    installationId,
    privateKeyPem,
    fetchImpl = fetch,
    now = Date.now,
    userAgent = 'axle-control-api',
    apiBase = API,
  }) {
    if (!appId || !installationId || !privateKeyPem)
      throw new Error('github app credentials incomplete');
    this.appId = appId;
    this.installationId = installationId;
    this.privateKeyPem = privateKeyPem;
    this.fetch = fetchImpl;
    this.now = now;
    this.userAgent = userAgent;
    this.apiBase = String(apiBase || API).replace(/\/$/, '');
    this.installation = null; // { token, exp }
  }

  async installationToken() {
    if (this.installation && this.installation.exp - 60_000 > this.now())
      return this.installation.token;
    const res = await this.fetch(
      `${this.apiBase}/app/installations/${this.installationId}/access_tokens`,
      {
        method: 'POST',
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${appJwt(this)}`,
          accept: 'application/vnd.github+json',
          'user-agent': this.userAgent,
        },
      },
    );
    rejectRedirect(res, 'github installation token');
    if (!res.ok) throw new Error(`github installation token -> ${res.status}`);
    const body = await res.json();
    this.installation = {
      token: body.token,
      exp: Date.parse(body.expires_at),
      permissions: body.permissions && typeof body.permissions === 'object' ? body.permissions : {},
    };
    return body.token;
  }

  /** The installation token's permissions as GitHub granted them ({ actions: 'write', contents: 'read', ... }). */
  async installationPermissions() {
    await this.installationToken();
    return { ...(this.installation?.permissions || {}) };
  }

  /**
   * workflow_dispatch of `workflow` (file name) at `ref` (plan unit A7, POST /api/releases/build). GitHub answers
   * 204 with no run id, or 200 with `workflow_run_id` / `html_url` where run details are returned; either way
   * { runId, url } (null when GitHub did not say).
   */
  async dispatchWorkflow(repo, workflow, ref, inputs = {}) {
    const j = await this.api(
      'POST',
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      { ref, inputs },
    );
    return { runId: j.workflow_run_id ?? null, url: j.html_url || j.run_url || null };
  }

  /**
   * Recent runs of one workflow on `repo` (GET /repos/:repo/actions/workflows/:workflow/runs).
   * Returns safe metadata only (no logs, no artifacts, no credentials).
   */
  async listWorkflowRuns(repo, workflow, { branch = '', perPage = 10 } = {}) {
    const n = Math.min(Math.max(Number(perPage) || 10, 1), 30);
    const qs = new URLSearchParams({ per_page: String(n) });
    if (branch) qs.set('branch', String(branch));
    const j = await this.api(
      'GET',
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?${qs.toString()}`,
    );
    const list = Array.isArray(j.workflow_runs) ? j.workflow_runs : [];
    return list.map((run) => ({
      id: run.id ?? null,
      runNumber: run.run_number ?? null,
      status: run.status ?? null,
      conclusion: run.conclusion ?? null,
      event: run.event ?? null,
      headBranch: run.head_branch ?? null,
      headSha: run.head_sha ?? null,
      createdAt: run.created_at ?? null,
      updatedAt: run.updated_at ?? null,
      url: run.html_url ?? null,
    }));
  }

  /** Fetch one GitHub Actions workflow run by id (AX9 dispatch-to-run correlation & #2052 fork check). */
  async getWorkflowRun(repo, runId) {
    const id = String(runId ?? '').trim();
    if (!/^\d+$/.test(id)) throw new HttpError(400, 'workflow runId must be numeric');
    const run = await this.api('GET', `/repos/${repo}/actions/runs/${id}`);
    return {
      id: run.id ?? null,
      runNumber: run.run_number ?? null,
      status: run.status ?? null,
      conclusion: run.conclusion ?? null,
      event: run.event ?? null,
      headBranch: run.head_branch ?? null,
      headSha: run.head_sha ?? null,
      headRepository: run.head_repository?.full_name ?? null,
      headRepositoryId: run.head_repository?.id ?? null,
      repositoryId: run.repository?.id ?? null,
      createdAt: run.created_at ?? null,
      updatedAt: run.updated_at ?? null,
      url: run.html_url ?? null,
    };
  }

  /**
   * Rerun failed GitHub Actions jobs for explicit `runIds` or for the newest failed completed
   * workflow runs on `headSha` (POST /repos/:repo/actions/runs/:run_id/rerun-failed-jobs).
   * Used by the check-fix loop (WT F19, PL F11) for at most one automatic rerun before spending
   * coder tokens. Returns `{ rerun, runIds, count }`.
   */
  async rerunFailedJobs(repo, { headSha = null, runIds = null } = {}) {
    let ids = [];
    if (Array.isArray(runIds) && runIds.length) {
      for (const raw of runIds) {
        const id = String(raw ?? '').trim();
        if (/^\d+$/.test(id)) ids.push(id);
      }
    } else if (headSha) {
      const j = await this.api(
        'GET',
        `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=100`,
      );
      const runs = Array.isArray(j.workflow_runs) ? j.workflow_runs : [];
      const failedConclusions = new Set([
        'failure',
        'timed_out',
        'cancelled',
        'action_required',
        'stale',
        'startup_failure',
      ]);
      const latestByGroup = new Map();
      for (const run of runs) {
        if (!run?.id) continue;
        const key = JSON.stringify([run.workflow_id, run.event, run.head_branch]);
        const cur = latestByGroup.get(key);
        if (
          !cur ||
          Date.parse(run.created_at) > Date.parse(cur.created_at) ||
          (Date.parse(run.created_at) === Date.parse(cur.created_at) &&
            Number(run.id) > Number(cur.id))
        ) {
          latestByGroup.set(key, run);
        }
      }
      for (const run of latestByGroup.values()) {
        if (run.status === 'completed' && failedConclusions.has(run.conclusion)) {
          ids.push(String(run.id));
        }
      }
    }
    ids = [...new Set(ids)];
    if (!ids.length) return { rerun: false, runIds: [], count: 0 };
    const triggered = [];
    for (const id of ids) {
      await this.api('POST', `/repos/${repo}/actions/runs/${id}/rerun-failed-jobs`, {});
      triggered.push(id);
    }
    return { rerun: triggered.length > 0, runIds: triggered, count: triggered.length };
  }

  async apiWithMeta(method, path, body, { accept = 'application/vnd.github+json' } = {}) {
    const token = await this.installationToken();
    const res = await this.fetch(`${this.apiBase}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${token}`,
        accept,
        'user-agent': this.userAgent,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    rejectRedirect(res, `github ${method} ${path}`);
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 200) };
    }
    if (!res.ok) {
      // The response body (GitHub's `message` plus `errors`) is what tells a
      // 422 "Can not approve your own pull request" from any other 422; keep a
      // truncated, token-redacted copy in the message and on the error.
      const detail = redactBody(
        json.errors ? JSON.stringify({ message: json.message, errors: json.errors }) : text,
        300,
      );
      const err = new Error(
        `github ${method} ${path} -> ${res.status}: ${json.message || 'error'}${detail ? ` ${detail}` : ''}`,
      );
      err.status = res.status;
      err.body = detail;
      throw err;
    }
    return { json, headers: res.headers ?? null, status: res.status };
  }

  async api(method, path, body, opts = {}) {
    const { json } = await this.apiWithMeta(method, path, body, opts);
    return json;
  }

  /**
   * Walk all pages of a GitHub REST list endpoint, failing closed on any non-array response,
   * malformed entry, malformed or cross-origin Link header, page cap truncation, Link `rel="next"`
   * still present at cap, or hitting `maxItems` (such as GitHub's 250-commit cap on `/pulls/:n/commits`).
   */
  async paginateStrict(buildPath, mapItem, { perPage = 100, maxPages = 50, maxItems = null } = {}) {
    let expectedOrigin;
    try {
      expectedOrigin = new URL(this.apiBase).origin;
    } catch {
      return { items: [], complete: false, pages: 0, reason: 'invalid_api_base' };
    }
    const per = clampPerPage(perPage, 100, 100);
    const capPages = clampPage(maxPages, 100);
    const items = [];
    let pages = 0;
    for (let page = 1; page <= capPages; page++) {
      pages = page;
      const { json, headers } = await this.apiWithMeta('GET', buildPath(per, page));
      if (!Array.isArray(json)) {
        return { items: [], complete: false, pages, reason: 'non_array_page' };
      }
      for (const row of json) {
        if (!row || typeof row !== 'object') {
          return { items: [], complete: false, pages, reason: 'malformed_item' };
        }
        items.push(mapItem(row));
      }
      const link = parseLinkHeader(headerGet(headers, 'link'), expectedOrigin);
      if (!link.valid) {
        return { items: [], complete: false, pages, reason: 'invalid_link_header' };
      }
      const hasNext = link.hasNext;
      if (maxItems != null && items.length >= maxItems) {
        return { items, complete: false, pages, reason: 'item_cap_reached' };
      }
      if (hasNext === true) {
        if (page === capPages) {
          return { items, complete: false, pages, reason: 'page_cap_reached' };
        }
        continue;
      }
      if (json.length < per || hasNext === false) {
        return { items, complete: true, pages };
      }
      if (page === capPages) {
        return { items, complete: false, pages, reason: 'page_cap_reached' };
      }
    }
    return { items, complete: false, pages, reason: 'page_cap_reached' };
  }

  /** The App's own slug (GET /app, authenticated as the App); its PR/review identity is `<slug>[bot]`. */
  async appSlug() {
    if (this.slug) return this.slug;
    const res = await this.fetch(`${this.apiBase}/app`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${appJwt(this)}`,
        accept: 'application/vnd.github+json',
        'user-agent': this.userAgent,
      },
    });
    rejectRedirect(res, 'github GET /app');
    if (!res.ok) throw new Error(`github GET /app -> ${res.status}`);
    const j = await res.json();
    if (typeof j.slug !== 'string' || !j.slug)
      throw new Error('github GET /app answered without a slug');
    this.slug = j.slug;
    return j.slug;
  }

  /**
   * App JWT call (not an installation token). The error includes only HTTP status so a hook
   * secret in any response body is never copied into error messages or logs.
   */
  async appApi(method, path, body) {
    const res = await this.fetch(`${this.apiBase}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${appJwt(this)}`,
        accept: 'application/vnd.github+json',
        'user-agent': this.userAgent,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    rejectRedirect(res, `github ${method} ${path}`);
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) {
      const err = new Error(`github ${method} ${path} -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  async hookConfig() {
    return this.appApi('GET', '/app/hook/config');
  }

  async updateHookConfig(body) {
    return this.appApi('PATCH', '/app/hook/config', body);
  }

  async appEvents() {
    const app = await this.appApi('GET', '/app');
    return Array.isArray(app.events) ? app.events.map((event) => String(event)) : [];
  }

  async hookDeliveries() {
    const page = await this.appApi('GET', '/app/hook/deliveries?per_page=30');
    return Array.isArray(page) ? page : [];
  }

  async redeliverHook(id) {
    const delivery = encodeURIComponent(String(id));
    return this.appApi('POST', `/app/hook/deliveries/${delivery}/attempts`);
  }

  /** Login GitHub attributes this App's commits, PRs and reviews to. */
  async botLogin() {
    return `${await this.appSlug()}[bot]`;
  }

  /** File content at a ref (decoded utf8) or null when absent. */
  async getFile(repo, path, ref) {
    try {
      const j = await this.api(
        'GET',
        `/repos/${repo}/contents/${encodeURI(path)}?ref=${encodeURIComponent(ref)}`,
      );
      if (j.encoding !== 'base64') throw new Error('unexpected encoding');
      return { text: Buffer.from(j.content, 'base64').toString('utf8'), sha: j.sha };
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Upload `bytes` (Buffer) as a git blob in `repo` (POST git/blobs, base64): the runner `fetch` op (plan WR15)
   * commits it by sha into the PR tree. Returns `{ sha, size }`.
   */
  async createBlob(repo, bytes) {
    const buf = Buffer.from(bytes);
    const j = await this.api('POST', `/repos/${repo}/git/blobs`, {
      content: buf.toString('base64'),
      encoding: 'base64',
    });
    return { sha: j.sha, size: buf.length };
  }

  async headSha(repo, branch) {
    const j = await this.api('GET', `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
    return j.object.sha;
  }

  /** `{ name, sha, protected }` or null when the branch does not exist. Does not create it. */
  async getBranch(repo, name) {
    try {
      const j = await this.api('GET', `/repos/${repo}/branches/${encodeURIComponent(name)}`);
      return { name: j.name || name, sha: j.commit?.sha || null, protected: Boolean(j.protected) };
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /** Required status context names on `branch` (classic protection + branch rulesets). An unprotected branch is []. */
  async requiredStatusContexts(repo, branch) {
    const names = [];
    const seen = new Set();
    const push = (name) => {
      if (!name || seen.has(name)) return;
      seen.add(name);
      names.push(name);
    };
    let classicErr = null;
    try {
      const body = await this.api(
        'GET',
        `/repos/${repo}/branches/${encodeURIComponent(branch)}/protection`,
      );
      for (const check of checksFromProtection(body)) push(check.context);
    } catch (err) {
      if (err.status === 403) classicErr = err;
      else if (err.status !== 404) throw err;
    }
    try {
      const rules = await this.api(
        'GET',
        `/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`,
      );
      for (const check of checksFromRuleset({ rules: Array.isArray(rules) ? rules : [] })) {
        push(check.context);
      }
    } catch (err) {
      // Rulesets API may 404/403 on repos without rulesets or older app permissions; keep classic contexts.
      if (err.status !== 404 && err.status !== 403) throw err;
    }
    if (classicErr && !names.length) throw classicErr;
    return names;
  }

  /** Active merge-queue refs (`gh-readonly-queue/*`) as `{ ref, sha }[]`; 404 is `[]`. */
  async listMergeQueueRefs(repo) {
    try {
      const body = await this.api(
        'GET',
        `/repos/${repo}/git/matching-refs/heads/gh-readonly-queue/`,
      );
      if (!Array.isArray(body)) return [];
      return body
        .filter(
          (item) => item && typeof item.ref === 'string' && typeof item.object?.sha === 'string',
        )
        .map((item) => ({ ref: item.ref, sha: item.object.sha }));
    } catch (err) {
      if (err.status === 404) return [];
      throw err;
    }
  }

  /**
   * Commit statuses on `sha` (paginated, newest first as returned by GitHub):
   * `[{ id, context, state, creatorLogin, description, createdAt, updatedAt }]`.
   */
  async commitStatuses(repo, sha) {
    const statuses = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await this.api(
        'GET',
        `/repos/${repo}/commits/${encodeURIComponent(sha)}/statuses?per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch) || !batch.length) break;
      for (const st of batch) {
        if (!st || typeof st !== 'object') continue;
        statuses.push({
          id: st.id == null ? null : String(st.id),
          context: typeof st.context === 'string' ? st.context : '',
          state: typeof st.state === 'string' ? st.state : '',
          creatorLogin: typeof st.creator?.login === 'string' ? st.creator.login : null,
          description: typeof st.description === 'string' ? st.description : '',
          createdAt: st.created_at || null,
          updatedAt: st.updated_at || null,
        });
      }
      if (batch.length < 100) break;
    }
    return statuses;
  }

  /** The repository default branch. A missing name is an error, not a guess of `main`. */
  async defaultBranch(repo) {
    const j = await this.api('GET', `/repos/${repo}`);
    if (typeof j.default_branch !== 'string' || !j.default_branch)
      throw new Error(`github repo ${repo} has no default branch`);
    return j.default_branch;
  }

  /**
   * Create `branch` from `base`, commit `files` ({path: content}) on it, and
   * open a PR. Idempotent on the branch: an existing branch is reused. `draft` opens it as a draft (C90.1 picker);
   * an open PR on the branch is reused and its title/body are kept current. When an existing branch already has an
   * identical tree for `files`, no redundant no-op commit is pushed.
   */
  async openPullRequest({
    repo,
    base,
    branch,
    files,
    title,
    body,
    author,
    draft = false,
    commitMessage,
  }) {
    const baseSha = await this.headSha(repo, base);
    let branchSha;
    let createdBranch = false;
    try {
      branchSha = await this.headSha(repo, branch);
    } catch (err) {
      if (err.status !== 404) throw err;
      await this.api('POST', `/repos/${repo}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: baseSha,
      });
      branchSha = baseSha;
      createdBranch = true;
    }
    const commit = await this.api('GET', `/repos/${repo}/git/commits/${branchSha}`);
    const tree = [];
    for (const [path, content] of Object.entries(files)) {
      const blob = await this.api('POST', `/repos/${repo}/git/blobs`, {
        content: Buffer.from(content, 'utf8').toString('base64'),
        encoding: 'base64',
      });
      tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const newTree = await this.api('POST', `/repos/${repo}/git/trees`, {
      base_tree: commit.tree.sha,
      tree,
    });
    const sameTree =
      !createdBranch &&
      Boolean(commit.tree?.sha && newTree?.sha) &&
      String(newTree.sha).toLowerCase() === String(commit.tree.sha).toLowerCase();
    let headSha = branchSha;
    if (!sameTree) {
      const newCommit = await this.api('POST', `/repos/${repo}/git/commits`, {
        message: commitMessage || title,
        tree: newTree.sha,
        parents: [branchSha],
        ...(author
          ? {
              author: { ...author, date: new Date(this.now()).toISOString() },
              committer: { ...author, date: new Date(this.now()).toISOString() },
            }
          : {}),
      });
      await this.api('PATCH', `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
        sha: newCommit.sha,
        force: false,
      });
      headSha = newCommit.sha;
    }
    const existing = await this.api(
      'GET',
      `/repos/${repo}/pulls?head=${
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        encodeURIComponent(repo.split('/')[0] + ':' + branch)
      }&state=open`,
    );
    if (Array.isArray(existing) && existing.length) {
      const pr = existing[0];
      const patch = {};
      if (title != null && pr.title !== title) patch.title = title;
      if (body != null && pr.body !== body) patch.body = body;
      if (Object.keys(patch).length) {
        await this.api('PATCH', `/repos/${repo}/pulls/${pr.number}`, patch);
      }
      return {
        number: pr.number,
        url: pr.html_url,
        branch,
        sha: headSha,
        reused: true,
      };
    }
    const pr = await this.api('POST', `/repos/${repo}/pulls`, {
      title,
      head: branch,
      base,
      body,
      maintainer_can_modify: true,
      ...(draft ? { draft: true } : {}),
    });
    return { number: pr.number, url: pr.html_url, branch, sha: headSha, reused: false };
  }

  /**
   * Rebuild a dedicated default-model Save branch from `baseSha` (or current `base`) through the Git
   * Data API. The new commit's tree is current base plus `files`. When `expectedSha` is set, that
   * commit is the first parent so the ref update is a fast-forward (`force: false`). A concurrent
   * writer then fails the update instead of being overwritten. Only `model-auth/…-model-save`
   * branches are accepted.
   */
  async rebuildBranchFromBase({
    repo,
    base,
    baseSha: pinnedBaseSha = null,
    branch,
    files,
    message,
    author,
    expectedSha = null,
  }) {
    if (!/^model-auth\/[^/]+\/[^/]+-model-save$/.test(String(branch || ''))) {
      throw Object.assign(new Error(`refusing to rebuild non-save branch ${branch}`), {
        status: 409,
      });
    }
    const baseSha = pinnedBaseSha || (await this.headSha(repo, base));
    const baseCommit = await this.api('GET', `/repos/${repo}/git/commits/${baseSha}`);
    const tree = [];
    for (const [path, content] of Object.entries(files || {})) {
      const blob = await this.api('POST', `/repos/${repo}/git/blobs`, {
        content: Buffer.from(content, 'utf8').toString('base64'),
        encoding: 'base64',
      });
      tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const newTree = await this.api('POST', `/repos/${repo}/git/trees`, {
      base_tree: baseCommit.tree.sha,
      tree,
    });
    let currentSha = null;
    try {
      currentSha = await this.headSha(repo, branch);
    } catch (err) {
      if (err.status !== 404) throw err;
    }
    if (expectedSha && !currentSha) {
      throw Object.assign(
        new Error(
          `save branch ${branch} was deleted after it was inspected; refusing to recreate it`,
        ),
        { status: 409 },
      );
    }
    if (
      expectedSha &&
      currentSha &&
      String(currentSha).toLowerCase() !== String(expectedSha).toLowerCase()
    ) {
      throw Object.assign(
        new Error(`save branch ${branch} moved from the inspected head; refusing to rewrite it`),
        { status: 409 },
      );
    }
    const parents = currentSha ? [currentSha, baseSha] : [baseSha];
    const newCommit = await this.api('POST', `/repos/${repo}/git/commits`, {
      message: message || `rebuild ${branch} from ${base}`,
      tree: newTree.sha,
      parents,
      ...(author
        ? {
            author: { ...author, date: new Date(this.now()).toISOString() },
            committer: { ...author, date: new Date(this.now()).toISOString() },
          }
        : {}),
    });
    if (!currentSha) {
      await this.api('POST', `/repos/${repo}/git/refs`, {
        ref: `refs/heads/${branch}`,
        sha: newCommit.sha,
      });
    } else {
      await this.api('PATCH', `/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
        sha: newCommit.sha,
        force: false,
      });
    }
    const headSha = await this.headSha(repo, branch);
    if (String(headSha).toLowerCase() !== String(newCommit.sha).toLowerCase()) {
      throw Object.assign(new Error(`rebuilt branch ${branch} did not move to the new commit`), {
        status: 409,
      });
    }
    return { branch, sha: headSha, baseSha, previousSha: currentSha };
  }

  /**
   * Create a label when the repo does not have it. 422 or 409 means it already exists (or GitHub
   * rejected a duplicate); the caller then applies it. Issues write is enough. This does not
   * change the App's permissions.
   */
  async ensureIssueLabel(repo, name, { color = 'EDEDED', description = 'Axle issue label' } = {}) {
    try {
      await this.api('POST', `/repos/${repo}/labels`, {
        name,
        color,
        description: String(description).slice(0, 100),
      });
    } catch (err) {
      if (err.status !== 422 && err.status !== 409) throw err;
    }
  }

  /**
   * Ensure `name` exists and add it to the issue/PR. 422 from the create call means the label
   * already exists. Used by the tool-grant applier; the hunk shape, not the label, is the gate.
   */
  async labelIssue(repo, number, name) {
    try {
      await this.api('POST', `/repos/${repo}/labels`, {
        name,
        color: '1D76DB',
        description: 'Axle tool-grant: additive MCP toolFilter on an already-connected hub server',
      });
    } catch (err) {
      if (err.status !== 422 && err.status !== 409) throw err;
    }
    await this.api('POST', `/repos/${repo}/issues/${number}/labels`, { labels: [name] });
  }

  /**
   * Create or update a repository Actions variable (App permission "Variables: write"). Variables are plain
   * configuration the workflow reads as `vars.<NAME>`; secrets never go through here.
   */
  async setRepositoryVariable(repo, name, value) {
    if (!/^[A-Z][A-Z0-9_]{0,99}$/.test(name))
      throw new Error(`repository variable name ${JSON.stringify(name)} is invalid`);
    try {
      await this.api('PATCH', `/repos/${repo}/actions/variables/${name}`, {
        name,
        value: String(value),
      });
    } catch (err) {
      if (err.status !== 404) throw err;
      await this.api('POST', `/repos/${repo}/actions/variables`, { name, value: String(value) });
    }
  }

  /** Account login owning this GitHub App installation (cached). */
  async installationOwner() {
    if (this._installationOwner) return this._installationOwner;
    const res = await this.fetch(`${this.apiBase}/app/installations/${this.installationId}`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${appJwt(this)}`,
        accept: 'application/vnd.github+json',
        'user-agent': this.userAgent,
      },
    });
    rejectRedirect(res, 'github installation owner');
    if (!res.ok) {
      const err = new Error(`github installation owner -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const body = await res.json();
    const owner = String(body?.account?.login || '').trim();
    if (owner) this._installationOwner = owner;
    return owner;
  }

  /** Repository metadata for exact owner/default-branch checks. */
  async getRepository(repo) {
    const j = await this.api('GET', `/repos/${repo}`);
    return {
      fullName: String(j?.full_name || ''),
      owner: String(j?.owner?.login || ''),
      name: String(j?.name || ''),
      defaultBranch: String(j?.default_branch || ''),
    };
  }

  /**
   * Read a regular workflow file blob at `ref`, traversing the Git tree segment-by-segment
   * from the documented `GET /repos/{repo}/git/trees/{ref}` endpoint and verifying regular
   * blob mode (100644/100755 only; rejects symlinks 120000, trees 040000, submodules 160000)
   * before fetching content and enforcing `maxBytes`. Returns `{ bytes, size, sha256 }` or null on 404.
   */
  async getWorkflowBlob(repo, path, ref, { maxBytes = 256 * 1024 } = {}) {
    const segments = String(path || '')
      .split('/')
      .filter(Boolean);
    if (!segments.length) return null;
    // Resolve branch name or commit SHA explicitly to its root tree SHA before calling /git/trees/{tree_sha}.
    let commitSha = ref;
    if (!/^[0-9a-fA-F]{40}$/.test(commitSha)) {
      let refDoc;
      try {
        refDoc = await this.api(
          'GET',
          `/repos/${repo}/git/ref/heads/${encodeURIComponent(commitSha)}`,
        );
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
      commitSha = refDoc?.object?.sha || '';
      if (!commitSha) return null;
    }
    let commitDoc;
    try {
      commitDoc = await this.api(
        'GET',
        `/repos/${repo}/git/commits/${encodeURIComponent(commitSha)}`,
      );
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
    let treeSha = commitDoc?.tree?.sha || '';
    if (!treeSha) return null;
    let entry = null;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      let tree;
      try {
        tree = await this.api('GET', `/repos/${repo}/git/trees/${encodeURIComponent(treeSha)}`);
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
      const entries = Array.isArray(tree?.tree) ? tree.tree : [];
      entry = entries.find((e) => e?.path === seg);
      if (!entry) return null;
      if (i < segments.length - 1) {
        if (entry.type !== 'tree' || entry.mode !== '040000' || !entry.sha) {
          throw Object.assign(new Error('workflow parent path is not a directory'), {
            code: 'not_regular_blob',
          });
        }
        treeSha = entry.sha;
      }
    }
    if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) {
      throw Object.assign(new Error('workflow path is not a regular blob'), {
        code: 'not_regular_blob',
      });
    }
    if (typeof entry.size === 'number' && entry.size > maxBytes) {
      throw Object.assign(new Error(`workflow file exceeds ${maxBytes} bytes`), {
        code: 'too_large',
      });
    }
    const blob = await this.api('GET', `/repos/${repo}/git/blobs/${encodeURIComponent(entry.sha)}`);
    if (blob?.encoding !== 'base64' || typeof blob.content !== 'string') {
      throw new Error('unexpected blob encoding');
    }
    if (typeof blob.size === 'number' && blob.size > maxBytes) {
      throw Object.assign(new Error(`workflow file exceeds ${maxBytes} bytes`), {
        code: 'too_large',
      });
    }
    const bytes = Buffer.from(blob.content, 'base64');
    if (bytes.length > maxBytes) {
      throw Object.assign(new Error(`workflow file exceeds ${maxBytes} bytes`), {
        code: 'too_large',
      });
    }
    return {
      bytes,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  /** Best-effort revocation of an installation access token (never throws or logs the token). */
  async revokeInstallationToken(token) {
    if (!token) return;
    try {
      await this.fetch(`${this.apiBase}/installation/token`, {
        method: 'DELETE',
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'user-agent': this.userAgent,
        },
      });
    } catch {
      // Best-effort revocation only; caller already fails closed and omits the token.
    }
  }

  /**
   * Repo-scoped, permission-limited installation token for a coding runner
   * (PRD 9.3). Never uses or fills the shared cache: the returned token is
   * handed to exactly one Job and expires on GitHub's schedule (~1h).
   */
  async scopedInstallationToken({ repositories, permissions }) {
    if (!Array.isArray(repositories) || !repositories.length)
      throw new Error('scoped token needs repositories');
    const res = await this.fetch(
      `${this.apiBase}/app/installations/${this.installationId}/access_tokens`,
      {
        method: 'POST',
        redirect: 'manual',
        headers: {
          authorization: `Bearer ${appJwt(this)}`,
          accept: 'application/vnd.github+json',
          'user-agent': this.userAgent,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ repositories, permissions }),
      },
    );
    rejectRedirect(res, 'github scoped installation token');
    if (!res.ok) {
      const err = new Error(`github scoped installation token -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const body = await res.json();
    return {
      token: body.token,
      expiresAt: body.expires_at,
      permissions: body.permissions || permissions,
    };
  }

  /**
   * Lightweight tag `tag` at `sha` (POST git/refs). Idempotent: an existing tag at the same sha answers
   * { existing: true }; an existing tag at another sha is a 409.
   */
  async createTag(repo, tag, sha) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(tag))
      throw Object.assign(new Error('invalid tag name'), { status: 400 });
    try {
      const j = await this.api('POST', `/repos/${repo}/git/refs`, { ref: `refs/tags/${tag}`, sha });
      return { ref: j.ref, sha: j.object?.sha || sha, existing: false };
    } catch (err) {
      if (err.status !== 422) throw err;
      const cur = await this.api('GET', `/repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
      const curSha = cur.object?.sha || '';
      if (curSha && (curSha === sha || curSha.startsWith(sha) || sha.startsWith(curSha)))
        return { ref: cur.ref, sha: curSha, existing: true };
      throw Object.assign(
        new Error(`tag ${tag} already exists at ${curSha.slice(0, 8)}, not ${sha.slice(0, 8)}`),
        { status: 409 },
      );
    }
  }

  /** Filenames changed by a PR (paginated, capped at 3000 like GitHub itself). */
  async pullRequestFiles(repo, number) {
    const files = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.api(
        'GET',
        `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch) || !batch.length) break;
      for (const f of batch) if (f && typeof f.filename === 'string') files.push(f.filename);
      if (batch.length < 100) break;
    }
    return files;
  }

  /**
   * Fail-closed PR file path enumeration for security-sensitive path gates (e.g. wikiReviewer).
   * Includes BOTH `filename` and `previous_filename` (for renames/moves), and returns `null`
   * if any page response is non-array, any item lacks a valid string `filename` (or has an
   * invalid `previous_filename`), or pagination hits GitHub's 3,000-file truncation cap
   * (`page === 30 && batch.length === 100`).
   */
  async pullRequestFilesStrict(repo, number) {
    const files = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.api(
        'GET',
        `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch)) return null;
      if (!batch.length) break;
      for (const f of batch) {
        if (!f || typeof f.filename !== 'string' || !f.filename) return null;
        files.push(f.filename);
        if (f.previous_filename !== undefined && f.previous_filename !== null) {
          if (typeof f.previous_filename !== 'string' || !f.previous_filename) return null;
          files.push(f.previous_filename);
        }
      }
      if (batch.length < 100) break;
      if (page === 30) return null;
    }
    return files;
  }

  /**
   * Files changed by a PR with their status (added | modified | removed | renamed) and line counts.
   * Same pagination and cap as pullRequestFiles.
   */
  async pullRequestFileDetails(repo, number) {
    const files = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.api(
        'GET',
        `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch) || !batch.length) break;
      for (const f of batch) {
        if (f && typeof f.filename === 'string')
          files.push({
            filename: f.filename,
            status: String(f.status || 'modified'),
            additions: Number(f.additions) || 0,
            deletions: Number(f.deletions) || 0,
          });
      }
      if (batch.length < 100) break;
    }
    return files;
  }

  /** Commits on a pull request (paginated; GitHub lists at most 250). */
  async pullRequestCommits(repo, number) {
    const commits = [];
    for (let page = 1; page <= 3; page++) {
      const batch = await this.api(
        'GET',
        `/repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch) || !batch.length) break;
      for (const c of batch) {
        const committedAt = c.commit?.committer?.date || c.commit?.author?.date || null;
        commits.push({
          sha: c.sha,
          parents: Array.isArray(c.parents) ? c.parents.length : 0,
          authorLogin: c.author?.login || null,
          authorName: c.commit?.author?.name || null,
          authorEmail: c.commit?.author?.email || null,
          committerLogin: c.committer?.login || null,
          committerName: c.commit?.committer?.name || null,
          committerEmail: c.commit?.committer?.email || null,
          ...(committedAt ? { committedAt } : {}),
          verified: c.commit?.verification?.verified === true,
        });
      }
      if (batch.length < 100) break;
    }
    return commits;
  }

  /**
   * PRs merged into `repo` with `since <= merged_at < until` (ISO strings). Walks the closed PRs
   * newest-updated first and stops at the first page whose last entry was updated before `since`
   * (a merge always bumps updated_at), so a quiet day costs one request per repository.
   */
  async listMergedPullRequests(repo, { since, until, maxPages = 5 }) {
    const sinceMs = Date.parse(since);
    const untilMs = Date.parse(until);
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.api(
        'GET',
        `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch) || !batch.length) break;
      for (const pr of batch) {
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (!pr || !pr.merged_at) continue;
        const mergedMs = Date.parse(pr.merged_at);
        if (mergedMs >= sinceMs && mergedMs < untilMs) {
          out.push({
            repo,
            number: pr.number,
            title: String(pr.title || ''),
            author: pr.user?.login || null,
            mergedAt: pr.merged_at,
            url: pr.html_url,
            labels: Array.isArray(pr.labels)
              ? pr.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
              : [],
            baseRef: pr.base?.ref || null,
            mergeCommit: pr.merge_commit_sha || null,
            headSha: pr.head?.sha || null,
          });
        }
      }
      const last = batch[batch.length - 1];
      if (batch.length < 100 || (last?.updated_at && Date.parse(last.updated_at) < sinceMs)) break;
    }
    out.sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
    return out;
  }

  /** Unified diff of a PR as text, truncated to `cap` bytes. */
  async pullRequestDiff(repo, number, cap = 200 * 1024) {
    const token = await this.installationToken();
    const res = await this.fetch(`${this.apiBase}/repos/${repo}/pulls/${number}`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github.diff',
        'user-agent': this.userAgent,
      },
    });
    rejectRedirect(res, 'github GET pull diff');
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`github GET pull diff -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return text.length > cap
      ? `${text.slice(0, cap)}\n... [diff truncated at ${cap} bytes]\n`
      : text;
  }

  /**
   * Full unified diff of a PR for paginated delivery. Falls back to paginating
   * `/pulls/:number/files` when GitHub returns 406 (diff too large). Enforces
   * `maxTotalBytes` explicitly without silently clipping.
   */
  async pullRequestDiffPaginated(repo, number, { maxTotalBytes = 10 * 1024 * 1024 } = {}) {
    const token = await this.installationToken();
    const res = await this.fetch(`${this.apiBase}/repos/${repo}/pulls/${number}`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github.diff',
        'user-agent': this.userAgent,
      },
    });
    rejectRedirect(res, 'github GET pull diff');
    if (res.ok) {
      const raw = await res.text();
      const hardTruncated = raw.length > maxTotalBytes;
      return {
        text: hardTruncated ? raw.slice(0, maxTotalBytes) : raw,
        totalBytes: raw.length,
        hardTruncated,
        assembledFromFiles: false,
        omittedFiles: [],
      };
    }
    if (res.status !== 406) {
      await res.text().catch(() => {});
      const err = new Error(`github GET pull diff -> ${res.status}`);
      err.status = res.status;
      throw err;
    }
    // 406: GitHub diff endpoint limit exceeded; assemble from paginated PR files.
    const parts = [];
    const omittedFiles = [];
    let totalBytes = 0;
    let hardTruncated = false;
    for (let page = 1; page <= 30; page++) {
      const batch = await this.pullRequestFilesPage(repo, number, { perPage: 100, page });
      const files = Array.isArray(batch?.files) ? batch.files : [];
      for (const f of files) {
        if (!f.patch) {
          omittedFiles.push(f.filename);
          continue;
        }
        const section = `diff --git a/${f.filename} b/${f.filename}\n--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch}\n`;
        if (totalBytes + section.length > maxTotalBytes) {
          const remaining = Math.max(0, maxTotalBytes - totalBytes);
          if (remaining > 0) parts.push(section.slice(0, remaining));
          totalBytes += section.length;
          hardTruncated = true;
          break;
        }
        parts.push(section);
        totalBytes += section.length;
      }
      if (hardTruncated || files.length < 100) break;
    }
    return {
      text: parts.join(''),
      totalBytes,
      hardTruncated,
      assembledFromFiles: true,
      omittedFiles,
    };
  }

  /** compare status of head against base: identical | behind | ahead | diverged; null when either ref is unknown (404). */
  async compareStatus(repo, base, head) {
    try {
      const j = await this.api(
        'GET',
        `/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      );
      return typeof j.status === 'string' ? j.status : null;
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Compare base...head with its files and commits (GitHub caps files at 300 and commits at 250):
   * { status, aheadBy, behindBy, mergeBaseSha, files: [{filename, status, previousFilename, patch}],
   *   commits: [{sha, message, date, author, email}] };
   * null when either ref is unknown (404).
   */
  async compareCommits(repo, base, head) {
    let j;
    try {
      j = await this.api(
        'GET',
        `/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=100`,
      );
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
    return {
      status: typeof j.status === 'string' ? j.status : null,
      aheadBy: Number(j.ahead_by) || 0,
      behindBy: Number(j.behind_by) || 0,
      mergeBaseSha: typeof j.merge_base_commit?.sha === 'string' ? j.merge_base_commit.sha : null,
      filesComplete: Array.isArray(j.files) && j.files.length < 300,
      files: (Array.isArray(j.files) ? j.files : []).map((f) => ({
        filename: f.filename,
        status: String(f.status || 'modified'),
        previousFilename: f.previous_filename || null,
        patch: f.patch == null ? null : String(f.patch),
      })),
      commits: (Array.isArray(j.commits) ? j.commits : []).map((c) => ({
        sha: c.sha,
        message: String(c.commit?.message || ''),
        date: c.commit?.committer?.date || c.commit?.author?.date || null,
        author: c.commit?.author?.name || c.author?.login || null,
        email: c.commit?.author?.email || null,
        committer: c.commit?.committer?.name || c.committer?.login || null,
        committerEmail: c.commit?.committer?.email || null,
      })),
    };
  }

  /** Every blob at a ref (git trees API, recursive): { truncated, files: [{path, sha, size, mode}] }. */
  async treeFiles(repo, ref) {
    const j = await this.api(
      'GET',
      `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    );
    return {
      truncated: Boolean(j.truncated),
      files: (Array.isArray(j.tree) ? j.tree : [])
        .filter((e) => e && e.type === 'blob')
        .map((e) => ({
          path: e.path,
          sha: e.sha,
          size: Number(e.size) || 0,
          mode: typeof e.mode === 'string' ? e.mode : null,
        })),
    };
  }

  /** Can this installation see `repo`? false on 404, true otherwise (other errors propagate). */
  async repoReachable(repo) {
    try {
      await this.api('GET', `/repos/${repo}`);
      return true;
    } catch (err) {
      if (err.status === 404) return false;
      throw err;
    }
  }

  /**
   * Post a PR review. event: APPROVE | COMMENT | REQUEST_CHANGES.
   * `commitId`, when set, is sent as `commit_id` so the review is pinned to
   * that sha. Without it GitHub attaches the review to the head at POST time.
   * Returns { id, state, url, commitId } (`commitId` from the answer, else null).
   */
  async createPullRequestReview(repo, number, { event, body, commitId = null } = {}) {
    if (!['APPROVE', 'COMMENT', 'REQUEST_CHANGES'].includes(event))
      throw new Error('invalid review event');
    const payload = { event, body };
    if (commitId) payload.commit_id = commitId;
    const j = await this.api('POST', `/repos/${repo}/pulls/${number}/reviews`, payload);
    return {
      id: j.id,
      state: j.state,
      url: j.html_url,
      commitId: j.commit_id || null,
      submittedAt: j.submitted_at || null,
    };
  }

  /**
   * Dismiss a submitted pull-request review (PUT .../reviews/{id}/dismissals).
   * GitHub requires a non-empty message. Returns { id, state, url }.
   */
  async dismissPullRequestReview(repo, number, reviewId, { message } = {}) {
    const text = String(message || '').trim();
    if (!text) throw new Error('dismissal message is required');
    const id = Number(reviewId);
    if (!Number.isInteger(id) || id <= 0) throw new Error('invalid review id');
    const j = await this.api('PUT', `/repos/${repo}/pulls/${number}/reviews/${id}/dismissals`, {
      message: text,
      event: 'DISMISS',
    });
    return { id: j.id ?? id, state: j.state || 'DISMISSED', url: j.html_url || null };
  }

  /** { state: open|closed, merged: bool, mergedAt, mergeCommit, author } (author = `user.login`, e.g. `<app-slug>[bot]`). */
  async pullRequestState(repo, number) {
    const pr = await this.api('GET', `/repos/${repo}/pulls/${number}`);
    return {
      state: pr.state,
      merged: Boolean(pr.merged_at),
      mergedAt: pr.merged_at || null,
      mergeCommit: pr.merge_commit_sha || null,
      author: pr.user?.login || null,
    };
  }

  /**
   * Directory listing at a ref: [{name, path, type: file|dir, size, sha}] (GitHub contents API,
   * capped at 1000 entries like GitHub itself). null when the path does not exist.
   */
  async listDirectory(repo, path, ref) {
    try {
      const j = await this.api(
        'GET',
        `/repos/${repo}/contents/${encodeURI(path)}?ref=${encodeURIComponent(ref)}`,
      );
      if (!Array.isArray(j))
        throw Object.assign(new Error('path is not a directory'), { status: 400 });
      return j.map((e) => ({
        name: e.name,
        path: e.path,
        type: e.type,
        size: Number(e.size) || 0,
        sha: e.sha,
      }));
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /** PR metadata for reviews, merges, and by-number lookup. Adds mergeable, labels, and timestamps. */
  async pullRequest(repo, number) {
    return mapPull(await this.api('GET', `/repos/${repo}/pulls/${number}`));
  }

  /**
   * Check runs and commit statuses on a commit, reduced to one verdict:
   * { pending, failed, total, superseded, names, outcomes }.
   * The aggregate is unchanged (Q11, read 2026-12-02): a completed check run
   * whose conclusion is success, neutral, or skipped does not increment
   * failed, so a caller that only reads failed and pending treats it as
   * passed. cancelled and any other completed conclusion increment failed.
   * A commit status increments failed unless its state is success; pending
   * stays pending. outcomes keeps each conclusion. An empty list is total 0,
   * which this method does not refuse.
   */
  async commitChecks(repo, sha) {
    const read = async (path) => {
      try {
        return { body: await this.api('GET', path) };
      } catch (err) {
        return { err };
      }
    };
    const checkRuns = [];
    let checks = { body: { check_runs: checkRuns } };
    for (let page = 1; page <= 10; page++) {
      const part = await read(`/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`);
      if (part.err) {
        checks = part;
        break;
      }
      const batch = Array.isArray(part.body.check_runs) ? part.body.check_runs : [];
      checkRuns.push(...batch);
      if (batch.length < 100) break;
    }
    const status = await read(`/repos/${repo}/commits/${sha}/status`);
    const workflowRuns = await read(
      `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`,
    );
    const parts = [
      ['checks', checks],
      ['statuses', status],
    ];
    const denied = parts.filter(
      ([, part]) => part.err && (part.err.status === 401 || part.err.status === 403),
    );
    const other = parts.filter(
      ([, part]) => part.err && part.err.status !== 401 && part.err.status !== 403,
    );
    if (other.length && !denied.length) throw other[0][1].err;
    if (denied.length) {
      const missing = denied.map(([name]) => name);
      const permLabels = {
        checks: 'Checks: Read-only',
        statuses: 'Commit statuses: Read-only',
      };
      const missingPermissions = missing.map((name) => permLabels[name] || name);
      const partial = {};
      if (!checks.err) {
        partial.checks = checkRuns.map((r) => ({
          name: r.name,
          kind: 'check',
          state:
            r.status !== 'completed'
              ? 'pending'
              : !['success', 'neutral', 'skipped'].includes(r.conclusion)
                ? r.conclusion || 'failure'
                : r.conclusion,
          ...(r.id != null ? { id: String(r.id) } : {}),
          ...(typeof r.html_url === 'string' && r.html_url ? { url: r.html_url } : {}),
        }));
      }
      if (!status.err) {
        const list = Array.isArray(status.body?.statuses) ? status.body.statuses : [];
        partial.statuses = list.map((st) => ({
          name: st.context,
          kind: 'status',
          state:
            st.state === 'pending'
              ? 'pending'
              : st.state !== 'success'
                ? st.state || 'failure'
                : 'success',
          ...(st.id != null ? { id: String(st.id) } : {}),
          ...(typeof st.target_url === 'string' && st.target_url ? { url: st.target_url } : {}),
        }));
      }
      const err = new Error(
        `github commit checks unavailable: ${missing.join(', ')} (missing GitHub App permissions: ${missingPermissions.join(', ')})`,
      );
      err.status = denied[0][1].err.status;
      err.permission = true;
      err.missing = missing;
      err.missingPermissions = missingPermissions;
      if (Object.keys(partial).length > 0) err.partial = partial;
      throw err;
    }

    const supersededSuites = new Set();
    const listedWorkflowRuns = Array.isArray(workflowRuns.body?.workflow_runs)
      ? workflowRuns.body.workflow_runs
      : [];
    if (!workflowRuns.err && listedWorkflowRuns.length) {
      const groups = new Map();
      for (const run of listedWorkflowRuns) {
        const key = JSON.stringify([run.workflow_id, run.event, run.head_branch]);
        const group = groups.get(key) || [];
        group.push(run);
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        const newest = group.reduce((current, run) => {
          const currentCreated = Date.parse(current.created_at);
          const runCreated = Date.parse(run.created_at);
          if (runCreated > currentCreated) return run;
          if (runCreated === currentCreated && Number(run.id) > Number(current.id)) return run;
          return current;
        });
        if (newest.status !== 'completed') continue;
        for (const run of group) {
          if (run !== newest && run.check_suite_id != null)
            supersededSuites.add(run.check_suite_id);
        }
      }
    }

    const statusBody = status.body;
    let pending = 0;
    let failed = 0;
    let total = 0;
    let superseded = 0;
    const names = [];
    const outcomes = [];
    for (const r of checkRuns) {
      if (r.check_suite?.id != null && supersededSuites.has(r.check_suite.id)) {
        superseded += 1;
        continue;
      }
      total += 1;
      names.push(r.name);
      let state;
      if (r.status !== 'completed') {
        pending += 1;
        state = 'pending';
      } else if (!['success', 'neutral', 'skipped'].includes(r.conclusion)) {
        failed += 1;
        state = r.conclusion || 'failure';
      } else {
        state = r.conclusion;
      }
      const checkTitle =
        typeof r.output?.title === 'string' && r.output.title.trim()
          ? r.output.title.trim().slice(0, 200)
          : '';
      const checkSummary =
        typeof r.output?.summary === 'string' && r.output.summary.trim()
          ? r.output.summary.trim().slice(0, 500)
          : '';
      const checkUrl = typeof r.html_url === 'string' && r.html_url ? r.html_url : '';
      outcomes.push({
        name: r.name,
        kind: 'check',
        state,
        ...(r.id != null ? { id: String(r.id) } : {}),
        ...(checkUrl ? { url: checkUrl } : {}),
        ...(checkTitle ? { title: checkTitle } : {}),
        ...(checkSummary ? { summary: checkSummary } : {}),
      });
    }
    for (const st of Array.isArray(statusBody.statuses) ? statusBody.statuses : []) {
      total += 1;
      names.push(st.context);
      let state;
      if (st.state === 'pending') {
        pending += 1;
        state = 'pending';
      } else if (st.state !== 'success') {
        failed += 1;
        state = st.state || 'failure';
      } else {
        state = 'success';
      }
      const statusUrl = typeof st.target_url === 'string' && st.target_url ? st.target_url : '';
      const statusDesc =
        typeof st.description === 'string' && st.description.trim()
          ? st.description.trim().slice(0, 300)
          : '';
      outcomes.push({
        name: st.context,
        kind: 'status',
        state,
        ...(st.id != null ? { id: String(st.id) } : {}),
        ...(statusUrl ? { url: statusUrl } : {}),
        ...(statusDesc ? { description: statusDesc } : {}),
      });
    }
    return { pending, failed, total, superseded, names, outcomes };
  }

  /**
   * First page of annotations for one check run. `checkRunId` must be a
   * positive integer string. Throws on any non-2xx so the caller can record
   * the status. Returns the raw annotation array.
   */
  async checkRunAnnotations(repo, checkRunId, { perPage = 50 } = {}) {
    const id = String(checkRunId ?? '');
    if (!/^[1-9]\d*$/.test(id)) {
      throw new Error('check run id must be a positive integer string');
    }
    const per = clampPerPage(perPage, 50, 100);
    const body = await this.api(
      'GET',
      `/repos/${repo}/check-runs/${id}/annotations?per_page=${per}`,
    );
    return Array.isArray(body) ? body : [];
  }

  /**
   * Commit status on one sha. `context` is the name branch protection can
   * require. Returns { state, context, sha }.
   */
  async createCommitStatus(repo, sha, { state, context, description } = {}) {
    const j = await this.api('POST', `/repos/${repo}/statuses/${sha}`, {
      state,
      context,
      ...(description ? { description: String(description).slice(0, 140) } : {}),
    });
    return { state: j.state || state, context: j.context || context, sha };
  }

  /** Merge a PR (squash by default) at exactly `sha`; GitHub answers 405/409 when it cannot. Returns { sha, merged, message }. */
  async mergePullRequest(repo, number, { method = 'squash', sha, title, message } = {}) {
    const j = await this.api('PUT', `/repos/${repo}/pulls/${number}/merge`, {
      merge_method: method,
      ...(sha ? { sha } : {}),
      ...(title ? { commit_title: title } : {}),
      ...(message ? { commit_message: message } : {}),
    });
    return { sha: j.sha || null, merged: Boolean(j.merged), message: j.message || '' };
  }

  /** GraphQL query or mutation. A 200 body with `errors` throws; the message is redacted. */
  async graphql(query, variables) {
    const j = await this.api('POST', '/graphql', { query, variables });
    if (Array.isArray(j.errors) && j.errors.length) {
      const err = new Error(`github graphql: ${redactBody(JSON.stringify(j.errors), 300)}`);
      err.status = 502;
      err.graphql = j.errors;
      throw err;
    }
    return j.data || {};
  }

  /**
   * Merge queue state of one pull request. `enabled` is false when the base
   * branch has no queue. `inQueue` and `state` describe the current entry.
   * The latest removal, if any, is informational: a later enqueue is still allowed.
   */
  async pullRequestQueue(repo, number) {
    const [owner, name] = String(repo).split('/');
    if (!owner || !name) throw new Error(`bad repo ${repo}`);
    const data = await this.graphql(
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            id
            baseRefName
            isMergeQueueEnabled
            isInMergeQueue
            mergeQueueEntry { position state }
            timelineItems(itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT], last: 1) {
              nodes { ... on RemovedFromMergeQueueEvent { reason } }
            }
          }
        }
      }`,
      { owner, name, number: Number(number) },
    );
    const pr = data.repository?.pullRequest;
    if (!pr?.id) throw new Error(`pull request ${repo}#${number} was not found`);
    const removal = Array.isArray(pr.timelineItems?.nodes) ? pr.timelineItems.nodes[0] : null;
    return {
      id: pr.id,
      base: pr.baseRefName || null,
      enabled: pr.isMergeQueueEnabled === true,
      inQueue: pr.isInMergeQueue === true,
      position: pr.mergeQueueEntry?.position ?? null,
      state: pr.mergeQueueEntry?.state || null,
      removalReason: removal?.reason || null,
    };
  }

  /** GraphQL enqueuePullRequest. `expectedHeadOid` pins the head the caller read. */
  async enqueuePullRequest(repo, number, { expectedHeadOid, pullRequestId } = {}) {
    let id = pullRequestId;
    if (!id) {
      const status = await this.pullRequestQueue(repo, number);
      id = status.id;
    }
    const data = await this.graphql(
      `mutation($id: ID!, $oid: GitObjectID) {
        enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $oid }) {
          mergeQueueEntry { position state estimatedTimeToMerge }
        }
      }`,
      { id, oid: expectedHeadOid || null },
    );
    const entry = data.enqueuePullRequest?.mergeQueueEntry;
    return {
      position: entry?.position ?? null,
      state: entry?.state || null,
      estimatedTimeToMerge: entry?.estimatedTimeToMerge ?? null,
      sha: expectedHeadOid || null,
    };
  }

  /**
   * Enqueue when the base branch has a merge queue. Otherwise merge with the
   * REST API and say that the queue is off. See merge-queue.js.
   */
  async mergeOrEnqueue(repo, number, opts = {}) {
    return enqueueOrMerge(this, repo, number, opts);
  }

  /** Raw contents entry at a ref: a file object ({type, size, encoding, content, sha, html_url}), an array for a directory, or null when absent. */
  async contentsEntry(repo, path, ref) {
    try {
      return await this.api(
        'GET',
        `/repos/${repo}/contents/${encodeURI(path)}?ref=${encodeURIComponent(ref)}`,
      );
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /** Repositories this installation can reach: [{fullName, name, description, defaultBranch, private, url, pushedAt}] (paginated, capped at 500). */
  async installationRepositories() {
    const out = [];
    for (let page = 1; page <= 5; page++) {
      const j = await this.api('GET', `/installation/repositories?per_page=100&page=${page}`);
      const batch = Array.isArray(j.repositories) ? j.repositories : [];
      for (const r of batch) {
        if (!r || typeof r.full_name !== 'string') continue;
        out.push({
          fullName: r.full_name,
          name: r.name,
          description: r.description || null,
          defaultBranch: r.default_branch || 'main',
          private: Boolean(r.private),
          url: r.html_url,
          pushedAt: r.pushed_at || null,
        });
      }
      if (batch.length < 100) break;
    }
    return out;
  }

  /**
   * Code search inside one repository (GitHub `GET /search/code`, text-match media type so each hit
   * carries its matching fragments). { total, incomplete, items: [{path, name, sha, url, score, textMatches: [{fragment}]}] }.
   */
  async searchCode(repo, q, { perPage = 20, page = 1 } = {}) {
    const per = clampPerPage(perPage, 20, 100);
    const pg = clampPage(page, 10);
    const query = encodeURIComponent(`${q} repo:${repo}`);
    const j = await this.api(
      'GET',
      `/search/code?q=${query}&per_page=${per}&page=${pg}`,
      undefined,
      { accept: 'application/vnd.github.text-match+json' },
    );
    const items = (Array.isArray(j.items) ? j.items : []).map((it) => ({
      path: it.path,
      name: it.name,
      sha: it.sha,
      url: it.html_url,
      score: it.score,
      textMatches: (Array.isArray(it.text_matches) ? it.text_matches : []).map((m) => ({
        fragment: String(m.fragment || ''),
      })),
    }));
    return {
      total: Number(j.total_count) || items.length,
      incomplete: Boolean(j.incomplete_results),
      page: pg,
      perPage: per,
      items,
    };
  }

  /**
   * Issue and pull-request search inside one repository (GitHub `GET /search/issues`).
   * `q` is scoped with `repo:` here; callers must not pass their own repo qualifier.
   */
  async searchIssues(repo, q, { perPage = 30, page = 1 } = {}) {
    const per = clampPerPage(perPage, 30, 100);
    const pg = clampPage(page, 10);
    const query = encodeURIComponent(`${q} repo:${repo}`);
    const j = await this.api('GET', `/search/issues?q=${query}&per_page=${per}&page=${pg}`);
    const items = (Array.isArray(j.items) ? j.items : []).map((it) => ({
      number: it.number,
      title: String(it.title || ''),
      body: String(it.body || ''),
      state: it.state,
      author: it.user?.login || null,
      updatedAt: it.updated_at || null,
      createdAt: it.created_at || null,
      mergedAt:
        it.pull_request && typeof it.pull_request === 'object'
          ? it.pull_request.merged_at || null
          : null,
      url: it.html_url,
      pullRequest: Boolean(it.pull_request),
    }));
    return {
      total: Number(j.total_count) || items.length,
      incomplete: Boolean(j.incomplete_results),
      page: pg,
      perPage: per,
      items,
    };
  }

  /**
   * Pull requests of a repository. `page` and `perPage` are sent to GitHub; omitting them used to
   * leave GitHub's default of 30 rows on page 1, and a second page repeated that same page.
   * `head` is `owner:branch` (GitHub's filter). sort: created | updated | popularity | long-running.
   */
  async listPullRequests(
    repo,
    {
      state = 'open',
      perPage = 30,
      page = 1,
      head,
      base,
      sort = 'updated',
      direction = 'desc',
    } = {},
  ) {
    const per = clampPerPage(perPage, 30, 100);
    const pg = clampPage(page, 100);
    const params = new URLSearchParams({
      state,
      sort,
      direction,
      per_page: String(per),
      page: String(pg),
    });
    if (head) params.set('head', head);
    if (base) params.set('base', base);
    const j = await this.api('GET', `/repos/${repo}/pulls?${params}`);
    const pulls = (Array.isArray(j) ? j : []).map(mapPull);
    return pulls;
  }

  /** All pages of pull requests for `repo`, fail-closed on truncation or malformed pages. */
  async listPullRequestsAll(
    repo,
    {
      state = 'open',
      perPage = 100,
      maxPages = 50,
      head,
      base,
      sort = 'created',
      direction = 'asc',
    } = {},
  ) {
    return this.paginateStrict(
      (per, pg) => {
        const params = new URLSearchParams({
          state,
          sort,
          direction,
          per_page: String(per),
          page: String(pg),
        });
        if (head) params.set('head', head);
        if (base) params.set('base', base);
        return `/repos/${repo}/pulls?${params}`;
      },
      mapPull,
      { perPage, maxPages },
    );
  }

  /** One page of files changed by a PR (filename, status, previousFilename, counts, patch). */
  async pullRequestFilesPage(repo, number, { perPage = 30, page = 1 } = {}) {
    const per = clampPerPage(perPage, 30, 100);
    const pg = clampPage(page, 30);
    const batch = await this.api(
      'GET',
      `/repos/${repo}/pulls/${number}/files?per_page=${per}&page=${pg}`,
    );
    const files = (Array.isArray(batch) ? batch : []).map((f) => ({
      filename: f.filename,
      status: String(f.status || 'modified'),
      previousFilename: f.previous_filename ?? null,
      additions: Number(f.additions) || 0,
      deletions: Number(f.deletions) || 0,
      sha: f.sha || null,
      patch: f.patch == null ? null : String(f.patch),
    }));
    return { page: pg, perPage: per, files };
  }

  /** One page of a PR's reviews: [{id, author, state, body, submittedAt, commitId, url}] (state: APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED | PENDING). */
  async listPullRequestReviews(repo, number, { perPage = 100, page = 1 } = {}) {
    const per = clampPerPage(perPage, 100, 100);
    const pg = clampPage(page, 100);
    const j = await this.api(
      'GET',
      `/repos/${repo}/pulls/${number}/reviews?per_page=${per}&page=${pg}`,
    );
    return (Array.isArray(j) ? j : []).map(mapPullReview);
  }

  /** All pages of a PR's reviews, fail-closed on truncation or malformed pages. */
  async listPullRequestReviewsAll(repo, number, { perPage = 100, maxPages = 50 } = {}) {
    return this.paginateStrict(
      (per, pg) => `/repos/${repo}/pulls/${number}/reviews?per_page=${per}&page=${pg}`,
      mapPullReview,
      { perPage, maxPages },
    );
  }

  /** One issue-conversation comment. 404 when the id is a review comment or another repo. */
  async getIssueComment(repo, id) {
    return mapComment(await this.api('GET', `/repos/${repo}/issues/comments/${id}`));
  }

  /** One pull-request review comment. 404 when the id is an issue comment or another repo. */
  async getReviewComment(repo, id) {
    return mapComment(await this.api('GET', `/repos/${repo}/pulls/comments/${id}`));
  }

  async listIssueComments(repo, number, { perPage = 100, page = 1 } = {}) {
    const per = clampPerPage(perPage, 100, 100);
    const pg = clampPage(page, 100);
    const j = await this.api(
      'GET',
      `/repos/${repo}/issues/${number}/comments?per_page=${per}&page=${pg}`,
    );
    return (Array.isArray(j) ? j : []).map(mapComment);
  }

  /** All pages of issue/PR conversation comments, fail-closed on truncation or malformed pages. */
  async listIssueCommentsAll(repo, number, { perPage = 100, maxPages = 50 } = {}) {
    return this.paginateStrict(
      (per, pg) => `/repos/${repo}/issues/${number}/comments?per_page=${per}&page=${pg}`,
      mapComment,
      { perPage, maxPages },
    );
  }

  /** Issue timeline events. Label-only events are noise to the issue-follow sweep. */
  async listIssueEvents(repo, number, { perPage = 100, page = 1 } = {}) {
    const per = clampPerPage(perPage, 100, 100);
    const pg = clampPage(page, 10);
    const j = await this.api(
      'GET',
      `/repos/${repo}/issues/${number}/events?per_page=${per}&page=${pg}`,
    );
    return (Array.isArray(j) ? j : []).map((event) => ({
      id: event.id,
      event: event.event,
      createdAt: event.created_at || null,
      label: event.label?.name || null,
    }));
  }

  async listReviewComments(repo, number, { perPage = 100, page = 1 } = {}) {
    const per = clampPerPage(perPage, 100, 100);
    const pg = clampPage(page, 100);
    const j = await this.api(
      'GET',
      `/repos/${repo}/pulls/${number}/comments?per_page=${per}&page=${pg}`,
    );
    return (Array.isArray(j) ? j : []).map(mapComment);
  }

  /** All pages of inline PR review comments, fail-closed on truncation or malformed pages. */
  async listReviewCommentsAll(repo, number, { perPage = 100, maxPages = 50 } = {}) {
    return this.paginateStrict(
      (per, pg) => `/repos/${repo}/pulls/${number}/comments?per_page=${per}&page=${pg}`,
      mapComment,
      { perPage, maxPages },
    );
  }

  /** One page of a PR's commits with author/committer timestamps (works for fork PRs). */
  async listPullRequestCommits(repo, number, { perPage = 100, page = 1 } = {}) {
    const per = clampPerPage(perPage, 100, 100);
    const pg = clampPage(page, 10);
    const j = await this.api(
      'GET',
      `/repos/${repo}/pulls/${number}/commits?per_page=${per}&page=${pg}`,
    );
    return (Array.isArray(j) ? j : []).map(mapCommitActivity);
  }

  /**
   * All pages of a PR's commits with timestamps (fork-safe). Fails closed if pagination hits
   * GitHub's 250-commit endpoint cap or any malformed page.
   */
  async listPullRequestCommitsAll(
    repo,
    number,
    { perPage = 100, maxPages = 3, maxItems = 250 } = {},
  ) {
    return this.paginateStrict(
      (per, pg) => `/repos/${repo}/pulls/${number}/commits?per_page=${per}&page=${pg}`,
      mapCommitActivity,
      { perPage, maxPages, maxItems },
    );
  }

  /** Single commit by immutable SHA on `repo` (works for PR head SHAs including fork PRs). */
  async getCommit(repo, sha) {
    const j = await this.api('GET', `/repos/${repo}/commits/${encodeURIComponent(sha)}`);
    if (!j || typeof j !== 'object' || typeof j.sha !== 'string') return null;
    return mapCommitActivity(j);
  }

  async listIssues(repo, { state = 'open', perPage = 30, page = 1, labels = [] } = {}) {
    const per = clampPerPage(perPage, 30, 100);
    const pg = clampPage(page, 100);
    const params = new URLSearchParams({
      state: String(state),
      sort: 'updated',
      direction: 'desc',
      per_page: String(per),
      page: String(pg),
    });
    const wanted = Array.isArray(labels) ? labels.filter(Boolean) : [];
    if (wanted.length) params.set('labels', wanted.join(','));
    const j = await this.api('GET', `/repos/${repo}/issues?${params}`);
    return (Array.isArray(j) ? j : []).map(mapIssue);
  }

  async getIssue(repo, number) {
    return mapIssue(await this.api('GET', `/repos/${repo}/issues/${number}`));
  }

  /**
   * Minimal state-only read of one Dependabot alert (`GET /repos/:repo/dependabot/alerts/:number`).
   * Intentionally returns ONLY numeric id, state, and timestamps — never advisory descriptions,
   * CVE/GHSA details, package snippets, or secrets (#2580).
   */
  async getDependabotAlert(repo, alertNumber) {
    const n = Number(alertNumber);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error('dependabot alert number must be a positive integer');
    }
    const j = await this.api('GET', `/repos/${repo}/dependabot/alerts/${n}`);
    return {
      number: Number(j.number) || n,
      state: typeof j.state === 'string' ? j.state.toLowerCase() : 'unknown',
      createdAt: j.created_at || null,
      updatedAt: j.updated_at || null,
      dismissedAt: j.dismissed_at || null,
      fixedAt: j.fixed_at || null,
    };
  }

  async listCommits(repo, { sha, path, perPage = 30, page = 1 } = {}) {
    const per = clampPerPage(perPage, 30, 100);
    const pg = clampPage(page, 100);
    const params = new URLSearchParams({ per_page: String(per), page: String(pg) });
    if (sha) params.set('sha', sha);
    if (path) params.set('path', path);
    const j = await this.api('GET', `/repos/${repo}/commits?${params}`);
    return (Array.isArray(j) ? j : []).map((c) => ({
      sha: c.sha,
      message: String(c.commit?.message || ''),
      author: c.author?.login || c.commit?.author?.name || null,
      date: c.commit?.author?.date || null,
      url: c.html_url || null,
    }));
  }

  async listBranches(repo, { perPage = 30, page = 1 } = {}) {
    const per = clampPerPage(perPage, 30, 100);
    const pg = clampPage(page, 100);
    const j = await this.api('GET', `/repos/${repo}/branches?per_page=${per}&page=${pg}`);
    return (Array.isArray(j) ? j : []).map((b) => ({
      name: b.name,
      sha: b.commit?.sha || null,
      protected: Boolean(b.protected),
    }));
  }

  /** Open a pull request from an existing head branch. Does not push commits. */
  async createPullRequest(repo, { title, head, base, body, draft = true }) {
    return mapPull(
      await this.api('POST', `/repos/${repo}/pulls`, {
        title,
        head,
        base,
        body: body || '',
        draft: Boolean(draft),
      }),
    );
  }

  async updatePullRequest(repo, number, patch) {
    return mapPull(await this.api('PATCH', `/repos/${repo}/pulls/${number}`, patch));
  }

  async updateIssue(repo, number, patch) {
    return mapIssue(await this.api('PATCH', `/repos/${repo}/issues/${number}`, patch));
  }

  async createIssueComment(repo, number, body) {
    const j = await this.api('POST', `/repos/${repo}/issues/${number}/comments`, { body });
    return { id: j.id, url: j.html_url || null };
  }

  /** Replace an issue-conversation comment. Review comments are a different route and are not updated here. */
  async updateIssueComment(repo, id, body) {
    const j = await this.api('PATCH', `/repos/${repo}/issues/comments/${id}`, { body });
    return { id: j.id, url: j.html_url || null };
  }

  /** Delete an issue-conversation comment. Review comments are not deleted here. */
  async deleteIssueComment(repo, id) {
    await this.api('DELETE', `/repos/${repo}/issues/comments/${id}`);
  }

  /**
   * One repository label by name. Metadata read. Null when the repository does not have it.
   * Does not create a label.
   */
  async getRepoLabel(repo, name) {
    try {
      const j = await this.api('GET', `/repos/${repo}/labels/${encodeURIComponent(name)}`);
      return j?.name ? { name: j.name } : null;
    } catch (err) {
      if (Number(err?.status) === 404) return null;
      throw err;
    }
  }

  /** Repository label names. Metadata read. Does not create a label. */
  async listRepoLabels(repo, { perPage = 100, page = 1 } = {}) {
    const per = clampPerPage(perPage, 100, 100);
    const pg = clampPage(page, 10);
    const j = await this.api('GET', `/repos/${repo}/labels?per_page=${per}&page=${pg}`);
    return (Array.isArray(j) ? j : []).map((label) => label?.name).filter(Boolean);
  }

  /** Open an issue. Callers ensure labels first: a missing label is a GitHub 422, not a silent drop. */
  async createIssue(repo, { title, body, labels = [] }) {
    const j = await this.api('POST', `/repos/${repo}/issues`, {
      title,
      body,
      ...(labels.length ? { labels } : {}),
    });
    return {
      number: j.number,
      url: j.html_url || null,
      state: j.state || 'open',
      labels: (Array.isArray(j.labels) ? j.labels : []).map((l) => l?.name).filter(Boolean),
    };
  }

  async requestReviewers(repo, number, reviewers) {
    const j = await this.api('POST', `/repos/${repo}/pulls/${number}/requested_reviewers`, {
      reviewers,
    });
    const requested = Array.isArray(j.requested_reviewers)
      ? j.requested_reviewers.map((u) => u.login).filter(Boolean)
      : [...reviewers];
    return { requested };
  }

  async addIssueLabels(repo, number, labels) {
    const j = await this.api('POST', `/repos/${repo}/issues/${number}/labels`, { labels });
    return (Array.isArray(j) ? j : []).map((l) => l.name).filter(Boolean);
  }

  async removeIssueLabel(repo, number, name) {
    await this.api('DELETE', `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`);
  }

  /**
   * Merge the base branch into a pull request's head (PUT /pulls/{n}/update-branch). This does not merge
   * the pull request. `expectedHeadSha` is `expected_head_sha`: GitHub answers 422 when the head moved
   * since it was read. Returns { message, url }.
   */
  async updatePullRequestBranch(repo, number, { expectedHeadSha } = {}) {
    const j = await this.api(
      'PUT',
      `/repos/${repo}/pulls/${number}/update-branch`,
      expectedHeadSha ? { expected_head_sha: expectedHeadSha } : {},
    );
    return { message: j.message || 'updating', url: j.url || null };
  }

  /** Create `refs/heads/<name>` at `sha`. An existing ref is a 422 from GitHub. */
  async createBranch(repo, { name, sha }) {
    const j = await this.api('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${name}`, sha });
    return { ref: j.ref, sha: j.object?.sha || sha };
  }

  /**
   * Mark a draft pull request ready for review (GraphQL `markPullRequestReadyForReview`; REST cannot). Used by
   * POST /api/runners/:id/ready under a policy's readyPaths. Returns { ready: true, already } or throws.
   */
  async markPullRequestReady(repo, number) {
    const pr = await this.api('GET', `/repos/${repo}/pulls/${number}`);
    if (pr.state && pr.state !== 'open')
      throw Object.assign(new Error(`pull request ${repo}#${number} is ${pr.state}`), {
        status: 409,
      });
    if (!pr.draft) return { ready: true, already: true };
    if (!pr.node_id) throw new Error('pull request has no node id');
    const j = await this.api('POST', '/graphql', {
      query:
        'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }',
      variables: { id: pr.node_id },
    });
    if (Array.isArray(j.errors) && j.errors.length)
      throw new Error(`github graphql: ${redactBody(JSON.stringify(j.errors), 200)}`);
    return {
      ready: j.data?.markPullRequestReadyForReview?.pullRequest?.isDraft === false,
      already: false,
    };
  }

  /**
   * Mark a pull request as a draft (GraphQL `convertPullRequestToDraft`; REST cannot). Used when a runner
   * policy demands draft PRs and the runner opened a ready one. Returns { draft: true } or throws.
   */
  async convertPullRequestToDraft(repo, number) {
    const pr = await this.api('GET', `/repos/${repo}/pulls/${number}`);
    if (pr.draft) return { draft: true, already: true };
    if (!pr.node_id) throw new Error('pull request has no node id');
    const j = await this.api('POST', '/graphql', {
      query:
        'mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { pullRequest { isDraft } } }',
      variables: { id: pr.node_id },
    });
    if (Array.isArray(j.errors) && j.errors.length)
      throw new Error(`github graphql: ${redactBody(JSON.stringify(j.errors), 200)}`);
    return {
      draft: Boolean(j.data?.convertPullRequestToDraft?.pullRequest?.isDraft),
      already: false,
    };
  }
}
