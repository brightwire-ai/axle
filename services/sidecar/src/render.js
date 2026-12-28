// render.js — screenshot a page with the pod's browser sidecar over the Chrome DevTools Protocol.
//
// The browser container (services/browser-image) listens on 127.0.0.1:<cdpPort> inside the gateway pod,
// so only this pod can drive it. The Control API asks the sidecar (`GET /render`, main.js) for a render
// of a tenant page — the dev site over its in-cluster service, production over the public host through
// the same egress proxy and bypass list the agents' browser uses — and gets a PNG plus what the page
// said while loading. No credential is involved: reachability is network position, exactly as for the
// agents' own browser tool (pulse-website-review PRD S5).
//
// One render at a time: the browser is shared with the agents, and a queue keeps a burst of operator
// requests from opening many tabs at once.

import { setTimeout as sleep } from 'node:timers/promises';

const DEFAULTS = {
  width: 1280,
  height: 1600,
  fullPage: false,
  settleMs: 500,
  timeoutMs: 20_000,
  maxHeight: 8000,
};
/** Visible text kept per render (document.body.innerText, whitespace collapsed). */
export const TEXT_LIMIT = 4000;
const LIMITS = { minWidth: 320, maxWidth: 1920, minHeight: 400, maxHeight: 4000 };

/** Where a render may point. Same-namespace services (the dev site) or a public host name (production). */
export function allowedRenderUrl(raw, { namespace = '' } = {}) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return { ok: false, reason: 'not a URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    return { ok: false, reason: 'http(s) only' };
  if (u.username || u.password) return { ok: false, reason: 'credentials in URL' };
  const host = u.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    (/^\[?[0-9a-f:.]+\]?$/i.test(host) && /^[\d.]+$|:/.test(host))
  )
    return { ok: false, reason: 'loopback, metadata and IP literals are refused' };
  const inCluster = /\.svc(\.cluster\.local)?$/.test(host);
  if (inCluster) {
    const ns = host
      .replace(/\.svc(\.cluster\.local)?$/, '')
      .split('.')
      .pop();
    if (!namespace || ns !== namespace)
      return { ok: false, reason: "only this namespace's services" };
    return { ok: true, kind: 'cluster' };
  }
  if (u.protocol !== 'https:') return { ok: false, reason: 'public hosts must be https' };
  return { ok: true, kind: 'public' };
}

/** Clamp and normalise the render options a caller may set. */
export function renderOptions(input = {}) {
  const num = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : d;
  };
  const width = Math.min(
    LIMITS.maxWidth,
    Math.max(LIMITS.minWidth, num(input.width, DEFAULTS.width)),
  );
  const height = Math.min(
    LIMITS.maxHeight,
    Math.max(LIMITS.minHeight, num(input.height, DEFAULTS.height)),
  );
  const fullPage = input.fullPage === true || input.fullPage === 'true' || input.fullPage === '1';
  return {
    width,
    height,
    fullPage,
    settleMs: DEFAULTS.settleMs,
    timeoutMs: DEFAULTS.timeoutMs,
    maxHeight: DEFAULTS.maxHeight,
  };
}

/** Minimal CDP client over a WebSocket: request/response by id, events to listeners. */
export class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', (ev) => {
      let m;
      try {
        m = JSON.parse(
          typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'),
        );
      } catch {
        return;
      }
      if (m.id !== undefined && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(`${m.error.message || 'cdp error'}`));
        else p.resolve(m.result || {});
        return;
      }
      if (m.method)
        for (const fn of this.listeners) {
          try {
            fn(m);
          } catch {
            /* listener errors never break the session */
          }
        }
    });
    ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('cdp connection closed'));
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.nextId;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify(msg));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

/** Connect to the browser's DevTools endpoint (`http://127.0.0.1:9222`). */
export async function connectCdp(
  cdpUrl,
  { fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, timeoutMs = 5000 } = {},
) {
  const res = await fetchImpl(`${cdpUrl.replace(/\/$/, '')}/json/version`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`browser devtools ${res.status}`);
  const { webSocketDebuggerUrl } = await res.json();
  if (!webSocketDebuggerUrl) throw new Error('browser devtools gave no webSocketDebuggerUrl');
  const ws = new WebSocketImpl(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('browser devtools websocket failed')), {
      once: true,
    });
  });
  return new CdpSession(ws);
}

/**
 * Render one page in a fresh tab and close it. Returns {image {mimeType, base64}, width, height, fullPage,
 * url, finalUrl, status, title, text, consoleErrors}.
 *
 * Each render runs in its own browser context (Target.createBrowserContext, an incognito-like profile) that is
 * disposed afterwards: cookies a render receives (the Pulse operator session of `tenants.pulse_render`, MS11) never
 * reach the agents' default profile, and nothing the agents signed into leaks into a render. The context inherits
 * the browser's proxy settings (the egress proxy's browse port and the bypass list).
 */
