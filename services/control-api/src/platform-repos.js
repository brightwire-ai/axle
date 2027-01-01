// Customer-edge platform repo access. A customer fleet GitHub App is installed in the
// customer's org and cannot see the platform repository (default brightwire-ai/axle).
// On a customer edge (REPOS_ISSUE_FROM other than hub) tree, file, code search, issue
// reads, and issue creation for a repository outside REPOS_ORG are not sent to that
// App. The edge signs a short-lived GitHub App JWT with the key it already holds
// (GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY, the same fleet App it uses for its own
// repositories) and calls the platform hub. The hub checks the App id against
// PLATFORM_REPOS_CALLERS, then uses its own fleet App. No PAT and no new secret.
// The platform hub (issueFrom hub) never takes this path.

import { appJwt } from './github.js';
import { HttpError } from './http.js';

export const CALLER_RE = /^[a-z][a-z0-9-]{1,30}$/;

/**
 * Parse a comma-separated list of caller ids (`REPOS_ISSUE_COMMENT_CALLERS` or
 * `REPOS_ISSUE_COMMENT_OPT_OUT`). `hub` is allowed here; the platform hub
 * comments directly and is not a delegated platform caller.
 * @returns {string[]}
 */
export function parseIssueCommentCallers(raw, envName = 'REPOS_ISSUE_COMMENT_CALLERS') {
  const out = [];
  const seen = new Set();
  for (const part of String(raw || '').split(',')) {
    const caller = part.trim().toLowerCase();
    if (!caller) continue;
    if (!CALLER_RE.test(caller))
      throw new Error(`${envName} entry ${caller} must be a caller id such as hub or acme`);
    if (seen.has(caller)) continue;
    seen.add(caller);
    out.push(caller);
  }
  return out;
}

/**
 * `appId:caller` pairs (comma-separated). The App id is the customer's existing
 * fleet App id, not a secret. `caller` is that edge's REPOS_ISSUE_FROM. `hub` is
 * refused: the platform hub files directly and is not a delegated caller.
 * @returns {Record<string, string>}
 */
export function parsePlatformCallers(raw) {
  const out = {};
  for (const part of String(raw || '').split(',')) {
    const e = part.trim();
    if (!e) continue;
    const colon = e.indexOf(':');
    if (colon < 1) throw new Error(`PLATFORM_REPOS_CALLERS entry ${e} must be <app id>:<caller>`);
    const appId = e.slice(0, colon).trim();
    const caller = e
      .slice(colon + 1)
      .trim()
      .toLowerCase();
    if (!/^[0-9]{1,20}$/.test(appId))
      throw new Error(`PLATFORM_REPOS_CALLERS app id ${appId} must be digits`);
    if (!CALLER_RE.test(caller) || caller === 'hub')
      throw new Error(`PLATFORM_REPOS_CALLERS caller ${caller} must be an edge id such as acme`);
    out[appId] = caller;
  }
  return out;
}

/** Origin only. Credentials, a path, a query, and a non-https scheme are refused. */
export function validatePlatformHubUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('PLATFORM_REPOS_URL is not a URL');
  }
  if (u.protocol !== 'https:') throw new Error('PLATFORM_REPOS_URL must be https');
  if (u.username || u.password) throw new Error('PLATFORM_REPOS_URL must not carry credentials');
  if (u.pathname !== '/' && u.pathname !== '')
    throw new Error('PLATFORM_REPOS_URL is an origin, not a path');
  if (u.search || u.hash) throw new Error('PLATFORM_REPOS_URL must not carry a query or fragment');
  return u.origin;
}

function jwtPayload(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const pad = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(pad + '='.repeat((4 - (pad.length % 4)) % 4), 'base64').toString(
      'utf8',
    );
    const body = JSON.parse(json);
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

/**
 * Authenticate a customer edge. Returns null when the bearer is not a GitHub App
 * JWT (a numeric `iss`), so human OIDC tokens fall through. A numeric `iss` that
 * is not in `callers` is refused before GitHub is asked. A listed App id is
 * checked with `GET /app`, which verifies the signature. The verified id, not the
 * unverified claim, selects the caller.
 */
export function createPlatformEdgeVerifier({
  callers = {},
  fetchImpl = fetch,
  now = Date.now,
  api = 'https://api.github.com',
} = {}) {
  const cache = new Map();
  return async function verifyPlatformEdge(token) {
    const claim = jwtPayload(token);
    const iss =
      claim && (typeof claim.iss === 'number' || typeof claim.iss === 'string')
        ? String(claim.iss)
        : '';
    if (!/^[0-9]{1,20}$/.test(iss)) return null;
    const caller = callers[iss];
    if (!caller) {
      return {
        refused: true,
        status: 403,
        message: 'this GitHub App is not a platform-repo caller',
      };
    }
    const hit = cache.get(token);
    if (hit && hit.exp > now()) return hit.principal;
    let res;
    try {
      res = await fetchImpl(`${api}/app`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'axle-control-api',
        },
      });
    } catch (err) {
      throw new HttpError(
        502,
        `platform credential check failed (${String(err?.message || 'unreachable').slice(0, 120)})`,
      );
    }
    if (!res.ok) throw new HttpError(401, 'platform credential was refused');
    let body;
    try {
      body = await res.json();
    } catch {
      throw new HttpError(401, 'platform credential was refused');
    }
    if (String(body?.id) !== iss || callers[String(body.id)] !== caller)
      throw new HttpError(401, 'platform credential was refused');
    const expMs = Number(claim.exp) > 0 ? Number(claim.exp) * 1000 : now() + 60_000;
    const principal = {
      kind: 'platform-edge',
      appId: iss,
      caller,
      slug: null,
      role: '',
      persona: '',
      scopes: [],
    };
    cache.set(token, { exp: Math.min(expMs, now() + 9 * 60_000), principal });
    if (cache.size > 50) cache.delete(cache.keys().next().value);
    return principal;
  };
}

