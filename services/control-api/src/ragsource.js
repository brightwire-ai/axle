// `rag-source` requests (docs/plan/rag-platform-plan.md RG11, v0.3 RP-D6): a tenant asks to enable, disable or
// resync one governed RAG connector (fireflies, sharepoint, gdrive). enable/disable are a fleet PR that edits only
// the rag-api entry's `values.connectors.<source>` in spokes/<slug>/modules.yaml (line-level, the fleet's comments
// and layout survive); resync has no file change: it is one run of the connector CronJob
// (`kubectl -n spoke-<slug> create job --from=cronjob/rag-connector-<source> ...`), so it has no automated
// application path and lands in needs-human with that command in the note.

import { HttpError } from './http.js';

export const RAG_SOURCES = Object.freeze(['fireflies', 'sharepoint', 'gdrive']);
export const RAG_SOURCE_ACTIONS = Object.freeze(['enable', 'disable', 'resync']);
const SITES_RE = /^[A-Za-z0-9:/._,~%-]{1,500}$/;

/** Payload contract; returns the normalized payload or throws 400. */
export function validateRagSourcePayload(payload) {
  const p = payload || {};
  if (typeof p.source !== 'string' || !RAG_SOURCES.includes(p.source))
    throw new HttpError(400, `rag-source request needs payload.source (${RAG_SOURCES.join('|')})`);
  if (typeof p.action !== 'string' || !RAG_SOURCE_ACTIONS.includes(p.action))
    throw new HttpError(
      400,
      `rag-source request needs payload.action (${RAG_SOURCE_ACTIONS.join('|')})`,
    );
  const extra = Object.keys(p).filter(
    (k) => !['source', 'action', 'config', 'requestedBy', 'via'].includes(k),
  );
  if (extra.length)
    throw new HttpError(400, `rag-source payload has unknown keys: ${extra.join(', ')}`);
  const out = { source: p.source, action: p.action };
  if (p.config !== undefined) {
    if (!p.config || typeof p.config !== 'object' || Array.isArray(p.config))
      throw new HttpError(400, 'rag-source payload.config must be an object');
    if (p.action !== 'enable')
      throw new HttpError(400, 'rag-source payload.config applies to action enable only');
    const cfg = {};
    for (const [k, v] of Object.entries(p.config)) {
      if (k === 'sites') {
        if (p.source !== 'sharepoint')
          throw new HttpError(400, 'rag-source config.sites applies to source sharepoint only');
        if (typeof v !== 'string' || !SITES_RE.test(v))
          throw new HttpError(
            400,
            'rag-source config.sites must be comma-separated site ids or URLs (<= 500 chars)',
          );
        cfg.sites = v;
      } else if (k === 'sinceDays') {
        if (p.source !== 'fireflies')
          throw new HttpError(400, 'rag-source config.sinceDays applies to source fireflies only');
        if (!Number.isInteger(v) || v < 1 || v > 3650)
          throw new HttpError(400, 'rag-source config.sinceDays must be an integer 1-3650');
        cfg.sinceDays = v;
      } else {
        throw new HttpError(
          400,
          `rag-source config.${k} is not supported (sites for sharepoint, sinceDays for fireflies)`,
        );
      }
    }
    out.config = cfg;
  }
  for (const k of ['requestedBy', 'via']) if (typeof p[k] === 'string') out[k] = p[k].slice(0, 200);
  return out;
}

const KEY_RE = /^(\s*)(-\s+)?([A-Za-z0-9_.-]+):\s*(.*)$/;
const indentOf = (line) => line.match(/^ */)[0].length;
const blank = (line) => !line.trim() || line.trim().startsWith('#');

/** [start, end) of the block owned by the key line at `at` (lines indented deeper than `indent`). */
function blockEnd(lines, at, indent) {
  let end = at + 1;
  let lastContent = at;
  while (end < lines.length) {
    if (blank(lines[end])) {
      end++;
      continue;
    }
    if (indentOf(lines[end]) <= indent) break;
    lastContent = end;
    end++;
  }
  return lastContent + 1;
}

