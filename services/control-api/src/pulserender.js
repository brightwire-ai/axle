// pulserender.js — a hub admin's view of any tenant's Pulse (spoke or hub) without a password (MS11).
//
// `GET /api/tenants/:slug/pulse-render?path=&width=&height=&fullPage=` (hub-realm hub-admin human or the hub token):
//   1. mints a one-time operator ticket: 32 random bytes, kept here only as a SHA-256 hash, bound to
//      {slug, operator email, role viewer, path}, valid 120 s, single use (OperatorTickets);
//   2. asks the tenant's sidecar (POST /render, services/sidecar render.js) to load
//      `<tenant Pulse public origin>/auth/operator?ticket=<id>&next=<path>` in the gateway pod's headless Chromium,
//      in a browser context of its own that is disposed after the render (no cookie reaches the agents' profile);
//   3. Pulse's `axle-operator` Credentials provider consumes the ticket through
//      `POST /api/tenants/:slug/pulse/operator-tickets/consume` with its own Control API token and opens a 15-minute
//      viewer-only session, then redirects to `next`;
//   4. returns the screenshot, title, status, visible text and console errors. Any ticket left unconsumed is revoked.
//
// Why the public origin and not the in-cluster Service: Pulse's Auth.js names and flags its session cookie from
// AUTH_URL (https://<slug>-pulse.<domain>): `__Secure-authjs.session-token`, Secure. Chromium refuses a Secure cookie
// from an http:// origin, even with --unsafely-treat-insecure-origin-as-secure (checked against Chrome 2026-10-08), and
// Auth.js redirects to the AUTH_URL origin anyway. The browser reaches the public host through the tenant egress
// proxy's browse port and the shared edge, the same path `tenants.site_render` env=prod already uses.
//
// The ticket never leaves this process except inside the sidecar request body and the browser's page load: it is not
// in any query string the Control API or sidecar logs, not in the audit event, and scrubbed from the render reply.

import { createHash, randomBytes } from 'node:crypto';
import { isKioskPath, validateDashboardForAutoMerge } from './automerge.js';
import { HttpError } from './http.js';
import { looksLikeText } from './redact.js';
import { validateFilePath } from './repos.js';
import { isSecretSourcePath } from './source.js';

export const TICKET_TTL_MS = 120_000;
export const PREVIEW_TTL_MS = 120_000;
export const TENANT_RENDER_IDENTITY = 'dashboard-renderer@axle.invalid';
export const DEFAULT_DASHBOARD_VIEWPORTS = Object.freeze([1280, 390]);
export const MAX_DASHBOARD_VIEWPORTS = 4;
const DEFAULT_MAX_PREVIEW_BYTES = 256 * 1024;
// A Pulse page path with an optional query string; no scheme, host, `//`, `..`, backslash or fragment.
const PULSE_PATH_RE =
  /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]*(\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;
const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const DASHBOARD_VIEW_PATH_RE =
  /^\/dashboards\/([a-z0-9][a-z0-9-]{0,63})\/([a-z0-9][a-z0-9-]{0,63})$/;
const DASHBOARD_PREVIEW_PATH_RE = /^\/dashboards\/preview(?:\/[a-z0-9][a-z0-9-]{0,63})?$/;
const DASHBOARD_RENDER_QUERY_KEYS = new Set(['v', 'theme', 'render']);

const hashTicket = (id) => createHash('sha256').update(String(id)).digest('hex');

function parseBoundedInt(v, d, lo, hi, label = 'value') {
  if (v === undefined || v === null || v === '') return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi)
    throw new HttpError(400, `${label} must be an integer between ${lo} and ${hi}`);
  return n;
}

/** Pulse path validation: same-origin path only (absolute URLs, protocol-relative and traversal refused). */
export function pulsePath(raw) {
  const path = String(raw ?? '/') || '/';
  if (
    path.length > 512 ||
    !PULSE_PATH_RE.test(path) ||
    path.includes('..') ||
    path.includes('\\')
  ) {
    throw new HttpError(400, 'path must be a Pulse path like /website or /admin?tab=models');
  }
  return path;
}

/** The size inputs a caller may set, validated (same bounds as site render). */
export function pulseRenderRequest(query = {}) {
  const num = (v, d, lo, hi) => {
    if (v === undefined || v === null || v === '') return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi)
      throw new HttpError(400, `expected an integer between ${lo} and ${hi}`);
    return n;
  };
  return {
    path: pulsePath(query.path),
    width: num(query.width, 1280, 320, 1920),
    height: num(query.height, 1600, 400, 4000),
    fullPage: query.fullPage === true || query.fullPage === 'true',
  };
}

