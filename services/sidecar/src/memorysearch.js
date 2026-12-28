// Hub memory reader (PRD hub-admin-kit v0.7 section 6.10 "Reader", phase 10c; plan M3; unified hub memory).
//
// `GET /memory/search?q=&scope=&wing=&room=&since=&limit=` and `GET /memory/kg?mode=&entity=&as_of=&direction=` on
// the status port. The Control API calls them for `GET /api/hub/memory/search` and `GET /api/hub/memory/kg` (the
// `pulse_render` precedent: SIDECAR_URL_TEMPLATE, the sidecar-ingress-from-control-api NetworkPolicy admits only the
// Control API pods to this port). Loopback callers are refused: the gateway container shares this pod's network and
// already has the palace through its own MCP client, so it gains nothing here.
//
// Read-only and fail-closed:
// - Default (`scope=assistant` or omitted): the sidecar pins `wing: hub-admin-assistant` on `mempalace_search`,
//   ignores any `wing` query parameter, and drops any hit naming another wing.
// - Explicit `scope=hub`: searches this hub's live palace across all hub wings (or one validated `wing` slug) so
//   hub admin assistants can read Hub Agent context (`hub-chat`, `conversations`, `facts`, project wings) without
//   ever crossing into any spoke palace (every spoke runs its own isolated palace PVC and pod).
// - `/memory/kg`: read-only calls to `mempalace_kg_query`, `mempalace_kg_timeline`, and `mempalace_status`.
//   No mutating MemPalace tool is ever callable from this class.
//
// Transport: the palace is reachable over HTTP only when the chart runs the loopback MemPalace hub
// (gateway.memory.mempalace.transport: http, the `mempalace-hub` container on 127.0.0.1:<httpPort>/mcp, PRD
// decision D14; MemPalace MP09.3). With transport stdio there is no server to call (each gateway session spawns its
// own child), so the route answers 503 `palace hub not enabled`, as it does when the hub is unreachable.
//
// Labels: results carry drawer id, room, class, source ids and date. They come from the label index (MemPalace PRD
// R24, `mempalace/labels.sqlite3`, the rows W2 writes per 6.10 step 3) when the index is present; otherwise from the
// drawer's own metadata as `mempalace_search` returns it.

import { existsSync } from 'node:fs';
import { log } from './log.js';

export const MEMORY_WING = 'hub-admin-assistant';
export const MEMORY_SCOPES = Object.freeze(['assistant', 'hub']);
// Mirrors services/control-api/src/hub-memory-contract.js (the sidecar image carries no Control API file).
export const MEMORY_ROOMS = Object.freeze([
  'archive',
  'decisions',
  'reports',
  'threads',
  'notes',
  'mirror',
  'sessions',
]);
export const MEMORY_KG_MODES = Object.freeze(['query', 'timeline', 'status']);
export const MEMORY_KG_DIRECTIONS = Object.freeze(['both', 'outgoing', 'incoming']);
const READ_ONLY_TOOLS = Object.freeze(
  new Set(['mempalace_search', 'mempalace_kg_query', 'mempalace_kg_timeline', 'mempalace_status']),
);
export const MEMORY_LIMIT_DEFAULT = 10;
export const MEMORY_LIMIT_MAX = 25;
const QUERY_MAX = 500;
const ENTITY_MAX = 200;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SINCE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOT_ENABLED = 'palace hub not enabled';

