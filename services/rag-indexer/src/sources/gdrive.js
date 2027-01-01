// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
const parse = require('../parse');
// Google Drive through the governed mcp-gdrive server (folder allowlist enforced by the server;
// the service account key stays there, PRD 15).
//
// Crawl: gdrive_status names the allowlisted folders; each is walked breadth-first with
// gdrive_list_folder (JSON items {id, name, mimeType, isFolder, modifiedTime, webViewLink, size})
// up to GDRIVE_MAX_DEPTH / GDRIVE_MAX_FILES. Google Docs and text files are read with
// gdrive_get_doc (Docs exported as text by the server). Binary files (PDF, DOCX, PPTX, XLSX) are
// read with gdrive_download_file when the server offers it, and skipped with reason
// binary_not_exported until then. Document `gdrive://<fileId>`, collection `drive`,
// url = webViewLink; modifiedTime short-circuits unchanged files without a read.
//
// Env: GDRIVE_MAX_DEPTH (8), GDRIVE_MAX_FILES (2000), GDRIVE_COLLECTION (drive), GDRIVE_SERVER (gdrive),
//      GDRIVE_INDEX_IMAGES (false: images are skipped as image_skipped),
//      GDRIVE_FULL_AUDIENCE_APPROVED (unset: warn and continue; true: approved; false: refuse)
const { GovernedMcp } = require('../mcp');
const { runConnector } = require('./connector');
const { isIndexable, toDocument } = require('../extractors/text');

const GOOGLE_TEXT = new Set(['application/vnd.google-apps.document']);
const GOOGLE_BINARY = new Set([
  'application/vnd.google-apps.spreadsheet',
  'application/vnd.google-apps.presentation',
]);
const FOLDER = 'application/vnd.google-apps.folder';
const AUDIENCE_WARNING = 'Drive audience not approved';

// Staged full-audience approval: unset warns, true proceeds, false refuses.
// A later release will treat unset as refuse. Check before any provider call.
function audienceApproval(env) {
  const raw = env.GDRIVE_FULL_AUDIENCE_APPROVED;
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'unset';
  const value = String(raw).trim();
  if (value === 'true') return 'approved';
  if (value === 'false') return 'refused';
  throw new Error('GDRIVE_FULL_AUDIENCE_APPROVED must be true, false, or unset');
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function itemsOf(v) {
  if (Array.isArray(v)) return v;
  if (v && Array.isArray(v.items)) return v.items;
  if (v && Array.isArray(v.files)) return v.files;
  return [];
}

function folderIdsOf(status) {
  const s = status || {};
  const cand =
    s.folderIds || s.folders || s.allowlist || s.folderAllowlist || s.allowedFolders || [];
  return (
    (Array.isArray(cand) ? cand : String(cand).split(','))
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      .map((f) => (typeof f === 'string' ? f : f && f.id))
      .filter(Boolean)
  );
}

// Reads only: transient transport/provider failures can be retried without repeating a write.
async function readTool(
  client,
  server,
  name,
  args,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.callText(server, name, args);
    } catch (e) {
      const transient =
        [408, 429, 500, 502, 503, 504].includes(e.status) ||
        (e.toolError && /\bHTTP (?:408|429|500|502|503|504)\b/.test(e.message)) ||
        /(?:fetch failed|empty reply|request timeout after \d+ms)$/i.test(e.message);
      if (!transient || attempt >= 4) throw e;
      await sleep(500 * 2 ** attempt);
    }
  }
}