/**
 * Strict tenant-scoped dashboard path validation (PL F7 / Q6).
 * Admits only `/dashboards/<section>/<id>` (with safe query params) or `/dashboards/preview`.
 * Refuses traversal / malformed URLs with 400 and non-dashboard paths (e.g. `/admin`, `/website`,
 * `/`, `/kiosk/...`) or `v=private` with 403.
 */
export function tenantDashboardPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'path is required (expected /dashboards/<section>/<id>)');
  }
  const value = raw.trim();
  const rawPathname = value.split('?', 1)[0];
  if (
    value.length > 512 ||
    !PULSE_PATH_RE.test(value) ||
    value.includes('..') ||
    value.includes('\\') ||
    value.includes('//') ||
    rawPathname.includes('%')
  ) {
    throw new HttpError(400, 'path must be a valid Pulse dashboard path');
  }
  let u;
  try {
    u = new URL(value, 'https://pulse.invalid');
  } catch {
    throw new HttpError(400, 'path must be a valid Pulse dashboard path');
  }
  if (u.origin !== 'https://pulse.invalid') {
    throw new HttpError(400, 'path must be a same-origin Pulse dashboard path');
  }
  let decodedPathname;
  try {
    decodedPathname = decodeURIComponent(u.pathname);
  } catch {
    throw new HttpError(400, 'path contains invalid percent-encoding');
  }
  if (
    decodedPathname !== u.pathname ||
    decodedPathname.includes('..') ||
    decodedPathname.includes('\\') ||
    decodedPathname.includes('//') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character rejection is intentional
    /[\u0000-\u001f\u007f]/.test(decodedPathname)
  ) {
    throw new HttpError(400, 'path must not contain traversal or encoded path separators');
  }
  const isView = DASHBOARD_VIEW_PATH_RE.test(decodedPathname);
  const isPreview = DASHBOARD_PREVIEW_PATH_RE.test(decodedPathname);
  if (!isView && !isPreview) {
    throw new HttpError(403, 'tenant dashboard render is restricted to /dashboards/ paths');
  }
  for (const [key, val] of u.searchParams.entries()) {
    if (!DASHBOARD_RENDER_QUERY_KEYS.has(key)) {
      throw new HttpError(400, `unsupported query parameter "${key}" on dashboard path`);
    }
    if (key === 'v') {
      if (val === 'private') {
        throw new HttpError(403, 'private dashboards cannot be rendered by the service identity');
      }
      if (val !== 'shared') {
        throw new HttpError(400, 'v must be shared');
      }
    }
    if (key === 'theme' && val !== 'light' && val !== 'dark') {
      throw new HttpError(400, 'theme must be light or dark');
    }
    if (key === 'render' && val !== 'v2') {
      throw new HttpError(400, 'render must be v2');
    }
  }
  return { path: `${u.pathname}${u.search}`, pathname: u.pathname };
}

/**
 * Validate a repo-relative dashboard file path for PR preview.
 * Must live under `dashboards/**`, end in `.json`, and never touch `kiosk/**`, secret paths, or traversal.
 */
export function dashboardRepoPath(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HttpError(400, 'path is required (expected dashboards/<section>/<id>.json)');
  }
  const trimmed = raw.trim();
  if (
    trimmed.length > 512 ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character rejection is intentional
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new HttpError(400, 'path must be a normalized repo-relative dashboards/.../*.json path');
  }
  const file = validateFilePath(trimmed);
  if (isKioskPath(file)) {
    throw new HttpError(403, 'kiosk paths are refused for dashboard preview');
  }
  if (isSecretSourcePath(file)) {
    throw new HttpError(403, `${file} is not a readable dashboard path`);
  }
  if (!file.startsWith('dashboards/')) {
    throw new HttpError(403, 'dashboard preview path must be under dashboards/');
  }
  if (!/\.json$/i.test(file)) {
    throw new HttpError(400, 'dashboard preview path must be a .json file');
  }
  return file;
}