export function memorySearchInput(params) {
  const get = (k) => (params.get(k) ?? '').trim();
  const q = get('q');
  if (!q) return { error: 'q is required' };
  if (q.length > QUERY_MAX) return { error: `q is at most ${QUERY_MAX} characters` };
  const scope = get('scope') || 'assistant';
  if (!MEMORY_SCOPES.includes(scope))
    return { error: `scope must be one of ${MEMORY_SCOPES.join(', ')}` };
  // A `wing` parameter is honored ONLY when `scope=hub`; under the default `assistant` scope it is ignored
  // so legacy/untrusted requests stay hard-pinned to `hub-admin-assistant`.
  let wing = null;
  if (scope === 'hub') {
    const rawWing = get('wing');
    if (rawWing) {
      if (!SAFE_SLUG_RE.test(rawWing))
        return { error: 'wing must be a lowercase slug (a-z, 0-9, ., _, -)' };
      wing = rawWing;
    }
  }
  const room = get('room') || null;
  if (room) {
    if (scope === 'assistant' || wing === MEMORY_WING) {
      if (!MEMORY_ROOMS.includes(room))
        return { error: `room must be one of ${MEMORY_ROOMS.join(', ')}` };
    } else if (!SAFE_SLUG_RE.test(room)) {
      return { error: 'room must be a lowercase slug (a-z, 0-9, ., _, -)' };
    }
  }
  const since = get('since') || null;
  if (since && (!SINCE_RE.test(since) || Number.isNaN(Date.parse(`${since}T00:00:00Z`))))
    return { error: 'since must be YYYY-MM-DD' };
  let limit = MEMORY_LIMIT_DEFAULT;
  if (get('limit')) {
    const n = Number(get('limit'));
    if (!Number.isInteger(n) || n < 1) return { error: 'limit must be a positive integer' };
    limit = Math.min(n, MEMORY_LIMIT_MAX);
  }
  return { q, scope, wing, room, since, limit };
}

export function memoryKgInput(params) {
  const get = (k) => (params.get(k) ?? '').trim();
  const mode = get('mode') || 'query';
  if (!MEMORY_KG_MODES.includes(mode))
    return { error: `mode must be one of ${MEMORY_KG_MODES.join(', ')}` };
  const entity = get('entity') || null;
  if (mode === 'query' && !entity) return { error: 'entity is required for mode=query' };
  if (entity && (entity.length > ENTITY_MAX || /[\r\n]/.test(entity)))
    return { error: `entity must be one line of at most ${ENTITY_MAX} characters` };
  const asOf = get('as_of') || get('asOf') || null;
  if (asOf && (!SINCE_RE.test(asOf) || Number.isNaN(Date.parse(`${asOf}T00:00:00Z`))))
    return { error: 'as_of must be YYYY-MM-DD' };
  const direction = get('direction') || null;
  if (direction && !MEMORY_KG_DIRECTIONS.includes(direction))
    return { error: `direction must be one of ${MEMORY_KG_DIRECTIONS.join(', ')}` };
  return { mode, entity, asOf, direction };
}

/** The JSON-RPC message from a streamable-http reply: plain JSON, or the `data:` lines of an SSE stream. */
function rpcFromBody(text, contentType = '') {
  if (/text\/event-stream/i.test(contentType)) {
    let last = null;
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      try {
        const msg = JSON.parse(data);
        if (msg && ('result' in msg || 'error' in msg)) last = msg;
      } catch {
        /* keep-alive or partial */
      }
    }
    return last;
  }
  return text ? JSON.parse(text) : null;
}

const pick = (obj, keys) => {
  for (const k of keys) if (obj?.[k] != null && obj[k] !== '') return obj[k];
  return null;
};

function itemDate(value) {
  if (value == null) return null;
  const s = String(value);
  const m = /^\d{4}-\d{2}-\d{2}/.exec(s);
  if (m) return m[0];
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}

/**
 * Normalise one `mempalace_search` hit. MemPalace 3.11 returns drawers as objects; the field names below are the
 * tolerant union of what the drawer and its metadata may carry (checked against a live hub at MP09.3).
 */
