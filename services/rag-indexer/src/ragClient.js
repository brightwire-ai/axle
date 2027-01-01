// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// rag-api client (contract shared with services/rag-api and the rag-search skill).
// Pure helpers (payload build + response parse) are unit-tested; network methods
// use the injected fetch. The bearer token is mandatory on Axle: RAG_API_TOKEN
// (the tenant's tenant--<slug>--RAG_API_TOKEN, mounted from a Secret).

function stripNul(value) {
  if (value == null || typeof value !== 'string') return value;
  return value.includes('\u0000') ? value.split('\u0000').join('') : value;
}

function stripNulDeep(obj) {
  if (typeof obj === 'string') return stripNul(obj);
  if (Array.isArray(obj)) return obj.map(stripNulDeep);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[stripNul(String(k))] = stripNulDeep(v);
    return out;
  }
  return obj;
}

// chunks: strings (v1) or {text, sectionPath, page, tokenCount} objects (chunkDocument, v2).
// title/url/modifiedAt/acl/syncRunId are v2 document fields; omitted when unset so a v1
// rag-api keeps accepting the payload.
function buildIngestPayload({
  name,
  source,
  collection,
  chunks,
  contentHash,
  extra,
  title,
  url,
  modifiedAt,
  acl,
  syncRunId,
  chunker,
}) {
  const metadata = {
    collection,
    ...(contentHash ? { content_hash: contentHash } : {}),
    ...(chunker ? { chunker } : {}),
    ...(extra || {}),
  };
  const out = {
    document_name: stripNul(name) || '',
    source: stripNul(source),
    metadata: stripNulDeep(metadata),
    chunks: Array.isArray(chunks)
      ? chunks.map((c) =>
          typeof c === 'string' || c == null
            ? stripNul(c) || ''
            : {
                text: stripNul(c.text) || '',
                section_path: stripNul(c.sectionPath) || null,
                page: c.page == null ? null : Number(c.page),
                token_count: c.tokenCount == null ? null : Number(c.tokenCount),
              },
        )
      : [],
  };
  if (title) out.title = stripNul(title);
  if (url) out.url = stripNul(url);
  if (modifiedAt) out.modified_at = modifiedAt;
  if (acl) out.acl = stripNulDeep(acl);
  if (syncRunId) out.sync_run_id = syncRunId;
  return out;
}

// Map of source -> content_hash from a rag-api /documents array.
function indexBySource(indexedDocs) {
  if (!Array.isArray(indexedDocs)) return new Map();
  const map = new Map();
  for (const d of indexedDocs) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (d && d.source) map.set(d.source, (d.metadata && d.metadata.content_hash) || undefined);
  }
  return map;
}

// Map of source -> {hash, chunker, embedProfile}: a document is unchanged only when its text,
// the chunker version and the API's embed profile all match (a flag flip or model swap
// re-embeds without a forced full run).
function fingerprintsBySource(indexedDocs) {
  const map = new Map();
  if (!Array.isArray(indexedDocs)) return map;
  for (const d of indexedDocs) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!d || !d.source) continue;
    const m = d.metadata || {};
    map.set(d.source, { hash: m.content_hash, chunker: m.chunker, embedProfile: d.embed_profile });
  }
  return map;
}

function isUnchanged(fp, { hash, chunker, embedProfile }) {
  if (!fp || fp.hash !== hash) return false;
  if (chunker && fp.chunker !== chunker) return false;
  if (embedProfile && fp.embedProfile !== embedProfile) return false;
  return true;
}

function parseDocumentCount(body) {
  try {
    const v = JSON.parse(body);
    return Array.isArray(v) ? v.length : null;
  } catch {
    return null;
  }
}