/** Find `key:` directly inside the block [from, to) at exactly `indent`. */
function findKey(lines, from, to, indent, key) {
  for (let i = from; i < to; i++) {
    if (blank(lines[i])) continue;
    const m = KEY_RE.exec(lines[i]);
    if (m && !m[2] && indentOf(lines[i]) === indent && m[3] === key) return i;
  }
  return -1;
}

function scalar(v) {
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  return JSON.stringify(String(v));
}

/**
 * Upsert `values.connectors.<source>.{enabled, ...config}` on the `- name: rag-api` item of the top-level
 * `modules:` list. Missing `values:` / `connectors:` / `<source>:` blocks are appended at the end of their parent;
 * nothing else changes. Throws 422 when the spoke has no rag-api module entry.
 */
export function setRagConnector(text, source, { enabled, config = {} }) {
  if (!RAG_SOURCES.includes(source)) throw new HttpError(400, 'invalid rag source');
  const lines = text.split('\n');
  const top = lines.findIndex((l) => /^modules:\s*(#.*)?$/.test(l));
  if (top < 0) throw new HttpError(422, 'modules.yaml has no modules: list');
  const topEnd = blockEnd(lines, top, 0);
  let item = -1;
  let itemIndent = -1;
  for (let i = top + 1; i < topEnd; i++) {
    const m = /^(\s*)-\s+name:\s*["']?rag-api["']?\s*(#.*)?$/.exec(lines[i]);
    if (m) {
      item = i;
      itemIndent = m[1].length;
      break;
    }
  }
  if (item < 0)
    throw new HttpError(422, 'modules.yaml has no rag-api module entry; opt the module in first');
  const keyIndent = itemIndent + 2; // keys of the list item
  const itemEnd = blockEnd(lines, item, itemIndent);
  const ensure = (from, to, indent, key) => {
    const at = findKey(lines, from, to, indent, key);
    if (at >= 0) return at;
    lines.splice(to, 0, `${' '.repeat(indent)}${key}:`);
    return to;
  };
  const values = ensure(item + 1, itemEnd, keyIndent, 'values');
  const connectors = ensure(
    values + 1,
    blockEnd(lines, values, keyIndent),
    keyIndent + 2,
    'connectors',
  );
  const src = ensure(
    connectors + 1,
    blockEnd(lines, connectors, keyIndent + 2),
    keyIndent + 4,
    source,
  );
  const kv = { enabled: Boolean(enabled), ...config };
  for (const [k, v] of Object.entries(kv)) {
    const end = blockEnd(lines, src, keyIndent + 4);
    const at = findKey(lines, src + 1, end, keyIndent + 6, k);
    const line = `${' '.repeat(keyIndent + 6)}${k}: ${scalar(v)}`;
    if (at >= 0) {
      const comment = /\s+#.*$/.exec(KEY_RE.exec(lines[at])[4])?.[0] || '';
      lines[at] = line + comment;
    } else {
      lines.splice(end, 0, line);
    }
  }
  return lines.join('\n');
}

/** Fleet plan for enable/disable (resync has none). */
export function planRagSource(request) {
  const p = validateRagSourcePayload(request.payload);
  if (p.action === 'resync') {
    throw new HttpError(
      501,
      `rag-source resync has no file change: run kubectl -n spoke-${request.slug} create job --from=cronjob/rag-connector-${p.source} rag-connector-${p.source}-resync-<ts>, then POST .../applied`,
    );
  }
  const enabled = p.action === 'enable';
  return {
    path: `spokes/${request.slug}/modules.yaml`,
    edit: (t) => setRagConnector(t, p.source, { enabled, config: enabled ? p.config || {} : {} }),
    summary: `rag-api connectors.${p.source}.enabled -> ${enabled}${p.config && Object.keys(p.config).length ? ` (${Object.keys(p.config).join(', ')})` : ''}`,
  };
}