/** Parse requested viewport widths (default [1280, 390], max 4 unique widths in 320..1920). */
export function parseViewportWidths(query = {}) {
  const rawList = query.viewports ?? query.widths;
  if (rawList !== undefined && rawList !== null && rawList !== '') {
    const items = Array.isArray(rawList)
      ? rawList
      : String(rawList)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    if (!items.length || items.length > MAX_DASHBOARD_VIEWPORTS) {
      throw new HttpError(
        400,
        `viewports must contain between 1 and ${MAX_DASHBOARD_VIEWPORTS} widths`,
      );
    }
    const widths = [];
    for (const item of items) {
      const w = parseBoundedInt(item, 1280, 320, 1920, 'viewport width');
      if (!widths.includes(w)) widths.push(w);
    }
    return widths;
  }
  if (query.width !== undefined && query.width !== null && query.width !== '') {
    return [parseBoundedInt(query.width, 1280, 320, 1920, 'width')];
  }
  return [...DEFAULT_DASHBOARD_VIEWPORTS];
}

/** Validated tenant dashboard render request (PL F7). */
export function tenantDashboardRenderRequest(query = {}) {
  const { path, pathname } = tenantDashboardPath(query.path);
  return {
    path,
    pathname,
    widths: parseViewportWidths(query),
    height: parseBoundedInt(query.height, 1600, 400, 4000, 'height'),
    fullPage: query.fullPage === true || query.fullPage === 'true',
  };
}

/** Validated tenant dashboard PR preview request (PL F7). */
export function tenantDashboardPreviewRequest(query = {}) {
  const repoPath = dashboardRepoPath(query.path);
  let pr = null;
  if (query.pr !== undefined && query.pr !== null && query.pr !== '') {
    const n = Number(query.pr);
    if (!Number.isInteger(n) || n < 1 || n > 1_000_000_000) {
      throw new HttpError(400, 'pr must be a positive integer');
    }
    pr = n;
  }
  let sha = null;
  if (query.sha !== undefined && query.sha !== null && query.sha !== '') {
    const s = String(query.sha).trim().toLowerCase();
    if (!SHA_RE.test(s)) {
      throw new HttpError(400, 'sha must be a 40-character hex commit SHA');
    }
    sha = s;
  }
  if (pr === null && sha === null) {
    throw new HttpError(400, 'pr or sha is required for dashboard preview');
  }
  const themeRaw =
    query.theme === undefined || query.theme === null || query.theme === ''
      ? 'light'
      : String(query.theme).trim();
  if (themeRaw !== 'light' && themeRaw !== 'dark') {
    throw new HttpError(400, 'theme must be light or dark');
  }
  return {
    repoPath,
    pr,
    sha,
    theme: themeRaw,
    widths: parseViewportWidths(query),
    height: parseBoundedInt(query.height, 1600, 400, 4000, 'height'),
    fullPage: query.fullPage === true || query.fullPage === 'true',
  };
}

/**
 * Validate a candidate PR dashboard JSON document for read-only preview (PL F7).
 * Enforces `pulse.dashboard.v2` schema and refuses `embed`, `html-kiosk`, `visibility: "public"`,
 * v1 documents, and malformed/disallowed fields fail-closed.
 */
export function validateDashboardPreviewDocument(raw, path = 'dashboard') {
  const check = validateDashboardForAutoMerge(raw, path);
  if (!check.ok) return { ok: false, reason: check.reason };
  const doc = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return { ok: true, document: doc };
}

/**
 * One-time operator tickets, in memory (TTL 120 s, single use). Only the SHA-256 of a ticket is stored. Consume is
 * synchronous between lookup and delete, so two concurrent consumes cannot both succeed. Like ConfirmationStore this
 * is per process: the Control API runs one replica (controlApi.replicas: 1); a second replica would need a table.
 */
export class OperatorTickets {
  constructor({ now = Date.now, ttlMs = TICKET_TTL_MS, random = () => randomBytes(32) } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.random = random;
    this.rows = new Map();
  }

  /** @returns {{ id: string, expiresAt: number }} the raw ticket (only the caller ever sees it). */
  mint({ slug, email, path, viewerOnly = false, allowedPath = null, scope = 'operator' }) {
    if (!slug || !email || !path) throw new Error('operator ticket needs slug, email and path');
    if (viewerOnly) {
      if (typeof allowedPath !== 'string' || !allowedPath.startsWith('/dashboards/')) {
        throw new Error('viewerOnly ticket requires an allowedPath under /dashboards/');
      }
    }
    this.sweep();
    const id = Buffer.from(this.random()).toString('base64url');
    const row = {
      slug,
      email,
      role: 'viewer',
      path,
      viewerOnly: Boolean(viewerOnly),
      allowedPath: viewerOnly ? allowedPath : null,
      scope: viewerOnly ? String(scope || 'dashboard-render') : 'operator',
      expiresAt: this.now() + this.ttlMs,
      consumed: false,
    };
    this.rows.set(hashTicket(id), row);
    return { id, expiresAt: row.expiresAt };
  }

