// Tenant RAG status for telemetry (RAG platform plan 2.8, RP-D5): the sidecar polls the tenant
// rag-api GET /status with the module token on each telemetry tick and adds body.documents
// (collections, totals, sync state per source, last eval runs, search and embedding config).
// Module pods hold no Control API credential; the sidecar already has one and a post loop.
//
// A failure never blocks telemetry: it is logged once per error message and body.documents is
// omitted for that tick. The block is bounded to MAX_BYTES of JSON.
import { log } from './log.js';

export const MAX_BYTES = 8 * 1024;
const MAX_RUNS = 6;
const LONG_SOURCE_FIELDS = ['error', 'cursor'];

// Shape and bound the /status body. Order of trimming: long per-source fields (error text,
// cursors), then eval runs beyond MAX_RUNS, then per-source counts, then the source list.
export function toDocuments(status, maxBytes = MAX_BYTES) {
  if (!status || typeof status !== 'object') return null;
  const ev = status.eval || {};
  const doc = {
    version: status.version,
    collections: status.collections || {},
    totals: status.totals || {},
    sources: status.sources || {},
    eval: {
      questions: ev.questions ?? 0,
      last_runs: Array.isArray(ev.last_runs) ? ev.last_runs : [],
    },
    search: status.search || {},
    embedding: status.embedding || {},
  };
  const size = () => Buffer.byteLength(JSON.stringify(doc));
  if (size() <= maxBytes) return doc;
  for (const s of Object.values(doc.sources)) {
    if (!s || typeof s !== 'object') continue;
    for (const k of LONG_SOURCE_FIELDS)
      if (typeof s[k] === 'string' && s[k].length > 120) s[k] = `${s[k].slice(0, 117)}...`;
  }
  if (size() <= maxBytes) return doc;
  doc.eval.last_runs = doc.eval.last_runs.slice(0, MAX_RUNS);
  if (size() <= maxBytes) return doc;
  for (const s of Object.values(doc.sources)) if (s && typeof s === 'object') delete s.counts;
  if (size() <= maxBytes) return doc;
  doc.sources = { truncated: Object.keys(doc.sources).length };
  if (size() <= maxBytes) return doc;
  doc.collections = { truncated: Object.keys(doc.collections).length };
  return doc;
}

export class RagStatus {
  constructor({ url, token, timeoutMs = 3000, fetchImpl = fetch } = {}) {
    this.url = url || '';
    this.token = token || '';
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    this.lastError = null;
  }

  get enabled() {
    return Boolean(this.url && this.token);
  }

  async documents() {
    if (!this.enabled) return null;
    try {
      const res = await this.fetch(this.url, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`rag-api /status -> HTTP ${res.status}`);
      const out = toDocuments(await res.json());
      this.lastError = null;
      return out;
    } catch (err) {
      const msg =
        err?.name === 'TimeoutError'
          ? `rag-api /status timed out after ${this.timeoutMs} ms`
          : err.message;
      if (msg !== this.lastError) log.warn('rag status unavailable', { error: msg });
      this.lastError = msg;
      return null;
    }
  }
}