/** Customer edge → platform hub. Signs with the edge's existing fleet App key. */
export class PlatformHubClient {
  /**
   * @param {object} o
   * @param {string} o.baseUrl platform hub MCP origin
   * @param {string} o.appId this edge's fleet App id
   * @param {string} o.privateKeyPem this edge's fleet App key
   */
  constructor({
    baseUrl,
    appId,
    privateKeyPem,
    fetchImpl = fetch,
    now = Date.now,
    timeoutMs = 30_000,
  }) {
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.appId = appId || '';
    this.privateKeyPem = privateKeyPem || '';
    this.fetch = fetchImpl;
    this.now = now;
    this.timeoutMs = timeoutMs;
  }

  get enabled() {
    return Boolean(this.baseUrl && this.appId && this.privateKeyPem);
  }

  authorization() {
    const jwt = appJwt({ appId: this.appId, privateKeyPem: this.privateKeyPem, now: this.now });
    return `Bearer ${jwt}`;
  }

  async call(method, path, { query, body } = {}) {
    if (!this.enabled)
      throw new HttpError(
        503,
        'platform repository calls go through the platform hub, and this edge cannot sign them (fleet GitHub App key is not configured)',
      );
    const qs = query
      ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '')).toString()}`
      : '';
    let res;
    try {
      res = await this.fetch(`${this.baseUrl}/platform-repos${path}${qs}`, {
        method,
        headers: {
          authorization: this.authorization(),
          accept: 'application/json',
          'user-agent': 'axle-control-api-platform-repos',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const message = String(err?.message || 'unreachable')
        .replace(/Bearer\s+\S+/g, 'Bearer [redacted]')
        .slice(0, 200);
      throw new HttpError(502, `platform hub unreachable: ${message}`);
    }
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) {
      const detail =
        typeof json.error === 'string' ? json.error.slice(0, 300) : `platform hub ${res.status}`;
      throw new HttpError(
        res.status === 400 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 404 ||
          res.status === 413 ||
          res.status === 415 ||
          res.status === 429 ||
          res.status === 503
          ? res.status
          : 502,
        detail,
      );
    }
    return json;
  }

  createIssue(body) {
    return this.call('POST', '/issues', { body });
  }

  /** Status comment on an issue this edge filed. The platform hub posts it. */
  comment(number, body) {
    return this.call('POST', `/issues/${encodeURIComponent(String(number))}/comments`, { body });
  }

  tree(query) {
    return this.call('GET', '/tree', { query });
  }

  file(query) {
    return this.call('GET', '/file', { query });
  }

  /** One documentation file. Same body as GET /api/docs. */
  doc(query) {
    return this.call('GET', '/doc', { query });
  }

  /** Documentation directory listing. Same body as GET /api/docs/list. */
  docList(query) {
    return this.call('GET', '/doc-list', { query });
  }

  search(query) {
    return this.call('GET', '/search', { query });
  }

  issues(query) {
    return this.call('GET', '/issues', { query });
  }

  issue(number, query) {
    return this.call('GET', `/issues/${encodeURIComponent(String(number))}`, { query });
  }

  issueComments(number, query) {
    return this.call('GET', `/issues/${encodeURIComponent(String(number))}/comments`, { query });
  }

  /** Spoke read-only issue, comment, and pull metadata. The platform hub uses its fleet App. */
  spokeIssues(query) {
    return this.call('GET', '/spoke-reads/issues', { query });
  }

  spokeIssue(number, query) {
    return this.call('GET', `/spoke-reads/issues/${encodeURIComponent(String(number))}`, { query });
  }

  spokeComments(number, query) {
    return this.call('GET', `/spoke-reads/issues/${encodeURIComponent(String(number))}/comments`, {
      query,
    });
  }

  spokeComment(id, query) {
    return this.call('GET', `/spoke-reads/comments/${encodeURIComponent(String(id))}`, { query });
  }

  spokePull(number, query) {
    return this.call('GET', `/spoke-reads/pulls/${encodeURIComponent(String(number))}`, { query });
  }

  spokePullDiff(number, query) {
    return this.call('GET', `/spoke-reads/pulls/${encodeURIComponent(String(number))}/diff`, {
      query,
    });
  }

  issueEvents(number, query) {
    return this.call('GET', `/issues/${encodeURIComponent(String(number))}/events`, { query });
  }

  /** Spoke coordination writes. The platform hub posts them with its fleet App. */
  spokeCreateComment(number, body) {
    return this.call(
      'POST',
      `/spoke-writes/issues/${encodeURIComponent(String(number))}/comments`,
      { body },
    );
  }

  spokeUpdateComment(id, body) {
    return this.call('PATCH', `/spoke-writes/comments/${encodeURIComponent(String(id))}`, {
      body,
    });
  }

  spokeDeleteComment(id, query) {
    return this.call('DELETE', `/spoke-writes/comments/${encodeURIComponent(String(id))}`, {
      query,
    });
  }

  spokeSetLabels(number, body) {
    return this.call('POST', `/spoke-writes/issues/${encodeURIComponent(String(number))}/labels`, {
      body,
    });
  }

  /** Report a testbed verification outcome on a platform-repo issue via the platform hub. */
  reportTestbedVerify(number, body) {
    return this.call(
      'POST',
      `/testbed-verify/issues/${encodeURIComponent(String(number))}/report`,
      { body },
    );
  }
}