export function normalizeHit(raw, label = null) {
  const meta = raw && typeof raw.metadata === 'object' && raw.metadata ? raw.metadata : {};
  const drawerId = pick(raw, ['drawer_id', 'id']) ?? pick(meta, ['drawer_id', 'id']);
  const wing = pick(raw, ['wing']) ?? pick(meta, ['wing']);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const room = (label && label.room) || pick(raw, ['room']) || pick(meta, ['room']) || null;
  const source = label || meta;
  const sourceIds = {};
  for (const k of [
    'source_kind',
    'source_id',
    'card_id',
    'comment_id',
    'thread_id',
    'note_id',
    'upload_id',
    'source_file',
  ]) {
    const v = source[k] ?? (label ? null : raw?.[k]);
    if (v != null && v !== '')
      sourceIds[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
  }
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const cls = (label && label.class) || meta.class || (room === 'archive' ? 'archive' : 'record');
  return {
    drawerId: drawerId == null ? null : String(drawerId),
    wing: wing == null ? null : String(wing),
    room,
    class: cls,
    sourceIds,
    date: itemDate(
      pick(label || {}, ['date', 'item_date']) ??
        pick(meta, ['date', 'item_date', 'source_date', 'created_at', 'filed_at']) ??
        pick(raw, ['date', 'filed_at']),
    ),
    score:
      typeof raw?.similarity === 'number'
        ? raw.similarity
        : typeof raw?.score === 'number'
          ? raw.score
          : null,
    text: String(pick(raw, ['text', 'content', 'document']) ?? ''),
    labels: label ? 'index' : 'metadata',
  };
}

/** The hit list inside a tools/call result: structuredContent, or the JSON text of the first text content block. */
export function hitsFromToolResult(result) {
  let body = result?.structuredContent ?? null;
  if (!body) {
    const text = (result?.content || []).find((c) => c?.type === 'text')?.text;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
  }
  if (Array.isArray(body)) return body;
  for (const k of ['results', 'hits', 'drawers', 'matches'])
    if (Array.isArray(body?.[k])) return body[k];
  return [];
}

/**
 * Read label rows for drawer ids from the R24 index, if it exists. The table name and columns are the 6.10 step 3
 * row (`drawer_id -> {source_kind, source_id, card_id, thread_id, room, class}`, plus `date`); MP19 owns the schema
 * and this reader follows it when it ships. Any failure (no file, no node:sqlite, no table) means "no index".
 */
export async function readLabelIndex(path, drawerIds) {
  if (!path || !drawerIds.length || !existsSync(path)) return null;
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT * FROM drawer_labels WHERE drawer_id IN (${drawerIds.map(() => '?').join(',')})`,
      )
      .all(...drawerIds);
    return new Map(rows.map((r) => [String(r.drawer_id), r]));
  } catch (err) {
    log.warn('memory label index unreadable; using drawer metadata', { error: err.message });
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
  }
}

export function objectFromToolResult(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const text = (result?.content || []).find((c) => c?.type === 'text')?.text;
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

export class MemorySearch {
  /**
   * @param {{ transport?: string, hubUrl?: string, token?: string, labelsPath?: string, timeoutMs?: number, fetch?: typeof fetch, labels?: Function }} opts
   */
  constructor({
    transport = 'stdio',
    hubUrl = '',
    token = '',
    labelsPath = '',
    timeoutMs = 15_000,
    fetch: fetchImpl = globalThis.fetch,
    labels = readLabelIndex,
  } = {}) {
    this.transport = transport;
    this.hubUrl = String(hubUrl || '');
    this.token = String(token || '');
    this.labelsPath = labelsPath;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    this.labels = labels;
    this.stats = { searches: 0, kg: 0, unavailable: 0, errors: 0 };
  }

  get enabled() {
    return (
      this.transport === 'http' &&
      /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(this.hubUrl) &&
      Boolean(this.token)
    );
  }

  async rpc(method, params, sessionId, id) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
    };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    const res = await this.fetch(this.hubUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(
        id == null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params },
      ),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok && res.status !== 202)
      throw Object.assign(new Error(`palace hub ${method}: status ${res.status}`), {
        hubStatus: res.status,
      });
    return {
      msg: id == null ? null : rpcFromBody(text, res.headers?.get?.('content-type') || ''),
      sessionId: res.headers?.get?.('mcp-session-id') || sessionId,
    };
  }

  async callReadTool(name, args) {
    if (!READ_ONLY_TOOLS.has(name)) throw new Error(`disallowed tool ${name}`);
    const init = await this.rpc(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'axle-sidecar-memory-search', version: '1' },
      },
      null,
      1,
    );
    if (init.msg?.error)
      throw new Error(`palace hub initialize: ${init.msg.error.message || 'error'}`);
    await this.rpc('notifications/initialized', {}, init.sessionId, null);
    const out = await this.rpc('tools/call', { name, arguments: args }, init.sessionId, 2);
    if (out.msg?.error)
      throw new Error(`${name}: ${String(out.msg.error.message || 'error').slice(0, 200)}`);
    if (out.msg?.result?.isError) throw new Error(`${name} returned an error`);
    return out.msg?.result;
  }

  async callSearch(args) {
    return this.callReadTool('mempalace_search', args);
  }

  checkCaller(req) {
    if (req.method !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
    const addr = req.socket?.remoteAddress || '';
    if (addr.startsWith('127.') || addr === '::1' || addr === '::ffff:127.0.0.1')
      return { status: 403, body: { error: 'memory search is for the Control API' } };
    return null;
  }

  hubError(err, label) {
    if (
      err.hubStatus == null &&
      (err.name === 'TypeError' ||
        err.name === 'TimeoutError' ||
        /fetch failed|ECONNREFUSED|abort/i.test(err.message))
    ) {
      this.stats.unavailable += 1;
      return { status: 503, body: { error: NOT_ENABLED, detail: 'palace hub unreachable' } };
    }
    this.stats.errors += 1;
    log.warn(`${label} failed`, { error: err.message });
    return { status: 502, body: { error: `${label} failed: ${err.message.slice(0, 200)}` } };
  }

  /** @returns {Promise<{status: number, body: object}>} */
  async handle(req, url) {
    const denied = this.checkCaller(req);
    if (denied) return denied;
    const input = memorySearchInput(url.searchParams);
    if (input.error) return { status: 400, body: { error: input.error } };
    if (!this.enabled) {
      this.stats.unavailable += 1;
      return { status: 503, body: { error: NOT_ENABLED, transport: this.transport } };
    }
    this.stats.searches += 1;
    // `since` filters after the search (the palace has no date filter), so ask for more candidates.
    const want = input.since ? Math.min(input.limit * 3, 75) : input.limit;
    const targetWing = input.scope === 'hub' ? input.wing : MEMORY_WING;
    let result;
    try {
      result = await this.callSearch({
        query: input.q,
        ...(targetWing ? { wing: targetWing } : {}),
        ...(input.room ? { room: input.room } : {}),
        limit: want,
      });
    } catch (err) {
      return this.hubError(err, 'palace search');
    }
    const raw = hitsFromToolResult(result);
    const ids = raw
      .map((h) => pick(h, ['drawer_id', 'id']) ?? pick(h?.metadata || {}, ['drawer_id', 'id']))
      .filter((v) => v != null)
      .map(String);
    const labels = await this.labels(this.labelsPath, ids);
    let hits = raw
      .map((h) => {
        const id = pick(h, ['drawer_id', 'id']) ?? pick(h?.metadata || {}, ['drawer_id', 'id']);
        return normalizeHit(h, labels && id != null ? labels.get(String(id)) || null : null);
      })
      // Enforce the requested wing when pinned (always MEMORY_WING under default assistant scope).
      .filter((h) => !targetWing || h.wing == null || h.wing === targetWing)
      .filter((h) => !input.room || !h.room || h.room === input.room)
      .filter((h) => !input.since || (h.date && h.date >= input.since))
      .slice(0, input.limit);
    if (input.scope === 'assistant') {
      hits = hits.map(({ wing: _wing, ...h }) => h);
    }
    return {
      status: 200,
      body: {
        scope: input.scope,
        wing: targetWing || 'all',
        labels: labels ? 'index' : 'metadata',
        hits,
      },
    };
  }

  /** Read-only Hub MemPalace Knowledge Graph / timeline / palace status (`GET /memory/kg`). */
  async handleKg(req, url) {
    const denied = this.checkCaller(req);
    if (denied) return denied;
    const input = memoryKgInput(url.searchParams);
    if (input.error) return { status: 400, body: { error: input.error } };
    if (!this.enabled) {
      this.stats.unavailable += 1;
      return { status: 503, body: { error: NOT_ENABLED, transport: this.transport } };
    }
    this.stats.kg += 1;
    let tool;
    let args;
    if (input.mode === 'query') {
      tool = 'mempalace_kg_query';
      args = {
        entity: input.entity,
        ...(input.asOf ? { as_of: input.asOf } : {}),
        ...(input.direction ? { direction: input.direction } : {}),
      };
    } else if (input.mode === 'timeline') {
      tool = 'mempalace_kg_timeline';
      args = input.entity ? { entity: input.entity } : {};
    } else {
      tool = 'mempalace_status';
      args = {};
    }
    let result;
    try {
      result = await this.callReadTool(tool, args);
    } catch (err) {
      return this.hubError(err, 'palace kg');
    }
    return {
      status: 200,
      body: { mode: input.mode, data: objectFromToolResult(result) },
    };
  }
}
