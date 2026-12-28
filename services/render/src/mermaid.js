// Mermaid -> SVG/PNG (fleet-rendering PRD F1, F3, F4, N1). One Chromium process per pod, a fresh browser context per
// render (closed afterwards: no cookies, cache or storage outlive a render), no network: the pod has no egress, and
// Chromium itself resolves every host to NOTFOUND and proxies to a dead port. mermaid-cli serves its own bundles to
// the page through request interception, so nothing is fetched.
//
// Flow per render: mermaid-cli renders the SVG (securityLevel strict) -> the SVG is loaded into a second page of the
// same context with JavaScript off and every non-data request aborted -> sanitised in place (svgsafe.js) ->
// measured (svgmeasure.js) -> checked (geometry.js) -> rasterised from the sanitised DOM (artifact PNG at the asked
// scale, plus a preview no longer than 1200 px for the calling agent's visual check).

import { RenderError } from './errors.js';
import { diagramChecks, summarize } from './geometry.js';
import { MEASURE_IN_PAGE } from './svgmeasure.js';
import { assertSvgSafe, SANITIZE_IN_PAGE } from './svgsafe.js';
import { PLATFORM_FONT } from './validate.js';

export const PREVIEW_EDGE = 1200;
const RASTER_EDGE_LIMIT = 16_000;

export const CHROMIUM_ARGS = Object.freeze([
  // Autopilot grants no user namespaces; the container boundary is the isolation (services/browser-image README).
  '--no-sandbox',
  // Cloud Run rejects a volume at /dev/shm, and its default /dev/shm is too small for Chromium.
  // The memory-backed /tmp (512Mi on Cloud Run, emptyDir in the pod) holds the shared-memory files instead.
  '--disable-dev-shm-usage',
  '--host-resolver-rules=MAP * ~NOTFOUND',
  '--proxy-server=http://127.0.0.1:9',
  '--proxy-bypass-list=<-loopback>',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--disable-sync',
  '--no-first-run',
  '--no-default-browser-check',
  '--metrics-recording-only',
  '--mute-audio',
  '--font-render-hinting=none',
]);

/** Shared Chromium with per-render contexts. A browser is retired after `maxUses` renders or any crash/timeout. */
export class BrowserHost {
  constructor({ launch, executablePath, maxUses = 200, args = CHROMIUM_ARGS } = {}) {
    if (typeof launch !== 'function')
      throw new Error('BrowserHost needs a launch function (puppeteer.launch)');
    this.launch = launch;
    this.executablePath = executablePath;
    this.maxUses = maxUses;
    this.args = args;
    this.current = null;
    this.starting = null;
  }

  async acquire() {
    const usable =
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      this.current &&
      this.current.browser.connected &&
      !this.current.retired &&
      this.current.uses < this.maxUses;
    if (!usable) {
      if (this.current) this.retire(this.current);
      if (!this.starting) {
        this.starting = this.launch({
          executablePath: this.executablePath,
          headless: true,
          args: [...this.args],
          pipe: true,
        })
          .then((browser) => {
            this.current = { browser, uses: 0, active: 0, retired: false };
            return this.current;
          })
          .finally(() => {
            this.starting = null;
          });
      }
      await this.starting;
    }
    const slot = this.current;
    slot.uses += 1;
    slot.active += 1;
    return slot;
  }

  release(slot) {
    slot.active -= 1;
    if (slot.retired && slot.active <= 0) slot.browser.close().catch(() => {});
  }

  retire(slot) {
    if (!slot || slot.retired) return;
    slot.retired = true;
    if (this.current === slot) this.current = null;
    if (slot.active <= 0) slot.browser.close().catch(() => {});
  }

  /** Run fn with a fresh, isolated browser context that is closed afterwards whatever happens. */
  async withContext(fn) {
    const slot = await this.acquire();
    let context = null;
    try {
      context = await slot.browser.createBrowserContext();
      return await fn(context, () => this.retire(slot));
    } catch (err) {
      if (!slot.browser.connected) this.retire(slot);
      throw err;
    } finally {
      if (context) await context.close().catch(() => {});
      this.release(slot);
    }
  }

  async version() {
    const slot = await this.acquire();
    try {
      return await slot.browser.version();
    } finally {
      this.release(slot);
    }
  }

  async close() {
    if (this.current) await this.current.browser.close().catch(() => {});
    this.current = null;
  }
}

