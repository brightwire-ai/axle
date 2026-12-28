// HTML -> PDF through the pinned Gotenberg 8 container in the same pod (fleet-rendering PRD F1, N1), plus PDF -> PNG
// page previews (poppler pdftoppm, longest side <= 1200 px, the sharepoint_get_doc strip behaviour) so the calling
// agent can look at the pages.
//
// Inputs must be self-contained: every fetchable reference (src, srcset, poster, <link href>, SVG <image>/<use>
// href, object data, CSS url() and @import, meta refresh) must be a data: URL or a #fragment. Anything else is
// refused with 422 external_reference before Gotenberg sees the document; nothing is ever fetched or stripped
// silently. Navigational links (<a href>) stay: a PDF link annotation fetches nothing. Gotenberg runs with page
// JavaScript off and a file:///tmp-only allow list, and the pod has no egress, as further layers.

import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { RenderError } from './errors.js';
import { PAPER_INCHES } from './validate.js';

const run = promisify(execFile);
export const PDF_MAX_BYTES = 25 * 1024 * 1024;

const FETCH_ATTRS = new Set([
  'src',
  'srcset',
  'poster',
  'data',
  'background',
  'lowsrc',
  'dynsrc',
  'longdesc',
  'manifest',
  'codebase',
  'archive',
  'srcdoc',
  'action',
  'formaction',
  'ping',
  'icon',
]);
const HREF_FETCH_TAGS = new Set([
  'link',
  'base',
  'image',
  'use',
  'feimage',
  'script',
  'pattern',
  'textpath',
  'mpath',
  'tref',
  'filter',
  'lineargradient',
  'radialgradient',
  'cursor',
  'font-face-uri',
  'altglyph',
  'color-profile',
]);
const SELF_CONTAINED = /^\s*(?:data:|#)/i;
const TAG_RE = /<([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR_RE = /([^\s"'<>/=]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

// HTML srcset grammar: a candidate URL is a run of non-whitespace (so a data: URL keeps its comma), then
// optional descriptors up to the next comma.
function srcsetUrls(value) {
  const urls = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i])) i += 1;
    const start = i;
    while (i < value.length && !/\s/.test(value[i])) i += 1;
    let url = value.slice(start, i);
    const trailing = url.match(/,+$/);
    if (trailing) url = url.slice(0, -trailing[0].length);
    else while (i < value.length && value[i] !== ',') i += 1;
    if (url) urls.push(url);
  }
  return urls;
}

const clip = (s) => (s.length > 120 ? `${s.slice(0, 117)}...` : s);

/** Every fetchable reference that is not data: or #fragment, at most `limit` of them. Empty = self-contained. */
export function externalReferences(html, limit = 10) {
  const out = [];
  const add = (what) => {
    if (out.length < limit && !out.includes(what)) out.push(what);
  };
  for (const tag of html.matchAll(TAG_RE)) {
    const name = tag[1].toLowerCase();
    for (const attr of tag[2].matchAll(ATTR_RE)) {
      const key = attr[1].toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4];
      if (value === undefined) continue;
      if (key === 'srcdoc') {
        add(`<${name} srcdoc>`);
        continue;
      }
      if (name === 'meta' && key === 'http-equiv' && /refresh/i.test(value)) {
        add('<meta http-equiv=refresh>');
        continue;
      }
      const fetches =
        FETCH_ATTRS.has(key) ||
        ((key === 'href' || key === 'xlink:href') && HREF_FETCH_TAGS.has(name));
      if (!fetches) continue;
      if (key === 'srcset') {
        if (srcsetUrls(value).some((u) => !SELF_CONTAINED.test(u)))
          add(`<${name} srcset="${clip(value)}">`);
        continue;
      }
      if (!SELF_CONTAINED.test(value)) add(`<${name} ${key}="${clip(value)}">`);
    }
  }
  if (/@import\b/i.test(html)) add('CSS @import');
  for (const m of html.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)) {
    if (!SELF_CONTAINED.test(m[2])) add(`CSS url(${clip(m[2])})`);
  }
  return out;
}

export function assertSelfContained(html) {
  const refs = externalReferences(html);
  if (refs.length) {
    throw new RenderError(
      422,
      'external_reference',
      'html must be self-contained: inline every image, font and stylesheet as data: URLs (nothing is fetched)',
      { references: refs },
    );
  }
}

