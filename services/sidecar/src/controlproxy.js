// Loopback Control API proxy for the gateway (spoke wiki upkeep, docs/runbooks/spoke-wiki.md).
//
// The gateway container never holds the tenant Control API token (chart invariant: the token
// is mounted into the sidecar only). Spoke personas still need a narrow path to the tenant's
// own Control API resources: a wiki runner brief, the runner/review records, the review diff,
// a review decision, a support request. The sidecar therefore answers on its status port
// (AXLE_LISTEN_PORT, same pod) under `/control-api/<Control API path>` and forwards to
// AXLE_CONTROL_API_URL with the tenant token, under these constraints:
//
//   - loopback callers only (the gateway container in this pod; 127.0.0.0/8 and ::1);
//   - GET and POST, plus PATCH and DELETE only on the hub-repo coordination writes;
//   - the path must be this tenant's own tree, `/api/tenants/<slug>/<resource>...`, with the
//     resource in the allowlist (default runners, reviews, requests, spend, site-review, source,
//     site-render, specialists, render, site-promote, dashboards, datasets);
//   - site-review, source, site-render, and dashboards are GET only. POST is refused here even
//     when the resource is allowlisted, so a spoke cannot file a publish or a write through them.
//     dashboards forwards only GET /dashboards/render and GET /dashboards/preview; every other
//     dashboards path or method is refused here. datasets forwards only GET /datasets,
//     GET /datasets/<slug>, and GET|POST /datasets/preview (strictly read-only / dry-run preview;
//     every write, publish, merge, promote, query, or nested subpath is refused here). site-render's
//     handler calls this sidecar's GET /render; that is a different route, so the proxy request is
//     not re-entered;
//   - site-promote is POST only, and only with the body `{"sha": "<40 hex>"}`: a pull request from exactly that
//     preview commit into main, which the Control API opens and does not merge, and no site-publish is filed.
//     The spoke cannot reach the merge-and-file promote-current-dev form (no body) through this proxy;
//   - `hub-repo` reads are GET. POST, PATCH, and DELETE are forwarded only for the
//     coordination writes: post a comment, edit or delete a comment, and add or remove
//     labels. Issue close and reopen are not forwarded.
//     Pushes, branch and ref writes, pull-request
//     create, update, and merge, reviews, and repository settings are refused here.
//     The spoke holds no GitHub credential;
//   - `render` is the diagram raster (plan P2-2, decision D-B: spoke agents get diagrams only,
//     not HTML). It is POST only (GET answers 405) and only the path `render/diagram` is
//     forwarded; any other render path answers 403 here. The body cap is unchanged;
//   - the body is capped (128 KiB, enough for a wiki brief of whole pages), passed verbatim;
//   - two request headers travel, both sanitised: `x-axle-persona` (the calling persona id, so the
//     Control API can name the persona in the audit trail; it does not authorize a card read) and
//     `x-axle-actor` (a Teams Entra object id, or the exact hub-agent actor). A lookalike actor is
//     dropped. When the actor is hub-agent, `x-axle-hub-agent-audit` travels only if it is the audit
//     line. A caller signature is never forwarded. `x-axle-agent` is the gateway plugin's
//     session persona (it deletes a caller-supplied value and sets the session one). On a
//     card-only runner post this process asks the Control API to store a dispatch grant for
//     that persona and card, then forwards the post. `x-axle-persona` is still forwarded
//     for the audit trail and is not the persona the grant is minted for. That stamp is the
//     trust anchor: it holds only while nothing else in the gateway container can call this
//     port. A profile with exec on breaks that, so the chart turns grants off there
//     (AXLE_CONTROL_PROXY_DISPATCH_GRANTS=false) and a persona-only card dispatch fails closed.
//     `dispatch-grants` itself is never a forwarded resource;
//     Nothing else from the caller travels;
//   - the token never appears in a response, a log line or an error.
//
// Anything else answers 403/404 here without touching the Control API.

import { cardDispatchId } from './dispatch-grants.js';
import { log } from './log.js';