async function run({
  ragUrl,
  log = () => {},
  env = process.env,
  mcp,
  fetchImpl = fetch,
  sleep,
} = {}) {
  const approval = audienceApproval(env);
  if (approval === 'refused')
    throw new Error('Drive needs full-audience approval before shared-corpus ingestion');
  if (approval === 'unset') {
    log(
      JSON.stringify({
        type: 'gdrive.audience',
        level: 'warn',
        warning: AUDIENCE_WARNING,
      }),
    );
  }
  const client = mcp || GovernedMcp.fromEnv(env, { fetchImpl });
  const server = env.GDRIVE_SERVER || 'gdrive';
  const collection = env.GDRIVE_COLLECTION || 'drive';
  const maxBytes = Math.max(1024, Number(env.GDRIVE_MAX_BYTES) || 25 * 1024 * 1024);
  const read = (name, args) => readTool(client, server, name, args, sleep);
  const maxDepth = Math.max(0, Number(env.GDRIVE_MAX_DEPTH) || 8);
  const maxFiles = Math.max(1, Number(env.GDRIVE_MAX_FILES) || 2000);
  const tools = await client.listTools(server);
  const canDownload = tools.has('gdrive_download_file');
  const listTool = tools.get('gdrive_list_folder');
  const canPage = Boolean(
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    listTool &&
      listTool.inputSchema &&
      listTool.inputSchema.properties &&
      listTool.inputSchema.properties.pageToken,
  );

  const listItems = async () => {
    const status = parseJson(await read('gdrive_status', {}));
    if (!status || status.configured === false)
      throw new Error(
        `gdrive not configured for this tenant${
          // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
          status && status.reason ? ` (${status.reason})` : ''
        }`,
      );
    const roots = folderIdsOf(status);
    if (!roots.length) throw new Error('gdrive_status lists no allowlisted folder');
    const items = [];
    let truncated = false;
    let partial = false;
    const seen = new Set();
    const queue = roots.map((id) => ({ id, depth: 0, path: '' }));
    while (queue.length && items.length < maxFiles) {
      const { id, depth, path } = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      let entries = [];
      try {
        let pageToken;
        do {
          const page = parseJson(
            await read('gdrive_list_folder', { folderId: id, ...(pageToken ? { pageToken } : {}) }),
          );
          if (
            !page ||
            !(Array.isArray(page) || Array.isArray(page.items) || Array.isArray(page.files))
          ) {
            throw new Error('invalid folder listing');
          }
          entries.push(...itemsOf(page));
          pageToken = page.nextPageToken || null;
          if (pageToken && !canPage) {
            truncated = true;
            break;
          }
          if (page.truncated) truncated = true;
        } while (pageToken);
        if (entries.length > maxFiles - items.length) {
          entries = entries.slice(0, maxFiles - items.length);
          truncated = true;
        }
      } catch (e) {
        partial = true;
        log(`gdrive: list ${path || id}: ${e.message}`);
        continue;
      }
      for (const f of entries) {
        if (f.isFolder || f.mimeType === FOLDER) {
          if (depth < maxDepth)
            queue.push({ id: f.id, depth: depth + 1, path: `${path}/${f.name}` });
          else truncated = true;
          continue;
        }
        const googleDoc = GOOGLE_TEXT.has(f.mimeType);
        if (!googleDoc && !GOOGLE_BINARY.has(f.mimeType) && !isIndexable(f.name, env)) continue;
        if (items.length >= maxFiles) {
          truncated = true;
          break;
        }
        items.push({
          key: f.id,
          name: `${path}/${f.name}`.replace(/^\//, ''),
          title: f.name,
          url: f.webViewLink,
          modifiedAt: f.modifiedTime,
          meta: {
            mime: f.mimeType,
            size: f.size != null ? Number(f.size) : null,
            google_doc: googleDoc,
          },
        });
      }
    }
    return { items, truncated: truncated || queue.length > 0, partial };
  };

  const binaryExt = /\.(pdf|docx|pptx|xlsx|png|jpe?g|tiff?|bmp|webp)$/i;
  const result = await runConnector({
    name: 'gdrive',
    collection,
    ragUrl,
    env,
    log,
    fetchImpl,
    listItems,
    fetchDocument: async (item) => {
      const nativeBinary = GOOGLE_BINARY.has(item.meta.mime);
      if (!item.meta.google_doc && (nativeBinary || binaryExt.test(item.title))) {
        if (!canDownload) return { text: '', skipReason: 'binary_not_exported' };
        // Images are not indexed from Drive unless GDRIVE_INDEX_IMAGES=true (2026-09-28, Brightwire): design assets
        // OCR to nothing (36 of 36 ocr_empty in one crawl), cost minutes each and drove the parse sidecar into OOM.
        // Scanned documents arrive as PDFs and are still parsed.
        if (
          parse.IMAGE_EXT.has(require('node:path').extname(item.title).toLowerCase()) &&
          !/^(1|true|yes|on)$/i.test(String(env.GDRIVE_INDEX_IMAGES || ''))
        ) {
          return { text: '', skipReason: 'image_skipped' };
        }
        // Skip an oversized image before downloading it (the listing carries the size).
        const big = parse.handles(item.title, env)
          ? parse.oversize(item.title, item.meta.size, env)
          : null;
        if (big && big.reason === 'over_size') return { text: '', skipReason: 'over_size' };
        if (!nativeBinary && item.meta.size > maxBytes)
          return { text: '', skipReason: 'over_size' };
        let r;
        try {
          r = parseJson(await read('gdrive_download_file', { fileId: item.key })) || {};
        } catch (e) {
          // The governed server is authoritative for its own byte cap, including exports
          // whose actual download size is not available in the source metadata.
          if (
            e.toolError &&
            /(?:downloaded )?file size \d+ exceeds GDRIVE_MAX_DOWNLOAD_BYTES \(\d+\)/.test(
              e.message,
            )
          ) {
            return { text: '', skipReason: 'over_size' };
          }
          throw e;
        }
        if (!r.base64) return { text: '', skipReason: 'binary_not_exported' };
        const exportExt = nativeBinary
          ? item.meta.mime.endsWith('.spreadsheet')
            ? '.xlsx'
            : '.pptx'
          : '';
        return toDocument(r.name || item.title + exportExt, Buffer.from(r.base64, 'base64'), {
          env,
          fetchImpl,
        });
      }
      const r = parseJson(await read('gdrive_get_doc', { fileId: item.key })) || {};
      if (!r.text)
        return { text: '', skipReason: r.textSource === 'none' ? 'binary_not_exported' : 'empty' };
      const name = item.meta.google_doc ? `${item.title}.md` : item.title;
      return toDocument(name, Buffer.from(r.text, 'utf8'), { env, fetchImpl });
    },
  });
  if (approval === 'unset') return { ...result, warning: AUDIENCE_WARNING };
  return result;
}

module.exports = { run, folderIdsOf, itemsOf, readTool, audienceApproval };
