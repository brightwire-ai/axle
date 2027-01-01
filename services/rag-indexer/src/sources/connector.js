// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Shared run loop for governed connector sources (fireflies, sharepoint, gdrive; plan v0.3 RP-D6).
//
// A connector supplies:
//   listItems()             -> [{key, name, title?, url?, modifiedAt?, size?, meta?}]  (one per document)
//   fetchDocument(item)     -> {text, pages?, title?, format?} | null                   (null = skip)
// and the loop does the rest the same way for every source: change detection (a document whose
// source, modified time, chunker version and embed profile are unchanged is not fetched again;
// a fetched one whose text hash is unchanged is not re-embedded), chunking, ingest with
// citations, the skip taxonomy, and a guarded reconcile scoped to the collection (only after a
// complete listing: never on a truncated or partial one; an empty live set reconciles only when
// the source sets listing.completeEmpty). requireComplete can enforce source-health reporting
// independently of deletion reconciliation (e.g. retained threads). RAG_RECONCILE_DRY_RUN=true
// logs the orphan count and deletes nothing.
const { chunkDocument, CHUNKER_VERSION } = require('../chunk');
const rag = require('../ragClient');
const { withTimeout } = require('../fetchTimeout');
const { computeContentHash } = require('../contentHash');
const { mapPool } = require('../pool');

function flag(env, name, dflt = false) {
  const v = String(env[name] || '').toLowerCase();
  if (!v) return dflt;
  return v === 'true' || v === '1';
}

// File names that look like secrets: password-manager kits, recovery codes, private keys and keystores, env files,
// wallet seeds, service-account keys. RAG_EXCLUDE_NAME_REGEX replaces the default; "off" disables it.
const DEFAULT_SENSITIVE_NAME = String.raw`emergency[\s_-]*kit|recovery[\s_-]*codes?|backup[\s_-]*codes?|private[\s_-]*key|seed[\s_-]*phrase|mnemonic|(^|[\/])id_(rsa|ed25519|ecdsa)|\.(pem|p12|pfx|key|kdbx|ppk|jks|keystore|asc|gpg)$|(^|[\/])\.env(\.|$)|service[\s_-]*account.*\.json$|-sa-key\.json$`;

const IMAGE_RE = /\.(png|jpe?g|tiff?|bmp|webp|gif|heic)$/i;
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());
const LEGACY_MODIFIED_GRACE_MS = 5 * 60 * 1000;

function unchangedSinceIndex(itemModifiedAt, indexedAt) {
  const modified = Date.parse(itemModifiedAt);
  const indexed = Date.parse(indexedAt);
  return (
    Number.isFinite(modified) &&
    Number.isFinite(indexed) &&
    modified <= indexed - LEGACY_MODIFIED_GRACE_MS
  );
}

function sensitiveNameRe(env = process.env) {
  const raw = env.RAG_EXCLUDE_NAME_REGEX;
  if (raw !== undefined && /^(off|none|false)$/i.test(raw.trim())) return null;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  return new RegExp(raw && raw.trim() ? raw : DEFAULT_SENSITIVE_NAME, 'i');
}

// RAG_EXCLUDE_PATH_REGEX: a tenant's own exclusions (personal archives, book libraries), tested against the full
// listed name (site/drive/path/file) and applied in addition to the credential-name guard.
function excludePathRe(env = process.env) {
  const raw = String(env.RAG_EXCLUDE_PATH_REGEX || '').trim();
  return raw ? new RegExp(raw, 'i') : null;
}

