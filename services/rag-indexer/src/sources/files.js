// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Local-files source. Walks one or more roots, indexes text-ish files.
// Hub P4: multiple roots via FILES_ROOTS (comma-separated path:collection).
// Single-root: FILES_ROOT (+ optional FILES_COLLECTION, default "files").
const fs = require('node:fs');
const path = require('node:path');
const { chunkText } = require('../chunk');
const {
  ingest,
  listDocuments,
  listAllDocuments,
  indexBySource,
  computeOrphans,
  deleteDocument,
} = require('../ragClient');
const { withTimeout } = require('../fetchTimeout');
const { computeContentHash } = require('../contentHash');
const { mapPool } = require('../pool');

const INDEXABLE = new Set(['.md', '.txt', '.yaml', '.yml', '.json', '.sh', '.js', '.py']);
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.cache',
  'dist',
  '__pycache__',
  '.venv',
  'venv',
]);

function _isIndexable(name) {
  return INDEXABLE.has(path.extname(name).toLowerCase());
}

function _walk(root, state = { incomplete: false }) {
  const out = [];
  if (!fs.existsSync(root)) {
    state.incomplete = true;
    return out;
  }
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    state.incomplete = true;
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      out.push(..._walk(path.join(root, e.name), state));
    } else if (_isIndexable(e.name)) {
      out.push(path.join(root, e.name));
    }
  }
  return out;
}

/** Parse FILES_ROOTS="path:collection,path2:collection2" or fall back to FILES_ROOT. */
function parseRoots({ filesRoot, filesRoots, filesCollection } = {}) {
  const raw = filesRoots || process.env.FILES_ROOTS || '';
  if (raw && String(raw).trim()) {
    return String(raw)
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const idx = part.lastIndexOf(':');
        // Allow Windows-ish absolute paths only if collection after last colon and path starts with /
        if (idx > 0 && part.startsWith('/')) {
          const root = part.slice(0, idx);
          const collection = part.slice(idx + 1) || 'files';
          // Require collection to be a simple name (no slashes) so /a/b:/c/d is not misparsed
          if (collection && !collection.includes('/')) {
            return { root, collection };
          }
        }
        // path only — default collection
        return { root: part, collection: 'files' };
      });
  }
  const root = filesRoot || process.env.FILES_ROOT;
  if (!root) return [];
  return [{ root, collection: filesCollection || process.env.FILES_COLLECTION || 'files' }];
}

/** Optional map container-root → host-root for source URI parity (hub P4). */
function parseSourceRootMap(raw) {
  const map = new Map();
  if (!raw) return map;
  for (const part of String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    map.set(part.slice(0, idx), part.slice(idx + 1));
  }
  return map;
}

function sourceUriFor({ root, filePath, collection, sourceRootMap }) {
  const rel = path.relative(root, filePath);
  // Hub bash memory convention
  if (collection === 'memory') {
    return `file://workspace/memory/${rel}`;
  }
  const hostRoot = sourceRootMap.get(root);
  if (hostRoot) {
    return `file://${path.posix.join(hostRoot.replace(/\/+$/, ''), rel.split(path.sep).join('/'))}`;
  }
  // Default: absolute path as file:// URI
  const abs = path.resolve(filePath);
  return `file://${abs}`;
}

async function _runOneRoot({
  root,
  collection,
  ragUrl,
  existingHashes,
  forceReindex,
  log,
  fetchImpl,
  sourceRootMap,
}) {
  let indexed = 0,
    skipped = 0,
    unchanged = 0;
  if (!fs.existsSync(root)) {
    log(`files: root missing ${root} (skip)`);
    return { indexed, skipped, unchanged, total: 0, live: [], complete: false };
  }
  const walkState = { incomplete: false };
  const all = _walk(root, walkState);
  const live = [];
  const concurrency = Math.max(1, Number(process.env.RAG_CONCURRENCY) || 4);
  log(`files: walking ${all.length} file(s) under ${root} concurrency=${concurrency}`);
  let done = 0;
  const outcomes = await mapPool(all, concurrency, async (f) => {
    const rel = path.relative(root, f);
    const source = sourceUriFor({ root, filePath: f, collection, sourceRootMap });
    live.push(source);
    let text;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch (e) {
      log(`skip ${rel}: read ${e.message}`);
      done++;
      return 'skipped';
    }
    const contentHash = computeContentHash(text);
    if (existingHashes && !forceReindex) {
      if (existingHashes.get(source) === contentHash) {
        done++;
        if (done % 200 === 0) log(`files: progress ${done}/${all.length} (hash match)`);
        return 'unchanged';
      }
      // Legacy hub bash docs have no content_hash. Skip re-embed on cut-over unless forced.
      // Next content change (or RAG_FORCE_REINDEX) stamps the hash.
      if (existingHashes.has(source) && existingHashes.get(source) === undefined) {
        done++;
        if (done % 200 === 0) log(`files: progress ${done}/${all.length} (legacy source exists)`);
        return 'unchanged';
      }
    }

    const chunks = chunkText(text);
    if (chunks.length === 0) {
      done++;
      return 'skipped';
    }
    try {
      await ingest(ragUrl, { name: rel, source, collection, chunks, contentHash }, { fetchImpl });
      done++;
      if (done % 25 === 0) log(`files: progress ${done}/${all.length}`);
      return 'indexed';
    } catch (e) {
      log(`skip ${rel}: ${e.message}`);
      done++;
      return 'skipped';
    }
  });
  for (const o of outcomes) {
    if (o === 'indexed') indexed++;
    else if (o === 'unchanged') unchanged++;
    else skipped++;
  }
  return {
    indexed,
    skipped,
    unchanged,
    total: all.length,
    live,
    complete: !walkState.incomplete,
  };
}