  /**
   * Consume for `slug`. Unknown, malformed or another tenant's ticket: 404. Expired or already used: 410.
   * For MS11 hub-admin tickets returns `{ email, role: 'viewer', path }`.
   * For tenant-scoped dashboard render/preview tickets adds `{ viewerOnly: true, allowedPath, scope }`.
   */
  consume(slug, ticket) {
    if (typeof ticket !== 'string' || !TICKET_RE.test(ticket))
      throw new HttpError(404, 'unknown operator ticket');
    const key = hashTicket(ticket);
    const row = this.rows.get(key);
    if (!row || row.slug !== slug) throw new HttpError(404, 'unknown operator ticket');
    if (row.consumed) throw new HttpError(410, 'operator ticket already used');
    if (this.now() >= row.expiresAt) {
      this.rows.delete(key);
      throw new HttpError(410, 'operator ticket expired');
    }
    row.consumed = true;
    if (row.viewerOnly) {
      return {
        email: row.email,
        role: row.role,
        path: row.path,
        viewerOnly: true,
        allowedPath: row.allowedPath,
        scope: row.scope,
      };
    }
    return { email: row.email, role: row.role, path: row.path };
  }

  /** True once a ticket was consumed (the render then ran signed in). */
  consumed(ticket) {
    return Boolean(this.rows.get(hashTicket(ticket))?.consumed);
  }

  /** Drop a ticket whether or not it was used (after its render). */
  revoke(ticket) {
    this.rows.delete(hashTicket(ticket));
  }

  sweep() {
    const t = this.now();
    for (const [key, row] of this.rows)
      if (t >= row.expiresAt || row.consumed) this.rows.delete(key);
  }

  get size() {
    return this.rows.size;
  }
}

/**
 * Ephemeral single-use dashboard PR preview store (in memory, TTL 120 s, SHA-256 hash-keyed).
 * Holds a validated candidate `pulse.dashboard.v2` document only for the duration of a single
 * headless render. Consumed once by the tenant's own Pulse and revoked immediately in `finally`.
 */
export class DashboardPreviews {
  constructor({ now = Date.now, ttlMs = PREVIEW_TTL_MS, random = () => randomBytes(32) } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.random = random;
    this.rows = new Map();
  }

  /** @returns {{ id: string, expiresAt: number }} raw single-use preview token. */
  mint({ slug, document, meta }) {
    if (!slug || !document || typeof document !== 'object') {
      throw new Error('dashboard preview needs slug and validated document');
    }
    this.sweep();
    const id = Buffer.from(this.random()).toString('base64url');
    const row = {
      slug,
      document,
      meta: meta ? { ...meta } : {},
      expiresAt: this.now() + this.ttlMs,
      consumed: false,
    };
    this.rows.set(hashTicket(id), row);
    return { id, expiresAt: row.expiresAt };
  }

  /** Consume once for `slug`. Unknown or another tenant's token: 404. Expired or reused: 410. */
  consume(slug, token) {
    if (typeof token !== 'string' || !TICKET_RE.test(token)) {
      throw new HttpError(404, 'unknown dashboard preview token');
    }
    const key = hashTicket(token);
    const row = this.rows.get(key);
    if (!row || row.slug !== slug) throw new HttpError(404, 'unknown dashboard preview token');
    if (row.consumed) throw new HttpError(410, 'dashboard preview token already used');
    if (this.now() >= row.expiresAt) {
      this.rows.delete(key);
      throw new HttpError(410, 'dashboard preview token expired');
    }
    row.consumed = true;
    return { document: row.document, meta: row.meta };
  }

  consumed(token) {
    return Boolean(this.rows.get(hashTicket(token))?.consumed);
  }

  revoke(token) {
    this.rows.delete(hashTicket(token));
  }

  sweep() {
    const t = this.now();
    for (const [key, row] of this.rows)
      if (t >= row.expiresAt || row.consumed) this.rows.delete(key);
  }

  get size() {
    return this.rows.size;
  }
}

function scrubString(text, secrets) {
  let out = String(text);
  for (const s of secrets) {
    if (s) out = out.split(s).join('[ticket]');
  }
  return out;
}

/** Replace every occurrence of `secret` (or array of secrets) in the string fields of a JSON value. */
function scrubDeep(value, secret) {
  const secrets = (Array.isArray(secret) ? secret : [secret]).filter(Boolean);
  if (!secrets.length) return value;
  const walk = (v) => {
    if (typeof v === 'string') return scrubString(v, secrets);
    if (Array.isArray(v)) return v.map((item) => walk(item));
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v).map(([k, val]) => [k, k === 'image' ? val : walk(val)]),
      );
    }
    return v;
  };
  return walk(value);
}