/** Gotenberg form fields for one conversion (Chromium route). */
export function gotenbergFields(req) {
  const [w, h] = PAPER_INCHES[req.paper];
  return {
    paperWidth: String(w),
    paperHeight: String(h),
    marginTop: String(req.margins.top),
    marginRight: String(req.margins.right),
    marginBottom: String(req.margins.bottom),
    marginLeft: String(req.margins.left),
    landscape: String(req.landscape),
    printBackground: String(req.printBackground),
    preferCssPageSize: String(req.preferCssPageSize),
    scale: String(req.scale),
    emulatedMediaType: 'print',
    skipNetworkIdleEvent: 'true',
  };
}

export class GotenbergClient {
  constructor({
    url = 'http://127.0.0.1:3000',
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 60_000,
  } = {}) {
    this.url = url.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async convert(req, { traceId = '' } = {}) {
    const form = new FormData();
    form.append('files', new Blob([req.html], { type: 'text/html' }), 'index.html');
    for (const [k, v] of Object.entries(gotenbergFields(req))) form.append(k, v);
    let res;
    try {
      res = await this.fetch(`${this.url}/forms/chromium/convert/html`, {
        method: 'POST',
        body: form,
        headers: traceId ? { 'Gotenberg-Trace': traceId } : {},
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError')
        throw new RenderError(
          504,
          'timeout',
          `PDF render exceeded ${Math.round(this.timeoutMs / 1000)} s`,
        );
      throw new RenderError(503, 'engine_unavailable', 'PDF engine unreachable');
    }
    if (res.status === 503 || res.status === 429)
      throw new RenderError(503, 'busy', 'PDF engine is busy; retry shortly');
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      if (res.status === 400)
        throw new RenderError(422, 'invalid_request', `PDF engine refused the document: ${text}`);
      throw new RenderError(502, 'engine_unavailable', `PDF engine failed (${res.status})`);
    }
    const pdf = Buffer.from(await res.arrayBuffer());
    if (pdf.length > PDF_MAX_BYTES)
      throw new RenderError(422, 'too_large', `PDF exceeds ${PDF_MAX_BYTES} bytes`);
    if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-')
      throw new RenderError(
        502,
        'engine_unavailable',
        'PDF engine returned something that is not a PDF',
      );
    return pdf;
  }

  async health() {
    try {
      const res = await this.fetch(`${this.url}/health`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async version() {
    try {
      const res = await this.fetch(`${this.url}/version`, { signal: AbortSignal.timeout(3000) });
      return res.ok ? (await res.text()).trim().slice(0, 40) : '';
    } catch {
      return '';
    }
  }
}

export function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(12) !== 0x49484452) return { width: 0, height: 0 };
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Page count and the first `pages` pages as PNG (longest side `edge` px). */
export async function pdfPreviews(
  pdf,
  { pages = 3, edge = 1200, timeoutMs = 30_000, exec = run, dir = tmpdir() } = {},
) {
  const work = await mkdtemp(join(dir, 'render-pdf-'));
  try {
    const file = join(work, 'in.pdf');
    await writeFile(file, pdf, { mode: 0o600 });
    const info = await exec('pdfinfo', [file], { timeout: timeoutMs });
    const count = Number(/^Pages:\s+(\d+)/m.exec(String(info.stdout))?.[1] || 0);
    const n = Math.min(pages, count);
    if (n < 1) return { pages: count, previews: [] };
    await exec(
      'pdftoppm',
      ['-png', '-f', '1', '-l', String(n), '-scale-to', String(edge), file, join(work, 'p')],
      { timeout: timeoutMs },
    );
    const files = (await readdir(work))
      .filter((f) => /^p-\d+\.png$/.test(f))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    const previews = [];
    for (const f of files) {
      const data = await readFile(join(work, f));
      previews.push({
        page: Number(f.match(/\d+/)[0]),
        mimeType: 'image/png',
        data,
        ...pngSize(data),
      });
    }
    return { pages: count, previews };
  } catch (err) {
    if (err instanceof RenderError) throw err;
    throw new RenderError(502, 'engine_unavailable', 'PDF preview failed');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export class HtmlEngine {
  constructor({ gotenberg, previews = pdfPreviews, previewTimeoutMs = 30_000 }) {
    this.gotenberg = gotenberg;
    this.previews = previews;
    this.previewTimeoutMs = previewTimeoutMs;
    this.versionCache = null;
  }

  async render(req, { traceId = '' } = {}) {
    assertSelfContained(req.html);
    const pdf = await this.gotenberg.convert(req, { traceId });
    const { pages, previews } = await this.previews(pdf, {
      pages: req.previews,
      timeoutMs: this.previewTimeoutMs,
    });
    if (this.versionCache === null) this.versionCache = await this.gotenberg.version();
    return {
      artifact: { mimeType: 'application/pdf', data: pdf, pages },
      previews,
      engine: { gotenberg: this.versionCache },
    };
  }
}