async function runConnector({
  name,
  collection,
  ragUrl,
  listItems,
  fetchDocument,
  reconcile = true,
  // Optional source-prefix scope for a collection shared by several providers
  // (conversations holds teams:// and mattermost://). Only rows whose source starts
  // with this prefix are reconcile candidates, so one provider never deletes another's rows.
  reconcileScope = null,
  requireComplete = false,
  env = process.env,
  log = () => {},
  fetchImpl = fetch,
}) {
  const timed = withTimeout(fetchImpl, Math.max(5000, Number(env.RAG_REQUEST_TIMEOUT_MS) || 60000));
  const concurrency = Math.max(1, Number(env.RAG_CONNECTOR_CONCURRENCY) || 2);
  const forceReindex = flag(env, 'RAG_FORCE_REINDEX', false);
  const allowReconcile = reconcile && flag(env, 'RAG_RECONCILE', true);
  const reconcileDryRun = flag(env, 'RAG_RECONCILE_DRY_RUN', false);
  const maxTextChars = Math.max(1000, Number(env.RAG_MAX_EXTRACTED_CHARS) || 2_000_000);
  const maxTokens = Math.max(100, Number(env.RAG_CHUNK_TOKENS) || 450);
  // A whole textbook chunks into thousands of pieces and OOMKilled the Tenant C connector at 2Gi (2026-09-28).
  const maxDocChunks = Math.max(1, Number(env.RAG_MAX_DOC_CHUNKS) || 2000);

  let embedProfile;
  try {
    embedProfile = (await rag.getHealth(ragUrl, { fetchImpl: timed })).embed_profile;
  } catch (e) {
    log(`${name}: health: ${e.message}`);
  }
  let indexedDocs = null;
  try {
    indexedDocs = await rag.listAllDocuments(ragUrl, { fetchImpl: timed });
  } catch (e) {
    log(`${name}: listing failed (${e.message}); full fetch, reconcile skipped`);
  }
  const bySource = new Map(
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    (indexedDocs || []).filter((d) => d && d.source).map((d) => [d.source, d]),
  );

  const listing = await listItems();
  const items = listing.items || [];
  log(
    `${name}: ${items.length} item(s) listed collection=${collection}${listing.truncated ? ' (truncated)' : ''}`,
  );

  const reasons = {};
  const skip = (item, reason, msg) => {
    reasons[reason] = (reasons[reason] || 0) + 1;
    log(
      `${name}: skip ${item.name || item.key}: ${reason}${msg ? ` (${String(msg).slice(0, 160)})` : ''}`,
    );
    return 'skipped';
  };
  const live = new Set();
  const sensitive = sensitiveNameRe(env);
  const excluded = excludePathRe(env);
  const outcomes = await mapPool(items, concurrency, async (item) => {
    const source = `${name}://${item.key}`;
    // Never index credential-shaped files (2026-09-28: a 1Password Emergency Kit in a Brightwire Shared Drive became
    // searchable). Not added to `live`, so a copy indexed earlier is removed by the reconcile of a complete crawl.
    // Test the full name (path + extension): SharePoint titles drop the extension.
    const fullName = String(item.name || item.title || '');
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (sensitive && sensitive.test(fullName)) return skip(item, 'sensitive_name');
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (excluded && excluded.test(fullName)) return skip(item, 'excluded_path');
    // Images are OCR'd to little or nothing at 30-110 s each (Brightwire, Tenant C crawls, 2026-09-28): skipped
    // for every connector unless RAG_INDEX_IMAGES=true (GDRIVE_INDEX_IMAGES=true still opts Drive in).
    if (
      IMAGE_RE.test(fullName) &&
      !truthy(env.RAG_INDEX_IMAGES) &&
      !(name === 'gdrive' && truthy(env.GDRIVE_INDEX_IMAGES))
    ) {
      live.add(source);
      return skip(item, 'image_skipped');
    }
    live.add(source);
    const prev = bySource.get(source);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const pm = (prev && prev.metadata) || {};
    const sameProfile = !embedProfile || (prev && prev.embed_profile === embedProfile);
    const sameModification =
      item.modifiedAt &&
      (pm.modified_time === item.modifiedAt ||
        // Older rows had no source modified time. Their successful index time is a safe
        // lower bound only outside the short fetch/ingest race window.
        (!pm.modified_time &&
          prev?.updated_at &&
          unchangedSinceIndex(item.modifiedAt, prev.updated_at)));
    if (!forceReindex && prev && sameModification && pm.chunker === CHUNKER_VERSION && sameProfile)
      return 'unchanged';
    let doc;
    try {
      doc = await fetchDocument(item);
    } catch (e) {
      return skip(item, e.reason || (e.toolError ? 'tool_error' : 'fetch_failed'), e.message);
    }
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!doc || !doc.text || !String(doc.text).trim())
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      return skip(item, (doc && doc.skipReason) || 'empty');
    if (doc.text.length > maxTextChars) return skip(item, 'extracted_over_size');
    const contentHash = computeContentHash(doc.text);
    if (
      !forceReindex &&
      prev &&
      pm.content_hash === contentHash &&
      pm.chunker === CHUNKER_VERSION &&
      sameProfile
    )
      return 'unchanged';
    const title = doc.title || item.title || item.name;
    const chunks = chunkDocument(doc.pages ? { pages: doc.pages } : doc.text, { title, maxTokens });
    if (chunks.length === 0) return skip(item, 'too_short');
    if (chunks.length > maxDocChunks)
      return skip(item, 'too_long', `${chunks.length} chunks > RAG_MAX_DOC_CHUNKS ${maxDocChunks}`);
    try {
      await rag.ingest(
        ragUrl,
        {
          name: item.name || item.key,
          source,
          collection,
          chunks,
          contentHash,
          chunker: CHUNKER_VERSION,
          title,
          url: item.url,
          modifiedAt: item.modifiedAt,
          acl: item.acl || { visibility: 'tenant' },
          extra: {
            connector: name,
            modified_time: item.modifiedAt || null,
            format: doc.format || null,
            ...(item.meta || {}),
          },
        },
        { fetchImpl: timed },
      );
      return 'indexed';
    } catch (e) {
      return skip(item, 'ingest_failed', e.message);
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
  let reconciled = 0,
    reconcileFailed = 0,
    reconcileWouldRemove = 0;
  // listing.completeEmpty: the source proved a complete listing that legitimately holds no
  // documents (every thread deleted), so an empty live set may still reconcile.
  const emptyOk = live.size > 0 || listing.completeEmpty === true;
  if (allowReconcile && indexedDocs && !listing.truncated && emptyOk && !listing.partial) {
    // A source may name rows it could not re-list but must keep (SharePoint: a site Graph no longer finds).
    if (typeof listing.keep === 'function')
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      for (const d of indexedDocs) if (d && d.source && listing.keep(d)) live.add(d.source);
    const candidates = reconcileScope
      ? indexedDocs.filter(
          (d) => d && typeof d.source === 'string' && d.source.startsWith(reconcileScope),
        )
      : indexedDocs;
    const orphans = rag.computeOrphans(candidates, live, collection);
    if (reconcileDryRun) {
      reconcileWouldRemove = orphans.length;
      log(`${name}: reconcile dry-run would remove ${reconcileWouldRemove} row(s)`);
    } else {
      for (const id of orphans) {
        try {
          await rag.deleteDocument(ragUrl, id, { fetchImpl: timed });
          reconciled++;
        } catch (e) {
          reconcileFailed++;
          log(`${name}: reconcile delete ${id} failed: ${e.message}`);
        }
      }
    }
  } else if (allowReconcile) {
    log(
      `${name}: reconcile skipped (${!indexedDocs ? 'no listing' : listing.truncated ? 'listing truncated' : listing.partial ? 'listing partial' : 'empty listing'})`,
    );
  }
  // A scheduled full crawl must not advance last_ok_at when it could not read the
  // existing index, ingest a document, or remove an orphan. Deliberately scoped
  // nonreconciling probes can still report their partial coverage without failing.
  const readFailed = Boolean(reasons.tool_error || reasons.fetch_failed || reasons.download_format);
  const incomplete =
    (allowReconcile || requireComplete) &&
    (!indexedDocs ||
      listing.truncated ||
      listing.partial ||
      readFailed ||
      Boolean(reasons.ingest_failed) ||
      reconcileFailed > 0);
  const error = !indexedDocs
    ? 'index listing failed'
    : listing.truncated
      ? 'listing truncated'
      : listing.partial
        ? 'listing partial'
        : readFailed
          ? 'document read failed'
          : reasons.ingest_failed
            ? 'ingest failed'
            : reconcileFailed
              ? 'reconcile failed'
              : null;
  return {
    source: name,
    indexed,
    skipped,
    unchanged,
    reconciled,
    total: items.length,
    skip_reasons: reasons,
    truncated: Boolean(listing.truncated),
    partial: Boolean(listing.partial),
    ...(reconcileFailed ? { reconcile_failed: reconcileFailed } : {}),
    ...(reconcileDryRun && allowReconcile ? { reconcile_dry_run: reconcileWouldRemove } : {}),
    ...(incomplete ? { error } : {}),
  };
}

module.exports = { sensitiveNameRe, excludePathRe, DEFAULT_SENSITIVE_NAME, runConnector };