function decodePreviewContents(entry, path, maxFileBytes) {
  if (!entry) throw new HttpError(404, `no such dashboard file at ref: ${path}`);
  if (Array.isArray(entry)) throw new HttpError(400, `${path} is a directory`);
  if (entry.type === 'submodule' || entry.type === 'symlink') {
    throw new HttpError(415, `${path} is a ${entry.type}, not a file`);
  }
  const declared = Number(entry.size) || 0;
  if (declared > maxFileBytes) {
    throw new HttpError(413, `${path} is ${declared} bytes; the cap is ${maxFileBytes}`);
  }
  if (entry.truncated) {
    throw new HttpError(413, `${path} was truncated by GitHub; the cap is ${maxFileBytes}`);
  }
  if ((entry.content == null || entry.content === '') && declared === 0) {
    return '';
  }
  if (entry.encoding !== 'base64' || typeof entry.content !== 'string') {
    throw new HttpError(502, 'GitHub returned no inline content for the dashboard file');
  }
  const buf = Buffer.from(entry.content, 'base64');
  if (buf.length > maxFileBytes) {
    throw new HttpError(413, `${path} is ${buf.length} bytes; the cap is ${maxFileBytes}`);
  }
  if (!looksLikeText(buf)) throw new HttpError(415, `${path} is not a text file`);
  return buf.toString('utf8');
}

export class PulseRender {
  /**
   * sidecarUrlTemplate / pulseUrlTemplate take {namespace} and {slug}; pulseUrlTemplate is the tenant Pulse public
   * https origin (fleet convention https://{slug}-pulse.<domain>, the hub's Pulse included: hub-pulse.<domain>).
   */
  constructor({
    fetch: fetchImpl = globalThis.fetch,
    sidecarUrlTemplate = '',
    pulseUrlTemplate = '',
    namespaceOf,
    tickets = new OperatorTickets(),
    previews = new DashboardPreviews(),
    github = null,
    tenantPolicies = {},
    maxFileBytes = DEFAULT_MAX_PREVIEW_BYTES,
    audit = null,
    timeoutMs = 45_000,
    now = Date.now,
  } = {}) {
    this.fetch = fetchImpl;
    this.sidecarUrlTemplate = String(sidecarUrlTemplate || '');
    this.pulseUrlTemplate = String(pulseUrlTemplate || '');
    this.namespaceOf = namespaceOf || (async (slug) => `spoke-${slug}`);
    this.tickets = tickets;
    this.previews = previews;
    this.github = github;
    this.tenantPolicies = tenantPolicies || {};
    this.maxFileBytes = maxFileBytes;
    this.audit = audit;
    this.timeoutMs = timeoutMs;
    this.now = now;
  }

