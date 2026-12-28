// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Client of the parse sidecar (services/parse, plan RG12 / v0.3 RP-D7). When PARSE_URL is set
// (the chart sets http://127.0.0.1:8200 when indexer.parse.enabled), PDF, office and image files
// are converted by Docling (layout, tables, OCR for scanned pages) instead of the in-image
// pdf-parse / mammoth extractors, which stay as the fallback when the sidecar fails on a PDF or
// DOCX except when its extracted text exceeds the cap. The sidecar answers
// {markdown, pages: [{page, markdown}], ...} or {reason} from the skip
// taxonomy; `empty` after OCR is reported here as ocr_empty.
//
// Env: PARSE_URL, PARSE_TIMEOUT_MS (180000), PARSE_READY_TIMEOUT_MS (180000),
//      PARSE_MAX_IMAGE_BYTES (4 MiB), PARSE_MAX_BYTES (20 MiB).
//
// Memory guard (2026-09-28, Brightwire Drive crawl): Docling's OCR of large design PNGs drove the sidecar to 3.7 GiB and
// the node evicted the whole job pod. Images over PARSE_MAX_IMAGE_BYTES are skipped (reason over_size) without reaching
// the sidecar; a PDF/DOCX over PARSE_MAX_BYTES skips the sidecar (reason parse_size) so toDocument falls back to the
// in-image extractor. A sidecar that restarted mid-run (connection refused) is awaited again and the call retried once.
const path = require('node:path');
const { withTimeout } = require('./fetchTimeout');

const PARSE_EXT = new Set([
  '.pdf',
  '.docx',
  '.pptx',
  '.xlsx',
  '.png',
  '.jpg',
  '.jpeg',
  '.tif',
  '.tiff',
]);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.bmp', '.webp']);
const MIB = 1024 * 1024;

function limits(env = process.env) {
  return {
    image: Number(env.PARSE_MAX_IMAGE_BYTES) > 0 ? Number(env.PARSE_MAX_IMAGE_BYTES) : 4 * MIB,
    any: Number(env.PARSE_MAX_BYTES) > 0 ? Number(env.PARSE_MAX_BYTES) : 20 * MIB,
  };
}

/** Why a file of `size` bytes must not reach the sidecar, or null. Images are skipped; other types fall back. */
function oversize(name, size, env = process.env) {
  if (!(Number(size) > 0)) return null;
  const lim = limits(env);
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_EXT.has(ext) && size > lim.image)
    return {
      reason: 'over_size',
      detail: `image ${size} bytes > PARSE_MAX_IMAGE_BYTES ${lim.image}`,
    };
  if (size > lim.any)
    return { reason: 'parse_size', detail: `${size} bytes > PARSE_MAX_BYTES ${lim.any}` };
  return null;
}

function isConnectionError(e) {
  const msg = `${
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    e && e.message
  } ${
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    e && e.cause && (e.cause.code || e.cause.message)
  }`;
  return (
    /ECONNREFUSED|ECONNRESET|socket hang up|fetch failed|other side closed/i.test(msg) &&
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    !(e && e.reason)
  );
}

function parseUrl(env = process.env) {
  return String(env.PARSE_URL || '').replace(/\/+$/, '');
}

function handles(name, env = process.env) {
  return Boolean(parseUrl(env)) && PARSE_EXT.has(path.extname(name).toLowerCase());
}

let readyPromise = null;
async function waitReady(base, fetchImpl, env) {
  if (!readyPromise) {
    readyPromise = (async () => {
      const deadline = Date.now() + (Number(env.PARSE_READY_TIMEOUT_MS) || 180000);
      let last = '';
      while (Date.now() < deadline) {
        try {
          const r = await fetchImpl(`${base}/healthz`);
          if (r.ok && (await r.json()).ok) return true;
          last = `HTTP ${r.status}`;
        } catch (e) {
          last = e.message;
        }
        await new Promise((res) => setTimeout(res, 1000));
      }
      throw Object.assign(new Error(`parse sidecar not ready (${last})`), {
        reason: 'parse_unavailable',
      });
    })();
    readyPromise.catch(() => {
      readyPromise = null;
    });
  }
  return readyPromise;
}

async function parseDocument(name, buf, { env = process.env, fetchImpl = fetch } = {}) {
  const base = parseUrl(env);
  const timed = withTimeout(fetchImpl, Math.max(10000, Number(env.PARSE_TIMEOUT_MS) || 180000));
  const big = oversize(name, buf.length, env);
  if (big)
    throw Object.assign(new Error(`parse ${path.basename(name)}: ${big.reason} (${big.detail})`), {
      reason: big.reason,
    });
  await waitReady(base, fetchImpl, env);
  // HTTP header values cannot carry arbitrary Unicode or control characters.
  // Only the sidecar's transport filename is sanitized; extension and the
  // original ingestion name/title/citation remain intact.
  const convert = async () => {
    try {
      return await timed(`${base}/convert`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Name': path.basename(name).replace(/[^\x20-\x7e]/g, '_'),
        },
        body: buf,
      });
    } catch (e) {
      // A document that exceeds the bounded local conversion time is a visible
      // extraction skip. It is not a failed SharePoint/Drive download.
      if (/^request timeout after \d+ms$/.test(String(e.message || ''))) e.reason = 'parse_timeout';
      throw e;
    }
  };
  let res;
  try {
    res = await convert();
  } catch (e) {
    if (!isConnectionError(e)) throw e;
    // The sidecar restarted (OOM inside its limit, probe restart): wait until it answers again, then retry once.
    readyPromise = null;
    await waitReady(base, fetchImpl, env);
    res = await convert();
  }
  let body = {};
  try {
    body = await res.json();
  } catch {
    /* non-JSON error */
  }
  if (!res.ok) {
    const reason =
      body.reason === 'empty' ? 'ocr_empty' : body.reason || `parse_http_${res.status}`;
    throw Object.assign(
      new Error(
        `parse ${path.basename(name)}: ${reason}${body.detail ? ` (${String(body.detail).slice(0, 160)})` : ''}`,
      ),
      { reason },
    );
  }
  let pages =
    Array.isArray(body.pages) && body.pages.length > 1
      ? body.pages.map((p) => ({ page: Number(p.page), text: String(p.markdown || '') }))
      : null;
  // A one-page PDF or image still cites page 1.
  if (!pages && Number(body.page_count) === 1 && /\.(pdf|png|jpe?g|tiff?)$/i.test(name))
    pages = [{ page: 1, text: String(body.markdown || '') }];
  return {
    text: String(body.markdown || ''),
    pages,
    method: body.method,
    tables: body.tables,
    pageCount: body.page_count,
    status: body.status,
  };
}

function _resetForTests() {
  readyPromise = null;
}

module.exports = { parseDocument, handles, oversize, PARSE_EXT, IMAGE_EXT, _resetForTests };
