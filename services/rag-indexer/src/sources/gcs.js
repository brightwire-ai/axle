// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Tenant docs bucket source. Walks <GCS_BUCKET>/<GCS_PREFIX> (the content repo's published
// documents; GCS_BUCKET is an object URL, plan unit A3: az://<account>/<container> on Azure, gs://<bucket> or a
// bare bucket name on GCP), extracts structured text, chunks it with the structure-aware chunker (v2) and
// ingests into the tenant rag-api with title, section, page and modified time.
//
// Incremental: a document is re-embedded when its text, the chunker version or the API's embed
// profile changed (fingerprintsBySource). Reconcile of orphans is scoped to GCS_COLLECTION and
// guarded like the legacy files/drive sources (never on an empty or failed live listing).
// `<prefix>rag-eval.yaml` is not indexed: it holds curated eval questions (RG04) and is posted
// to /eval/questions (origin curated).
//
// Env: GCS_BUCKET (required), GCS_PREFIX (default documents/), GCS_COLLECTION (docs),
//      GCS_MAX_BYTES (20971520), GCS_EXCLUDE (comma globs, default DEFAULT_EXCLUDE),
//      GCS_URL_BASE (optional: citation url = base + relative path), RAG_CHUNKER (v2|v1),
//      RAG_CHUNK_TOKENS (450), RAG_CONCURRENCY, RAG_INCREMENTAL, RAG_RECONCILE,
//      RAG_FORCE_REINDEX, RAG_REQUEST_TIMEOUT_MS
const path = require('node:path');
const yaml = require('js-yaml');
const { chunkText, chunkDocument, CHUNKER_VERSION } = require('../chunk');
const rag = require('../ragClient');
const { withTimeout } = require('../fetchTimeout');
const { computeContentHash } = require('../contentHash');
const { mapPool } = require('../pool');
const { isIndexable, toDocument, toText } = require('../extractors/text');
const gcs = require('../gcs');

// Wiki scaffolding and generated machine files rank beside real pages if indexed (PRD 3.9).
const DEFAULT_EXCLUDE = [
  '_category_.json',
  '_category_.yml',
  '_category_.yaml',
  '**/wiki/README.md',
  'wiki/README.md',
  '*.motion.json',
  '*.scene.json',
  'manifest.json',
  'export-meta.json',
  '.keep',
  // PageForge player renderings duplicate the deck's own HTML (same text): index the deck once.
  '*.motion.html',
  '*.scene.html',
];
const EVAL_FILES = new Set(['rag-eval.yaml', 'rag-eval.yml']);

function flag(name, dflt = false) {
  const v = String(process.env[name] || '').toLowerCase();
  if (!v) return dflt;
  return v === 'true' || v === '1';
}

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// Patterns without "/" match the basename; patterns with "/" match the path relative to the prefix.
function makeExcluder(patterns) {
  const compiled = patterns
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({ byBase: !p.includes('/'), re: globToRegex(p) }));
  return (rel) =>
    compiled.some(({ byBase, re }) => re.test(byBase ? path.posix.basename(rel) : rel));
}

/** Object-URL root of a GCS_BUCKET value: az://<account>/<container> or gs://<bucket> (a bare name is gs://). */
function bucketRoot(bucket) {
  const s = String(bucket).replace(/\/+$/, '');
  return /^[a-z]+:\/\//.test(s) ? s : `gs://${s}`;
}

function parseEvalFile(text, { bucket, prefix }) {
  const doc = yaml.load(text) || {};
  const list = Array.isArray(doc) ? doc : doc.questions || [];
  const out = [];
  for (const q of list) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!q || !q.question) continue;
    const expected = q.expected || q.expected_path;
    out.push({
      question: String(q.question),
      expected_source:
        q.expected_source ||
        (expected
          ? `${bucketRoot(bucket)}/${prefix}${String(expected).replace(/^\/+/, '')}`
          : null),
      expected_doc_name: q.expected_doc_name || null,
      tags: { ...(q.tags || {}), origin: 'curated' },
    });
  }
  return out;
}