  get enabled() {
    return Boolean(this.sidecarUrlTemplate && /^https:\/\//.test(this.pulseUrlTemplate));
  }

  fill(template, { slug, namespace }) {
    return template
      .replaceAll('{namespace}', namespace)
      .replaceAll('{slug}', slug)
      .replace(/\/$/, '');
  }

  contentEntry(slug) {
    const list = this.tenantPolicies?.[slug];
    if (!Array.isArray(list) || !list.length) return null;
    return list[0];
  }

  /** Consume route (tenant / hub Pulse token): never echoes the ticket. */
  consume(slug, body = {}) {
    return this.tickets.consume(slug, body?.ticket);
  }

  /** Consume route for ephemeral PR preview payload (tenant / hub Pulse token): never echoes the token. */
  consumePreview(slug, body = {}) {
    return this.previews.consume(slug, body?.token);
  }

  async _callSidecarRender({
    slug,
    sidecar,
    origin,
    path,
    width,
    height,
    fullPage,
    ticketOpts,
    extraSecrets = [],
  }) {
    const ticket = this.tickets.mint({ slug, ...ticketOpts, path });
    const signInUrl = `${origin}/auth/operator?${new URLSearchParams({ ticket: ticket.id, next: path })}`;
    const secrets = [ticket.id, ...extraSecrets].filter(Boolean);
    let res;
    let body = null;
    let signedIn = false;
    try {
      try {
        // POST: the ticket travels in the body, never in a URL the sidecar or a proxy might log.
        res = await this.fetch(`${sidecar}/render`, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({
            url: signInUrl,
            width,
            height,
            fullPage,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        throw new HttpError(
          502,
          `tenant sidecar unreachable: ${scrubString(err?.message || err, secrets).slice(0, 120)}`,
        );
      }
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      body = scrubDeep(body, secrets);
      signedIn = this.tickets.consumed(ticket.id);
    } finally {
      this.tickets.revoke(ticket.id);
    }
    if (!res.ok) {
      const detail = body?.error ? String(body.error).slice(0, 200) : `status ${res.status}`;
      throw new HttpError(
        res.status === 400 || res.status === 503 || res.status === 502 ? res.status : 502,
        `render failed: ${detail}`,
      );
    }
    if (!body?.image?.base64) throw new HttpError(502, 'render failed: sidecar returned no image');
    return { body, signedIn };
  }

  /**
   * Hub-admin MS11 Pulse render (unchanged).
   * @returns {Promise<object>} the sidecar's render reply (ticket scrubbed) plus slug/path/operator/signedIn.
   */
  async render(slug, query = {}, { actor = 'operator', operator = '' } = {}) {
    if (!this.enabled)
      throw new HttpError(
        503,
        'pulse render is not configured (SIDECAR_URL_TEMPLATE and PULSE_URL_TEMPLATE)',
      );
    if (!operator) throw new HttpError(403, 'pulse render needs a named operator');
    const req = pulseRenderRequest(query);
    const namespace = await this.namespaceOf(slug);
    const origin = this.fill(this.pulseUrlTemplate, { slug, namespace });
    const sidecar = this.fill(this.sidecarUrlTemplate, { slug, namespace });
    const { body, signedIn } = await this._callSidecarRender({
      slug,
      sidecar,
      origin,
      path: req.path,
      width: req.width,
      height: req.height,
      fullPage: req.fullPage,
      ticketOpts: { email: operator },
    });
    const requested = `${origin}${req.path}`;
    const renderedAt = new Date(this.now()).toISOString();
    await this.audit?.append({
      slug,
      event: 'pulse.rendered',
      actor,
      subject: req.path,
      data: {
        path: req.path,
        operator,
        signedIn,
        width: req.width,
        height: body.height ?? req.height,
        fullPage: req.fullPage,
        status: body.status ?? null,
        consoleErrors: Array.isArray(body.consoleErrors) ? body.consoleErrors.length : 0,
      },
    });
    const { url: _url, ...rest } = body;
    return {
      slug,
      path: req.path,
      requested,
      operator,
      signedIn,
      ...(signedIn
        ? {}
        : {
            warning:
              'Pulse did not consume the operator ticket: the page shows what a signed-out visitor sees (is the Pulse image on MS11 and the Control API configured for it?)',
          }),
      ...rest,
      url: requested,
      renderedAt,
    };
  }

  /**
   * Tenant-scoped Pulse dashboard render (PL F7 / Q6).
   * Uses a strictly read-only service identity (`role: 'viewer'`, `viewerOnly: true`) scoped to
   * the single validated `/dashboards/...` path. Renders at each requested viewport width
   * (default `[1280, 390]`) and audits `pulse.dashboard-rendered`.
   */
  async renderTenantDashboard(slug, query = {}, { actor = `tenant:${slug}` } = {}) {
    if (!this.enabled) {
      throw new HttpError(
        503,
        'pulse render is not configured (SIDECAR_URL_TEMPLATE and PULSE_URL_TEMPLATE)',
      );
    }
    const req = tenantDashboardRenderRequest(query);
    const namespace = await this.namespaceOf(slug);
    const origin = this.fill(this.pulseUrlTemplate, { slug, namespace });
    const sidecar = this.fill(this.sidecarUrlTemplate, { slug, namespace });
    const requested = `${origin}${req.path}`;
    const viewports = [];
    for (const width of req.widths) {
      const { body, signedIn } = await this._callSidecarRender({
        slug,
        sidecar,
        origin,
        path: req.path,
        width,
        height: req.height,
        fullPage: req.fullPage,
        ticketOpts: {
          email: TENANT_RENDER_IDENTITY,
          viewerOnly: true,
          allowedPath: req.pathname,
          scope: 'dashboard-render',
        },
      });
      const { url: _url, ...rest } = body;
      viewports.push({
        ...rest,
        width: body.width ?? width,
        height: body.height ?? req.height,
        fullPage: req.fullPage,
        url: requested,
        signedIn,
        ...(signedIn
          ? {}
          : {
              warning:
                'Pulse did not consume the viewer ticket: the page shows what a signed-out visitor sees',
            }),
      });
    }
    const primary = viewports[0];
    const allSignedIn = viewports.every((v) => v.signedIn);
    const totalConsoleErrors = viewports.reduce(
      (acc, v) => acc + (Array.isArray(v.consoleErrors) ? v.consoleErrors.length : 0),
      0,
    );
    const renderedAt = new Date(this.now()).toISOString();
    await this.audit?.append({
      slug,
      event: 'pulse.dashboard-rendered',
      actor,
      subject: req.pathname,
      data: {
        path: req.path,
        allowedPath: req.pathname,
        identity: TENANT_RENDER_IDENTITY,
        role: 'viewer',
        viewerOnly: true,
        widths: req.widths,
        height: req.height,
        fullPage: req.fullPage,
        signedIn: allSignedIn,
        status: primary?.status ?? null,
        consoleErrors: totalConsoleErrors,
      },
    });
    return {
      slug,
      path: req.path,
      allowedPath: req.pathname,
      requested,
      identity: TENANT_RENDER_IDENTITY,
      role: 'viewer',
      viewerOnly: true,
      signedIn: allSignedIn,
      viewports,
      image: primary.image,
      width: primary.width,
      height: primary.height,
      fullPage: primary.fullPage,
      url: requested,
      finalUrl: primary.finalUrl,
      status: primary.status,
      title: primary.title,
      text: primary.text,
      consoleErrors: primary.consoleErrors,
      ...(primary.warning ? { warning: primary.warning } : {}),
      renderedAt,
    };
  }

  async _readCandidateDashboard(slug, { repoPath, pr, sha }) {
    if (!this.github) {
      throw new HttpError(503, 'dashboard PR preview is not configured (GitHub App)');
    }
    const entry = this.contentEntry(slug);
    if (!entry?.repo) {
      throw new HttpError(403, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
    }
    const repo = entry.repo;
    let headSha = sha;
    if (pr !== null) {
      let pull;
      try {
        pull = await this.github.pullRequest(repo, pr);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const status = Number(err?.status) || 0;
        if (status === 404) throw new HttpError(404, `pull request #${pr} not found in ${repo}`);
        throw new HttpError(
          status >= 400 && status < 500 ? status : 502,
          `GitHub pull request lookup failed: ${String(err?.message || err).slice(0, 200)}`,
        );
      }
      const prHead = String(pull?.headSha || pull?.head?.sha || '').toLowerCase();
      if (!SHA_RE.test(prHead)) {
        throw new HttpError(502, `pull request #${pr} has no valid head commit SHA`);
      }
      if (headSha && headSha !== prHead) {
        throw new HttpError(
          409,
          `requested sha ${headSha.slice(0, 8)} does not match PR #${pr} head ${prHead.slice(0, 8)}`,
        );
      }
      headSha = prHead;
    }
    let rawText;
    try {
      if (typeof this.github.contentsEntry === 'function') {
        const rawEntry = await this.github.contentsEntry(repo, repoPath, headSha);
        rawText = decodePreviewContents(rawEntry, repoPath, this.maxFileBytes);
      } else if (typeof this.github.getFile === 'function') {
        const fetched = await this.github.getFile(repo, repoPath, headSha);
        if (!fetched || typeof fetched.text !== 'string') {
          throw new HttpError(404, `no such dashboard file at ref: ${repoPath}`);
        }
        const byteLen = Buffer.byteLength(fetched.text, 'utf8');
        if (byteLen > this.maxFileBytes) {
          throw new HttpError(
            413,
            `${repoPath} is ${byteLen} bytes; the cap is ${this.maxFileBytes}`,
          );
        }
        rawText = fetched.text;
      } else {
        throw new HttpError(503, 'GitHub file reader is not configured');
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const status = Number(err?.status) || 0;
      if (status === 404) throw new HttpError(404, `no such dashboard file at ref: ${repoPath}`);
      throw new HttpError(
        status >= 400 && status < 500 ? status : 502,
        `GitHub dashboard file read failed: ${String(err?.message || err).slice(0, 200)}`,
      );
    }
    const validation = validateDashboardPreviewDocument(rawText, repoPath);
    if (!validation.ok) {
      throw new HttpError(422, `dashboard preview refused: ${validation.reason}`);
    }
    return { repo, headSha, document: validation.document };
  }

  /**
   * Tenant-scoped dashboard PR preview render before merge (PL F7 / Q6).
   * Reads the candidate `pulse.dashboard.v2` document from the tenant's content repo at the PR's
   * head SHA (or explicit commit SHA), validates it fail-closed (refusing `embed`, `html-kiosk`,
   * `visibility: "public"`, v1, or schema errors), stages it under a single-use SHA-256 preview
   * token, renders via a strictly path-scoped read-only viewer ticket (`/dashboards/preview`),
   * revokes both secrets in `finally`, and audits `pulse.dashboard-preview-rendered`.
   */
  async previewTenantDashboard(slug, query = {}, { actor = `tenant:${slug}` } = {}) {
    if (!this.enabled) {
      throw new HttpError(
        503,
        'pulse render is not configured (SIDECAR_URL_TEMPLATE and PULSE_URL_TEMPLATE)',
      );
    }
    const req = tenantDashboardPreviewRequest(query);
    const { repo, headSha, document } = await this._readCandidateDashboard(slug, req);
    const namespace = await this.namespaceOf(slug);
    const origin = this.fill(this.pulseUrlTemplate, { slug, namespace });
    const sidecar = this.fill(this.sidecarUrlTemplate, { slug, namespace });
    const previewMeta = {
      repo,
      path: req.repoPath,
      sha: headSha,
      pr: req.pr,
      theme: req.theme,
    };
    const requested = `${origin}/dashboards/preview`;
    const viewports = [];
    let allPreviewsConsumed = true;
    for (const width of req.widths) {
      const previewToken = this.previews.mint({ slug, document, meta: previewMeta });
      const previewTargetPath = `/dashboards/preview?${new URLSearchParams({
        token: previewToken.id,
        theme: req.theme,
      })}`;
      try {
        const { body, signedIn } = await this._callSidecarRender({
          slug,
          sidecar,
          origin,
          path: previewTargetPath,
          width,
          height: req.height,
          fullPage: req.fullPage,
          ticketOpts: {
            email: TENANT_RENDER_IDENTITY,
            viewerOnly: true,
            allowedPath: '/dashboards/preview',
            scope: 'dashboard-preview',
          },
          extraSecrets: [previewToken.id],
        });
        const previewConsumed = this.previews.consumed(previewToken.id);
        if (!previewConsumed) allPreviewsConsumed = false;
        const { url: _url, ...rest } = body;
        viewports.push({
          ...rest,
          width: body.width ?? width,
          height: body.height ?? req.height,
          fullPage: req.fullPage,
          url: requested,
          signedIn,
          previewConsumed,
          ...(signedIn
            ? {}
            : {
                warning:
                  'Pulse did not consume the viewer ticket: the page shows what a signed-out visitor sees',
              }),
        });
      } finally {
        this.previews.revoke(previewToken.id);
      }
    }
    const primary = viewports[0];
    const allSignedIn = viewports.every((v) => v.signedIn);
    const totalConsoleErrors = viewports.reduce(
      (acc, v) => acc + (Array.isArray(v.consoleErrors) ? v.consoleErrors.length : 0),
      0,
    );
    const renderedAt = new Date(this.now()).toISOString();
    await this.audit?.append({
      slug,
      event: 'pulse.dashboard-preview-rendered',
      actor,
      subject: req.repoPath,
      data: {
        repo,
        path: req.repoPath,
        sha: headSha,
        pr: req.pr,
        dashboardId: document.id,
        section: document.section,
        theme: req.theme,
        identity: TENANT_RENDER_IDENTITY,
        role: 'viewer',
        viewerOnly: true,
        widths: req.widths,
        height: req.height,
        fullPage: req.fullPage,
        signedIn: allSignedIn,
        previewConsumed: allPreviewsConsumed,
        status: primary?.status ?? null,
        consoleErrors: totalConsoleErrors,
      },
    });
    return {
      slug,
      preview: {
        repo,
        path: req.repoPath,
        sha: headSha,
        pr: req.pr,
        dashboardId: document.id,
        section: document.section,
        title: document.title,
        theme: req.theme,
      },
      path: '/dashboards/preview',
      allowedPath: '/dashboards/preview',
      requested,
      identity: TENANT_RENDER_IDENTITY,
      role: 'viewer',
      viewerOnly: true,
      signedIn: allSignedIn,
      previewConsumed: allPreviewsConsumed,
      viewports,
      image: primary.image,
      width: primary.width,
      height: primary.height,
      fullPage: primary.fullPage,
      url: requested,
      finalUrl: primary.finalUrl,
      status: primary.status,
      title: primary.title,
      text: primary.text,
      consoleErrors: primary.consoleErrors,
      ...(primary.warning ? { warning: primary.warning } : {}),
      renderedAt,
    };
  }
}