export function mermaidConfig(req) {
  const fit = { useMaxWidth: false };
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: req.theme === 'brand' ? 'base' : req.theme,
    themeVariables: { fontFamily: PLATFORM_FONT, ...req.themeVariables },
    layout: req.layout,
    maxTextSize: 65_536,
    maxEdges: 500,
    flowchart: fit,
    sequence: fit,
    class: fit,
    state: fit,
    er: fit,
    gantt: fit,
    journey: fit,
    pie: fit,
    mindmap: fit,
    timeline: fit,
    gitGraph: fit,
    quadrantChart: fit,
    requirement: fit,
    c4: fit,
    sankey: fit,
    xyChart: fit,
    block: fit,
    architecture: fit,
    packet: fit,
  };
}

const PARSE_RE =
  /(parse error|lexical error|no diagram type detected|unknowndiagram|syntax error|diagram .* not found|maximum text size|edge limit|too many edges)/i;

/** A mermaid error as a typed refusal: the first lines of the message only, no stack and no file paths. */
export function mermaidError(err) {
  const message = String(err?.message || err || 'render failed');
  if (!PARSE_RE.test(message))
    return new RenderError(
      502,
      'engine_unavailable',
      'diagram engine failed; retry once, then report it',
    );
  const lines = [];
  for (const line of message.split('\n')) {
    if (/^\s*at\s|https?:\/\/|file:\/\/|^\s*Parser\./.test(line)) break;
    lines.push(line.replace(/^Error:\s*/, ''));
  }
  return new RenderError(
    422,
    'parse_error',
    lines.join('\n').trim().slice(0, 600) || 'Mermaid parse error',
  );
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new RenderError(504, 'timeout', `render exceeded ${Math.round(ms / 1000)} s`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const blockNetwork = (request) => {
  const url = request.url();
  if (url.startsWith('data:') || url === 'about:blank') request.continue();
  else request.abort('blockedbyclient');
};

export class MermaidEngine {
  /** renderMermaid is @mermaid-js/mermaid-cli's export; injected so tests can run without a browser. */
  constructor({
    host,
    renderMermaid,
    timeoutMs = 30_000,
    previewEdge = PREVIEW_EDGE,
    versions = {},
  }) {
    this.host = host;
    this.renderMermaid = renderMermaid;
    this.timeoutMs = timeoutMs;
    this.previewEdge = previewEdge;
    this.versions = versions;
  }

  async render(req) {
    return this.host.withContext((context, retire) =>
      withTimeout(this.#render(context, req), this.timeoutMs, retire),
    );
  }

  async #render(context, req) {
    let data;
    try {
      ({ data } = await this.renderMermaid(context, req.source, 'svg', {
        mermaidConfig: mermaidConfig(req),
        backgroundColor: req.background,
        viewport: { width: 1600, height: 1200, deviceScaleFactor: 1 },
        fontEmbed: true,
      }));
    } catch (err) {
      throw mermaidError(err);
    }
    const page = await context.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', blockNetwork);
    const raw = Buffer.from(data).toString('utf8');
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent}body>svg{display:block}</style></head><body>${raw}</body></html>`,
      { waitUntil: 'load' },
    );
    const svg = assertSvgSafe(
      await page.evaluate(`(${SANITIZE_IN_PAGE})(document.querySelector('body > svg'))`),
    );
    const measured = await page.evaluate(
      `(${MEASURE_IN_PAGE})(document.querySelector('body > svg'))`,
    );
    const checks = diagramChecks(measured, req);
    const w = Math.max(1, Math.ceil(measured.canvas.w));
    const h = Math.max(1, Math.ceil(measured.canvas.h));
    if (w * req.scale > RASTER_EDGE_LIMIT || h * req.scale > RASTER_EDGE_LIMIT) {
      throw new RenderError(422, 'canvas_too_large', `diagram is ${w}x${h}px; split it`, {
        checks,
      });
    }
    const handle = await page.$('body > svg');
    const shot = async (dpr) => {
      await page.setViewport({ width: w, height: h, deviceScaleFactor: dpr });
      return Buffer.from(
        await handle.screenshot({ type: 'png', omitBackground: req.background === 'transparent' }),
      );
    };
    const previewScale = Math.min(req.scale, this.previewEdge / Math.max(w, h));
    const png = req.format === 'png' ? await shot(req.scale) : null;
    const preview = png && previewScale === req.scale ? png : await shot(previewScale);
    const artifact =
      req.format === 'svg'
        ? { mimeType: 'image/svg+xml', data: Buffer.from(svg, 'utf8'), width: w, height: h }
        : {
            mimeType: 'image/png',
            data: png,
            width: Math.round(w * req.scale),
            height: Math.round(h * req.scale),
          };
    return {
      artifact,
      preview: {
        mimeType: 'image/png',
        data: preview,
        width: Math.round(w * previewScale),
        height: Math.round(h * previewScale),
      },
      checks,
      summary: { ...summarize(checks), nodes: measured.nodes.length, edges: measured.edges.length },
      engine: this.versions,
    };
  }
}