async function run({
  filesRoot,
  filesRoots,
  filesCollection,
  ragUrl,
  log = () => {},
  fetchImpl = fetch,
} = {}) {
  fetchImpl = withTimeout(
    fetchImpl,
    Math.max(5000, Number(process.env.RAG_REQUEST_TIMEOUT_MS) || 60000),
  );
  const roots = parseRoots({ filesRoot, filesRoots, filesCollection });
  if (roots.length === 0) {
    throw new Error('files source requires FILES_ROOT or FILES_ROOTS');
  }

  const incremental = String(process.env.RAG_INCREMENTAL || '').toLowerCase() === 'true';
  const forceReindex = String(process.env.RAG_FORCE_REINDEX || '').toLowerCase() === 'true';
  const reconcile = !/^(0|false|no|off)$/i.test(String(process.env.RAG_RECONCILE || 'true').trim());
  let existingHashes = null;
  let indexedDocs = null;
  if ((incremental && !forceReindex) || reconcile) {
    try {
      indexedDocs = reconcile
        ? await listAllDocuments(ragUrl, { fetchImpl })
        : await listDocuments(ragUrl, { fetchImpl });
      existingHashes = indexBySource(indexedDocs);
      log(`incremental: loaded ${existingHashes.size} existing doc hash(es)`);
    } catch (e) {
      log(`incremental: listDocuments failed (${e.message}), falling back to full re-embed`);
      indexedDocs = null;
    }
  }

  const sourceRootMap = parseSourceRootMap(process.env.FILES_SOURCE_ROOT_MAP || '');
  let indexed = 0,
    skipped = 0,
    unchanged = 0,
    total = 0,
    reconciled = 0;
  const liveByCollection = new Map();
  const completeByCollection = new Map();
  for (const r of roots) {
    log(`files: root=${r.root} collection=${r.collection}`);
    const out = await _runOneRoot({
      root: r.root,
      collection: r.collection,
      ragUrl,
      existingHashes,
      forceReindex,
      log,
      fetchImpl,
      sourceRootMap,
    });
    indexed += out.indexed;
    skipped += out.skipped;
    unchanged += out.unchanged;
    total += out.total;
    const live = liveByCollection.get(r.collection) || new Set();
    for (const source of out.live) live.add(source);
    liveByCollection.set(r.collection, live);
    const prevComplete = completeByCollection.get(r.collection);
    completeByCollection.set(
      r.collection,
      (prevComplete === undefined ? true : prevComplete) && out.complete,
    );
  }
  if (reconcile) {
    if (!indexedDocs) log('files: reconcile skipped (no indexed listing)');
    else {
      for (const [collection, live] of liveByCollection) {
        if (!completeByCollection.get(collection)) {
          log(`files: reconcile skipped (${collection}: listing incomplete)`);
          continue;
        }
        if (live.size === 0) {
          log(`files: reconcile skipped (${collection}: listing empty)`);
          continue;
        }
        for (const id of computeOrphans(indexedDocs, live, collection)) {
          try {
            await deleteDocument(ragUrl, id, { fetchImpl });
            reconciled++;
          } catch (e) {
            log(`files: reconcile delete ${id} failed: ${e.message}`);
          }
        }
      }
    }
  }
  return { source: 'files', indexed, skipped, unchanged, total, reconciled };
}

module.exports = { run, _isIndexable, _walk, parseRoots, parseSourceRootMap, sourceUriFor };