export async function renderPage(
  cdp,
  { url, width, height, fullPage, settleMs, timeoutMs, maxHeight },
) {
  const mobile = width < 600;
  const { browserContextId } = await cdp.send('Target.createBrowserContext', {
    disposeOnDetach: true,
  });
  let targetId;
  try {
    ({ targetId } = await cdp.send('Target.createTarget', {
      url: 'about:blank',
      browserContextId,
    }));
  } catch (err) {
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    throw err;
  }
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const consoleErrors = [];
  let status = null;
  let finalUrl = url;
  let loaded;
  const loadedPromise = new Promise((resolve) => {
    loaded = resolve;
  });
  const off = cdp.on((m) => {
    if (m.sessionId !== sessionId) return;
    const p = m.params || {};
    if (m.method === 'Page.loadEventFired') loaded();
    else if (m.method === 'Runtime.exceptionThrown')
      consoleErrors.push(
        p.exceptionDetails?.exception?.description ||
          p.exceptionDetails?.text ||
          'uncaught exception',
      );
    else if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error')
      consoleErrors.push(
        (p.args || [])
          .map((a) => a.value ?? a.description ?? '')
          .join(' ')
          .trim() || 'console.error',
      );
    else if (m.method === 'Log.entryAdded' && p.entry?.level === 'error')
      consoleErrors.push(String(p.entry.text || 'log error'));
    else if (m.method === 'Network.responseReceived' && p.type === 'Document' && status === null) {
      status = p.response?.status ?? null;
      finalUrl = p.response?.url || finalUrl;
    }
  });
  try {
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile },
      sessionId,
    );
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    const startedAt = Date.now();
    const nav = await cdp.send('Page.navigate', { url }, sessionId);
    if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);
    const ac = new AbortController();
    await Promise.race([
      loadedPromise.then(() => ac.abort()),
      sleep(timeoutMs, undefined, { signal: ac.signal }).then(
        () => {
          throw new Error(`page load timed out after ${timeoutMs} ms`);
        },
        (err) => {
          if (err?.name !== 'AbortError') throw err;
        },
      ),
    ]);
    if (settleMs > 0) await sleep(settleMs);
    let clip = null;
    if (fullPage) {
      const { contentSize } = await cdp.send('Page.getLayoutMetrics', {}, sessionId);
      const h = Math.max(height, Math.min(maxHeight, Math.ceil(contentSize?.height || height)));
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width, height: h, deviceScaleFactor: 1, mobile },
        sessionId,
      );
      clip = { x: 0, y: 0, width, height: h, scale: 1 };
    }
    const evalExpr = `({ title: document.title, text: String(document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, ${TEXT_LIMIT}), pendingReady: Boolean(document.querySelector('[data-pageforge-drawio-ready="false"]')) })`;
    let evalPage = await cdp.send(
      'Runtime.evaluate',
      { expression: evalExpr, returnByValue: true },
      sessionId,
    );
    if (evalPage?.result?.value?.pendingReady === true) {
      const readyDeadline = Math.max(startedAt + Math.min(timeoutMs, 15_000), Date.now());
      while (evalPage?.result?.value?.pendingReady === true) {
        const remaining = readyDeadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(200, remaining));
        evalPage = await cdp.send(
          'Runtime.evaluate',
          { expression: evalExpr, returnByValue: true },
          sessionId,
        );
      }
      if (evalPage?.result?.value?.pendingReady !== true && settleMs > 0) {
        await sleep(Math.min(250, settleMs));
      }
    }
    const page = evalPage?.result?.value;
    const title = typeof page === 'string' ? page : String(page?.title ?? '');
    const text =
      typeof page === 'object' && page ? String(page.text ?? '').slice(0, TEXT_LIMIT) : '';
    const shot = await cdp.send(
      'Page.captureScreenshot',
      { format: 'png', ...(clip ? { clip, captureBeyondViewport: true } : {}) },
      sessionId,
    );
    return {
      image: { mimeType: 'image/png', base64: shot.data },
      width,
      height: clip ? clip.height : height,
      fullPage,
      url,
      finalUrl,
      status,
      title,
      text,
      consoleErrors: consoleErrors.slice(0, 20),
    };
  } finally {
    off();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }
}

/** The sidecar's render service: connects per request, serialises renders, closes the tab and the socket. */
export class Renderer {
  constructor({ cdpUrl = '', namespace = '', connect = connectCdp, now = Date.now } = {}) {
    this.cdpUrl = String(cdpUrl || '').replace(/\/$/, '');
    this.namespace = namespace;
    this.connect = connect;
    this.now = now;
    this.queue = Promise.resolve();
    this.stats = { renders: 0, failures: 0, lastAt: null, lastError: null };
  }

  get enabled() {
    return Boolean(this.cdpUrl);
  }

  /** @returns {{status:number, body:object}} */
  async render(input = {}) {
    if (!this.enabled)
      return { status: 503, body: { error: 'browser not enabled on this gateway' } };
    const check = allowedRenderUrl(input.url, { namespace: this.namespace });
    if (!check.ok) return { status: 400, body: { error: `render url refused: ${check.reason}` } };
    const opts = renderOptions(input);
    const run = async () => {
      const cdp = await this.connect(this.cdpUrl);
      try {
        const out = await renderPage(cdp, { url: String(input.url), ...opts });
        this.stats.renders += 1;
        this.stats.lastAt = new Date(this.now()).toISOString();
        return { status: 200, body: { ...out, kind: check.kind, renderedAt: this.stats.lastAt } };
      } finally {
        cdp.close();
      }
    };
    const job = this.queue.then(run, run);
    this.queue = job.catch(() => {});
    try {
      return await job;
    } catch (err) {
      this.stats.failures += 1;
      this.stats.lastError = String(err?.message || err).slice(0, 200);
      return { status: 502, body: { error: `render failed: ${this.stats.lastError}` } };
    }
  }
}