const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/i;
const AGENT_RE = /^[a-z][a-z0-9-]{0,40}$/;
const ACTOR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUB_AGENT_ACTOR = 'hub-agent';
const HUB_AGENT_AUDIT_RE = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/;
const MAX_BODY = 128 * 1024;
const MAX_PAGEFORGE_BODY = 2 * 1024 * 1024 + 64 * 1024;

export function isLoopback(addr) {
  const a = String(addr || '');
  return a === '::1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}

/** Path check: `/api/tenants/<slug>/<resource>[/...][?...]` with an allowlisted resource. */
export function allowedPath(pathname, slug, resources) {
  if (typeof pathname !== 'string' || pathname.length > 400) return false;
  if (/\s|\/\/|\.\.|[#\\]/.test(pathname.slice(1))) return false;
  const m = /^\/api\/tenants\/([a-z0-9-]+)\/([a-z-]+)(\/[A-Za-z0-9._~%/-]*)?$/.exec(pathname);
  if (!m) return false;
  if (m[1] !== slug) return false;
  return resources.includes(m[2]);
}

const READ_ONLY_RESOURCES = new Set([
  'site-review',
  'source',
  'site-render',
  'dashboards',
  'pulls',
]);
const HUB_REPO_COMMENT_CREATE = /^\/api\/tenants\/[a-z0-9-]+\/hub-repo\/issues\/[0-9]+\/comments$/;
const HUB_REPO_LABELS = /^\/api\/tenants\/[a-z0-9-]+\/hub-repo\/issues\/[0-9]+\/labels$/;
const HUB_REPO_COMMENT = /^\/api\/tenants\/[a-z0-9-]+\/hub-repo\/comments\/[0-9]+$/;

/**
 * The only hub-repo writes the proxy forwards. Anything else on hub-repo, including a push,
 * a branch or ref write, a pull-request create, update, or merge, a review, or repository
 * settings, is refused.
 */
export function hubRepoWriteAllowed(path, method) {
  if (method === 'POST' && (HUB_REPO_COMMENT_CREATE.test(path) || HUB_REPO_LABELS.test(path)))
    return true;
  if (method === 'PATCH' && HUB_REPO_COMMENT.test(path)) return true;
  if (method === 'DELETE' && HUB_REPO_COMMENT.test(path)) return true;
  return false;
}

const HUB_REPO_WRITE_REFUSAL =
  'hub-repo writes are limited to comments and labels; pushes, branch and ref writes, pull-request create, update, and merge, reviews and approvals, and repository settings stay refused';
const POST_ONLY_RESOURCES = new Set(['render']);
const RENDER_DIAGRAM_RE = /^\/api\/tenants\/[a-z0-9-]+\/render\/(?:diagram|drawio)$/;
const RENDER_DRAWIO_RE = /^\/api\/tenants\/[a-z0-9-]+\/render\/drawio$/;

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/** site-promote through the proxy is exactly `{"sha": "<40 hex>"}`; anything else is refused here. */
function promoteBodyError(body) {
  let parsed;
  try {
    parsed = JSON.parse(String(body || ''));
  } catch {
    return 'site-promote takes a JSON body {"sha": "<40-character preview commit>"}';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return 'site-promote takes a JSON body {"sha": "<40-character preview commit>"}';
  const keys = Object.keys(parsed);
  if (
    keys.length !== 1 ||
    keys[0] !== 'sha' ||
    typeof parsed.sha !== 'string' ||
    !FULL_SHA_RE.test(parsed.sha)
  ) {
    return 'site-promote through the spoke proxy takes only {"sha": "<40-character preview commit>"}; it opens a pull request into main and does not merge or publish';
  }
  return null;
}

const BUILDS_SUBPATH_RE = /^\/api\/tenants\/[a-z0-9-]+\/builds(\/.*)?$/;
const BUILDS_ARTEFACT_ID_RE = /^\/artefacts\/[A-Za-z0-9._~%-]+$/;
const BUILDS_ARTEFACT_CHECK_RE = /^\/artefacts\/[A-Za-z0-9._~%-]+\/check$/;
const BUILDS_ACCEPTANCE_RE = /^\/[A-Za-z0-9._~%-]+\/acceptance$/;
const BUILDS_ACCEPT_RE = /^\/[A-Za-z0-9._~%-]+\/accept$/;

/**
 * Fail-closed path and method check for `/api/tenants/<slug>/builds/...` (Spoke Build Lane F13/F14/L303).
 * Forwards refusals (GET/POST), artefacts (GET/POST, GET /:id, POST /check-all, POST /:id/check),
 * and read-only acceptance status (GET /:buildId/acceptance). Human acceptance POST (/:buildId/accept)
 * and any other subpath are refused at the proxy so spoke agents can never spoof human acceptance.
 */
function buildsRouteError(path, method) {
  const m = BUILDS_SUBPATH_RE.exec(path);
  const sub = m?.[1] || '';
  if (sub === '/refusals' || sub === '/artefacts') return null;
  if (sub === '/artefacts/check-all' || BUILDS_ARTEFACT_CHECK_RE.test(sub)) {
    return method === 'POST'
      ? null
      : {
          status: 405,
          error: 'builds artefact check routes are POST only through the spoke proxy',
        };
  }
  if (BUILDS_ARTEFACT_ID_RE.test(sub)) {
    return method === 'GET'
      ? null
      : { status: 405, error: 'builds artefact item lookup is GET only through the spoke proxy' };
  }
  if (BUILDS_ACCEPTANCE_RE.test(sub)) {
    return method === 'GET'
      ? null
      : { status: 405, error: 'builds acceptance status is GET only through the spoke proxy' };
  }
  if (BUILDS_ACCEPT_RE.test(sub)) {
    return {
      status: 403,
      error: 'human acceptance cannot be posted through the spoke proxy',
    };
  }
  return {
    status: 403,
    error:
      'only builds/refusals, builds/artefacts, and GET builds/:id/acceptance are forwarded through the spoke proxy',
  };
}

const DASHBOARDS_SUBPATH_RE = /^\/api\/tenants\/[a-z0-9-]+\/dashboards(\/.*)?$/;

/**
 * Fail-closed path and method check for `/api/tenants/<slug>/dashboards/...`.
 * Forwards only GET /dashboards/render and GET /dashboards/preview. Any other
 * method on those paths is 405; any other subpath is 403. No write is forwarded.
 */
function dashboardsRouteError(path, method) {
  const m = DASHBOARDS_SUBPATH_RE.exec(path);
  const sub = m?.[1] || '';
  if (sub === '/render' || sub === '/preview') {
    return method === 'GET'
      ? null
      : {
          status: 405,
          error: 'dashboards render and preview are GET only through the spoke proxy',
        };
  }
  return {
    status: 403,
    error:
      'only GET dashboards/render and dashboards/preview are forwarded through the spoke proxy',
  };
}

const DATASETS_SUBPATH_RE = /^\/api\/tenants\/[a-z0-9-]+\/datasets(\/.*)?$/;
const DATASETS_ITEM_RE = /^\/([a-z0-9][a-z0-9-]{0,63})$/;
const DATASETS_FORBIDDEN_SLUGS = new Set([
  'publish',
  'merge',
  'promote',
  'apply',
  'delete',
  'write',
  'query',
]);

/**
 * Fail-closed path and method check for `/api/tenants/<slug>/datasets/...` (#2418).
 * Forwards only GET /datasets, GET /datasets/<slug>, and GET|POST /datasets/preview
 * (strictly read-only / preview-only; never merges to main or publishes to production).
 */
function datasetsRouteError(path, method) {
  const m = DATASETS_SUBPATH_RE.exec(path);
  const sub = m?.[1] || '';
  if (sub === '' || sub === '/') {
    return method === 'GET'
      ? null
      : { status: 405, error: 'datasets list is GET only through the spoke proxy' };
  }
  if (sub === '/preview') {
    return method === 'GET' || method === 'POST'
      ? null
      : { status: 405, error: 'datasets/preview is GET or POST only through the spoke proxy' };
  }
  const item = DATASETS_ITEM_RE.exec(sub);
  if (item && !DATASETS_FORBIDDEN_SLUGS.has(item[1])) {
    return method === 'GET'
      ? null
      : { status: 405, error: 'dataset manifest lookup is GET only through the spoke proxy' };
  }
  return {
    status: 403,
    error:
      'only GET datasets, GET datasets/<name>, and GET/POST datasets/preview are forwarded through the spoke proxy; publish and merge stay refused',
  };
}

export class ControlApiProxy {
  constructor({
    baseUrl,
    token,
    slug,
    resources = [
      'runners',
      'reviews',
      'requests',
      'spend',
      'site-review',
      'source',
      'site-render',
      'specialists',
      'render',
      'pageforge',
      'site-promote',
      'hub-issue',
      'hub-repo',
      'web',
      'builds',
      'dashboards',
      'datasets',
      'pulls',
    ],
    fetchImpl = fetch,
    timeoutMs = 30_000,
    dispatchGrants = true,
    disableLegacyGithub = false,
    logger = log,
  }) {
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.token = token || '';
    this.slug = slug;
    // `dispatch-grants` is never forwarded, whatever the allowlist says: only this process mints a grant.
    this.resources = (resources || []).filter((r) => r !== 'dispatch-grants');
    this.dispatchGrants = dispatchGrants !== false;
    this.disableLegacyGithub = disableLegacyGithub === true;
    this.log = logger;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.stats = {
      forwarded: 0,
      refused: 0,
      upstreamErrors: 0,
      legacyGithubForwarded: 0,
      lastAt: null,
    };
  }

  get enabled() {
    return Boolean(this.token && this.baseUrl && this.slug);
  }

  /** True when this request is addressed to the proxy prefix. */
  static matches(url) {
    return url.pathname === '/control-api' || url.pathname.startsWith('/control-api/');
  }

  /**
   * Store one card-read grant for the session persona. The Control API route is not on the
   * proxy allowlist. The body is the card id only; the persona is the header the gateway
   * plugin set from the session key.
   */
  async admitCardDispatch(cardId, persona) {
    try {
      const res = await this.fetch(`${this.baseUrl}/api/tenants/${this.slug}/dispatch-grants`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: 'application/json',
          'content-type': 'application/json',
          'x-axle-agent': persona,
        },
        body: JSON.stringify({ cardId }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Handle one node:http request. Returns {status, body} for the caller to send; never throws
   * with the token in the message.
   */
  async handle(req, url, readBody) {
    if (!this.enabled)
      return { status: 503, body: { error: 'control api proxy not configured (no tenant token)' } };
    if (!isLoopback(req.socket?.remoteAddress)) {
      this.stats.refused++;
      return { status: 403, body: { error: 'loopback callers only' } };
    }
    const method = String(req.method || 'GET').toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      this.stats.refused++;
      return { status: 405, body: { error: 'GET, POST, PUT, PATCH, or DELETE only' } };
    }
    const path = url.pathname.slice('/control-api'.length) || '/';
    if (!allowedPath(path, this.slug, this.resources)) {
      this.stats.refused++;
      return {
        status: 403,
        body: { error: `path is not this tenant's ${this.resources.join('/')} tree`, path },
      };
    }
    const resource = /^\/api\/tenants\/[a-z0-9-]+\/([a-z-]+)/.exec(path)?.[1] || '';
    const isLegacyGithub = resource === 'hub-repo' || resource === 'hub-issue';
    if (isLegacyGithub && this.disableLegacyGithub) {
      this.stats.refused++;
      return {
        status: 410,
        body: {
          error:
            'legacy control_api_request /hub-repo and /hub-issue routes are disabled for this spoke; use the governed github_* MCP tools (mcp-github / github-coordination)',
          path,
        },
      };
    }
    if (resource === 'hub-repo' && method !== 'GET' && !hubRepoWriteAllowed(path, method)) {
      this.stats.refused++;
      return { status: 403, body: { error: HUB_REPO_WRITE_REFUSAL, path } };
    }
    if (resource === 'pageforge' && !['GET', 'POST', 'PUT', 'PATCH'].includes(method)) {
      this.stats.refused++;
      return { status: 405, body: { error: 'GET, POST, PUT, or PATCH only' } };
    }
    if (
      resource !== 'hub-repo' &&
      resource !== 'pageforge' &&
      method !== 'GET' &&
      method !== 'POST'
    ) {
      this.stats.refused++;
      return { status: 405, body: { error: 'GET or POST only' } };
    }
    if (resource === 'dashboards') {
      const err = dashboardsRouteError(path, method);
      if (err) {
        this.stats.refused++;
        return { status: err.status, body: { error: err.error, path } };
      }
    }
    if (resource === 'datasets') {
      const err = datasetsRouteError(path, method);
      if (err) {
        this.stats.refused++;
        return { status: err.status, body: { error: err.error, path } };
      }
    }
    if (method !== 'GET' && READ_ONLY_RESOURCES.has(resource)) {
      this.stats.refused++;
      return {
        status: 403,
        body: { error: `${resource} is read-only (GET) through the spoke proxy`, path },
      };
    }
    if (resource === 'site-promote' && method !== 'POST') {
      this.stats.refused++;
      return { status: 405, body: { error: 'site-promote is POST only', path } };
    }
    if (resource === 'builds') {
      const err = buildsRouteError(path, method);
      if (err) {
        this.stats.refused++;
        return { status: err.status, body: { error: err.error, path } };
      }
    }
    if (POST_ONLY_RESOURCES.has(resource)) {
      if (method !== 'POST') {
        this.stats.refused++;
        return {
          status: 405,
          body: {
            error: `${resource} is POST only (render/diagram or render/drawio) through the spoke proxy`,
            path,
          },
        };
      }
      if (!RENDER_DIAGRAM_RE.test(path)) {
        this.stats.refused++;
        return {
          status: 403,
          body: {
            error: `only ${resource}/diagram or ${resource}/drawio is forwarded through the spoke proxy`,
            path,
          },
        };
      }
    }
    const headers = {
      authorization: `Bearer ${this.token}`,
      accept: 'application/json',
      'user-agent': 'axle-sidecar-control-proxy/0.1',
    };
    const persona = String(req.headers['x-axle-persona'] || '').trim();
    if (persona && PERSONA_RE.test(persona)) headers['x-axle-persona'] = persona.toLowerCase();
    const agent = String(req.headers['x-axle-agent'] || '')
      .trim()
      .toLowerCase();
    if (AGENT_RE.test(agent)) headers['x-axle-agent'] = agent;
    // Card dispatch only. The plugin turn binding, forwarded only when it has the
    // plugin's shape. The Control API stores a session from it only when that
    // session is agent:<this persona>:….
    if (resource === 'runners') {
      const turn = String(req.headers['x-axle-turn'] || '');
      if (/^v1;[A-Za-z0-9._:@=;-]{1,560}$/.test(turn)) headers['x-axle-turn'] = turn;
      const hasAck = req.headers['x-axle-dispatch-acknowledged'] !== undefined;
      const hasRunId = req.headers['x-axle-dispatch-runner-id'] !== undefined;
      const hasTransport = req.headers['x-axle-dispatch-transport'] !== undefined;
      const hasDispatchId = req.headers['x-axle-dispatch-id'] !== undefined;
      if (hasDispatchId) {
        const raw = req.headers['x-axle-dispatch-id'];
        const dispatchId = typeof raw === 'string' ? raw.trim() : '';
        if (!/^\S{1,128}$/.test(dispatchId)) {
          this.stats.refused++;
          return {
            status: 400,
            body: { error: 'malformed x-axle-dispatch-id header', path },
          };
        }
        headers['x-axle-dispatch-id'] = dispatchId;
      }
      if (hasAck || hasRunId || hasTransport) {
        if (!hasAck || typeof req.headers['x-axle-dispatch-acknowledged'] !== 'string') {
          this.stats.refused++;
          return {
            status: 400,
            body: {
              error: 'x-axle-dispatch-acknowledged is required when reconciliation headers are set',
              path,
            },
          };
        }
        const ack = req.headers['x-axle-dispatch-acknowledged'].trim().toLowerCase();
        if (ack !== 'true' && ack !== 'false') {
          this.stats.refused++;
          return {
            status: 400,
            body: { error: 'malformed x-axle-dispatch-acknowledged header', path },
          };
        }
        headers['x-axle-dispatch-acknowledged'] = ack;
        if (hasRunId) {
          const raw = req.headers['x-axle-dispatch-runner-id'];
          const runId = typeof raw === 'string' ? raw.trim() : '';
          if (!/^\S{1,128}$/.test(runId)) {
            this.stats.refused++;
            return {
              status: 400,
              body: { error: 'malformed x-axle-dispatch-runner-id header', path },
            };
          }
          headers['x-axle-dispatch-runner-id'] = runId;
        }
        if (hasTransport) {
          const raw = req.headers['x-axle-dispatch-transport'];
          const transport = typeof raw === 'string' ? raw.trim() : '';
          if (!/^[A-Za-z0-9._:-]{1,64}$/.test(transport)) {
            this.stats.refused++;
            return {
              status: 400,
              body: { error: 'malformed x-axle-dispatch-transport header', path },
            };
          }
          headers['x-axle-dispatch-transport'] = transport;
        }
      }
    }
    const actor = String(req.headers['x-axle-actor'] || '')
      .trim()
      .toLowerCase();
    if (ACTOR_RE.test(actor)) headers['x-axle-actor'] = actor;
    else if (actor === HUB_AGENT_ACTOR) {
      headers['x-axle-actor'] = actor;
      const audit = String(req.headers['x-axle-hub-agent-audit'] || '').trim();
      if (HUB_AGENT_AUDIT_RE.test(audit)) headers['x-axle-hub-agent-audit'] = audit;
    }
    let body;
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      const limit =
        resource === 'pageforge' || RENDER_DRAWIO_RE.test(path) ? MAX_PAGEFORGE_BODY : MAX_BODY;
      body = await readBody(req, limit);
      if (body === null) {
        this.stats.refused++;
        return { status: 413, body: { error: `body exceeds ${limit} bytes` } };
      }
      headers['content-type'] = 'application/json';
      if (method === 'POST' && resource === 'site-promote') {
        const why = promoteBodyError(body);
        if (why) {
          this.stats.refused++;
          return { status: 400, body: { error: why, path } };
        }
      }
      if (method === 'POST' && resource === 'runners') {
        const cardId = cardDispatchId(body);
        const sessionPersona = headers['x-axle-agent'] || '';
        if (cardId && sessionPersona && this.dispatchGrants) {
          const admitted = await this.admitCardDispatch(cardId, sessionPersona);
          if (!admitted) {
            this.stats.refused++;
            return { status: 403, body: { error: 'dispatch grant refused' } };
          }
        }
      }
    }
    const search = url.search && url.search.length <= 400 ? url.search : '';
    try {
      const res = await this.fetch(`${this.baseUrl}${path}${search}`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { raw: text.slice(0, 2000) };
      }
      this.stats.forwarded++;
      if (isLegacyGithub) {
        this.stats.legacyGithubForwarded++;
        this.log.warn('deprecated controlproxy github route', {
          type: 'controlproxy.deprecated_github_route',
          slug: this.slug,
          resource,
          method,
          persona: headers['x-axle-persona'] || null,
        });
      }
      this.stats.lastAt = new Date().toISOString();
      return { status: res.status, body: json };
    } catch (err) {
      this.stats.upstreamErrors++;
      return {
        status: 502,
        body: {
          error: `control api unreachable: ${String(err?.message || err)
            .replace(/Bearer\s+\S+/g, 'Bearer [redacted]')
            .slice(0, 200)}`,
        },
      };
    }
  }
}

/** Read a request body up to `max` bytes; null when exceeded. */
export function readBodyCapped(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        over = true;
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