async function run({
  ragUrl,
  gcsBucket,
  gcsPrefix,
  gcsCollection,
  log = () => {},
  fetchImpl = fetch,
  tokenFn,
} = {}) {
  const bucket = gcsBucket || process.env.GCS_BUCKET;
  if (!bucket) throw new Error('gcs source requires GCS_BUCKET');
  const prefix =
    gcsPrefix != null
      ? gcsPrefix
      : process.env.GCS_PREFIX != null
        ? process.env.GCS_PREFIX
        : 'documents/';
  const collection = gcsCollection || process.env.GCS_COLLECTION || 'docs';
  const maxBytes = Math.max(1024, Number(process.env.GCS_MAX_BYTES) || 20 * 1024 * 1024);
  const timed = withTimeout(
    fetchImpl,
    Math.max(5000, Number(process.env.RAG_REQUEST_TIMEOUT_MS) || 60000),
  );
  const concurrency = Math.max(1, Number(process.env.RAG_CONCURRENCY) || 4);
  const incremental = flag('RAG_INCREMENTAL', true);
  const forceReindex = flag('RAG_FORCE_REINDEX', false);
  const reconcile = flag('RAG_RECONCILE', false);
  const chunker = (process.env.RAG_CHUNKER || CHUNKER_VERSION).toLowerCase();
  const maxTokens = Math.max(100, Number(process.env.RAG_CHUNK_TOKENS) || 450);
  const urlBase = process.env.GCS_URL_BASE || '';
  const exclude = makeExcluder(
    process.env.GCS_EXCLUDE != null ? String(process.env.GCS_EXCLUDE).split(',') : DEFAULT_EXCLUDE,
  );

  let embedProfile;
  try {
    embedProfile = (await rag.getHealth(ragUrl, { fetchImpl: timed })).embed_profile;
  } catch (e) {
    log(`health: ${e.message}; embed profile unknown, change detection by content hash only`);
  }

  const root = bucketRoot(bucket);
  const token = tokenFn ? await tokenFn() : await gcs.accessToken({ fetchImpl: timed });
  const all = await gcs.listObjects(`${root}/${prefix}`, token, { fetchImpl: timed });
  const rel = (o) => (o.name.startsWith(prefix) ? o.name.slice(prefix.length) : o.name);
  const evalObj = all.find((o) => EVAL_FILES.has(rel(o)));
  const excluded = all.filter(
    (o) => !EVAL_FILES.has(rel(o)) && isIndexable(o.name) && exclude(rel(o)),
  );
  const objects = all.filter(
    (o) => !EVAL_FILES.has(rel(o)) && isIndexable(o.name) && !exclude(rel(o)),
  );
  log(
    `gcs: ${objects.length} indexable object(s) under ${root}/${prefix} (${excluded.length} excluded) collection=${collection} chunker=${chunker} profile=${embedProfile || '?'} concurrency=${concurrency}`,
  );

  let indexedDocs = null;
  let fingerprints = null;
  if ((incremental && !forceReindex) || reconcile) {
    try {
      indexedDocs = await rag.listAllDocuments(ragUrl, { fetchImpl: timed });
      fingerprints = rag.fingerprintsBySource(indexedDocs);
      log(`incremental: loaded ${fingerprints.size} existing document fingerprint(s)`);
    } catch (e) {
      log(
        `incremental: listDocuments failed (${e.message}), falling back to full re-embed; reconcile skipped`,
      );
      indexedDocs = null;
    }
  }

  const reasons = {};
  const skip = (relPath, reason, msg) => {
    reasons[reason] = (reasons[reason] || 0) + 1;
    log(`skip ${relPath}: ${reason}${msg ? ` (${msg})` : ''}`);
    return 'skipped';
  };
  const live = new Set();
  const outcomes = await mapPool(objects, concurrency, async (o) => {
    const r = rel(o);
    const source = `${root}/${o.name}`;
    live.add(source);
    if (Number(o.size) > maxBytes) return skip(r, 'over_size', `${o.size} bytes`);
    let doc;
    try {
      const buf = await gcs.downloadObject(`${root}/${o.name}`, token, { fetchImpl: timed });
      doc =
        chunker === 'v1'
          ? { text: await toText(o.name, buf), title: null }
          : await toDocument(o.name, buf);
    } catch (e) {
      return skip(r, e.reason || 'extract_failed', e.message);
    }
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!doc || !doc.text) return skip(r, 'empty');
    const contentHash = computeContentHash(doc.text);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const fp = fingerprints && fingerprints.get(source);
    if (fp && !forceReindex && rag.isUnchanged(fp, { hash: contentHash, chunker, embedProfile }))
      return 'unchanged';
    const chunks =
      chunker === 'v1'
        ? chunkText(doc.text)
        : chunkDocument(doc.pages ? { pages: doc.pages } : doc.text, {
            title: doc.title,
            maxTokens,
          });
    if (chunks.length === 0) return skip(r, 'too_short');
    try {
      await rag.ingest(
        ragUrl,
        {
          name: r,
          source,
          collection,
          chunks,
          contentHash,
          chunker,
          title: doc.title,
          url: urlBase ? urlBase.replace(/\/?$/, '/') + r : undefined,
          modifiedAt: o.updated,
          extra: {
            bucket,
            object: o.name,
            updated: o.updated,
            content_type: o.contentType,
            format: doc.format,
          },
        },
        { fetchImpl: timed },
      );
      return 'indexed';
    } catch (e) {
      return skip(r, 'ingest_failed', e.message);
    }
  });

  let indexed = 0,
    skipped = 0,
    unchanged = 0;
  for (const o of outcomes) {
    if (o === 'indexed') indexed++;
    else if (o === 'unchanged') unchanged++;
    else skipped++;
  }

  let reconciled = 0;
  if (reconcile) {
    if (!indexedDocs) log('reconcile: skipped (no indexed listing)');
    else if (live.size === 0)
      log('reconcile: skipped (live listing empty; refusing to delete the corpus)');
    else {
      const orphans = rag.computeOrphans(indexedDocs, live, collection);
      for (const id of orphans) {
        try {
          await rag.deleteDocument(ragUrl, id, { fetchImpl: timed });
          reconciled++;
        } catch (e) {
          log(`reconcile: delete ${id} failed: ${e.message}`);
        }
      }
    }
  }

  let evalQuestions;
  if (evalObj) {
    try {
      const buf = await gcs.downloadObject(`${root}/${evalObj.name}`, token, { fetchImpl: timed });
      const questions = parseEvalFile(buf.toString('utf8'), { bucket, prefix });
      const res = await rag.postEvalQuestions(ragUrl, questions, 'curated', { fetchImpl: timed });
      evalQuestions = res.upserted;
      log(`eval: ${res.upserted} curated question(s) from ${rel(evalObj)}`);
    } catch (e) {
      log(`eval: ${rel(evalObj)} not loaded: ${e.message}`);
    }
  }

  return {
    source: 'gcs',
    indexed,
    skipped,
    unchanged,
    reconciled,
    total: objects.length,
    excluded: excluded.length,
    skip_reasons: reasons,
    ...(evalQuestions !== undefined ? { eval_questions: evalQuestions } : {}),
  };
}

module.exports = { run, makeExcluder, globToRegex, parseEvalFile, bucketRoot, DEFAULT_EXCLUDE };