function _authHeaders(extra = {}) {
  const headers = { ...extra };
  const token = process.env.RAG_API_TOKEN || '';
  if (!token) throw new Error('RAG_API_TOKEN is required (rag-api refuses unauthenticated calls)');
  headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function ingest(ragUrl, doc, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ragUrl}/ingest`, {
    method: 'POST',
    headers: _authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(buildIngestPayload(doc)),
  });
  if (!res.ok) throw new Error(`ingest ${doc.name} -> HTTP ${res.status}`);
  return res;
}

const DOCUMENT_LIST_PAGE = 1000;

async function listDocumentPages(ragUrl, query, { fetchImpl = fetch } = {}) {
  const docs = [];
  for (let offset = 0; ; offset += DOCUMENT_LIST_PAGE) {
    const params = new URLSearchParams(query);
    params.set('limit', String(DOCUMENT_LIST_PAGE));
    params.set('offset', String(offset));
    const res = await fetchImpl(`${ragUrl}/documents?${params.toString()}`, {
      headers: _authHeaders(),
    });
    if (!res.ok) throw new Error(`/documents -> HTTP ${res.status}`);
    const body = await res.text();
    let page;
    try {
      page = JSON.parse(body);
    } catch {
      throw new Error('/documents returned non-JSON');
    }
    if (!Array.isArray(page)) return docs;
    docs.push(...page);
    if (page.length < DOCUMENT_LIST_PAGE) return docs;
  }
}

async function listDocuments(ragUrl, opts = {}) {
  return listDocumentPages(ragUrl, {}, opts);
}

// v2 listing: include_unembedded so reconcile and incremental see every row the API holds.
async function listAllDocuments(ragUrl, opts = {}) {
  // access_all: the indexer manages every row, including restricted (SharePoint) ones the assistant's searches filter.
  return listDocumentPages(ragUrl, { include_unembedded: 'true', access_all: 'true' }, opts);
}

async function getHealth(ragUrl, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ragUrl}/health`);
  if (!res.ok) throw new Error(`/health -> HTTP ${res.status}`);
  return res.json();
}

async function postSync(ragUrl, sourceName, body, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ragUrl}/sync/${encodeURIComponent(sourceName)}`, {
    method: 'POST',
    headers: _authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`/sync/${sourceName} -> HTTP ${res.status}`);
  return res;
}

async function postEvalQuestions(ragUrl, questions, replaceOrigin, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ragUrl}/eval/questions`, {
    method: 'POST',
    headers: _authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ questions, replace_origin: replaceOrigin || null }),
  });
  if (!res.ok) throw new Error(`/eval/questions -> HTTP ${res.status}`);
  return res.json();
}

async function getTotal(ragUrl, opts) {
  return (await listDocuments(ragUrl, opts)).length;
}

// Pure diff, SCOPED to one collection. If liveSources is empty every doc of the
// collection is an orphan, so the CALLER must skip reconcile on an empty or failed
// live listing (never delete the corpus on a transient error).
function computeOrphans(indexedDocs, liveSources, collection) {
  if (!Array.isArray(indexedDocs)) return [];
  const live = liveSources instanceof Set ? liveSources : new Set(liveSources || []);
  const orphans = [];
  for (const d of indexedDocs) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const col = d && d.metadata && d.metadata.collection;
    if (col !== collection) continue;
    if (!live.has(d.source)) orphans.push(d.id);
  }
  return orphans;
}

async function deleteDocument(ragUrl, docId, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ragUrl}/documents/${encodeURIComponent(docId)}`, {
    method: 'DELETE',
    headers: _authHeaders(),
  });
  if (!res.ok && res.status !== 404) throw new Error(`delete ${docId} -> HTTP ${res.status}`);
  return res;
}

module.exports = {
  buildIngestPayload,
  parseDocumentCount,
  ingest,
  getTotal,
  _authHeaders,
  computeOrphans,
  listDocuments,
  listAllDocuments,
  deleteDocument,
  indexBySource,
  fingerprintsBySource,
  isUnchanged,
  getHealth,
  postSync,
  postEvalQuestions,
};
