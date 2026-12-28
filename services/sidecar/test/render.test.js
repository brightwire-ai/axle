// render.js: URL policy, option clamping, the CDP call sequence for one render, and the Renderer's serialised queue.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allowedRenderUrl,
  CdpSession,
  Renderer,
  renderOptions,
  renderPage,
} from '../src/render.js';

test("allowedRenderUrl admits this namespace's services and public https hosts only", () => {
  const ns = 'spoke-acme';
  assert.deepEqual(
    allowedRenderUrl('http://site-dev-nginx.spoke-acme.svc.cluster.local:8080/learn/', {
      namespace: ns,
    }),
    { ok: true, kind: 'cluster' },
  );
  assert.deepEqual(allowedRenderUrl('http://site-dev-nginx.spoke-acme.svc/', { namespace: ns }), {
    ok: true,
    kind: 'cluster',
  });
  assert.deepEqual(allowedRenderUrl('https://www.acme.example/', { namespace: ns }), {
    ok: true,
    kind: 'public',
  });
  assert.equal(
    allowedRenderUrl('http://site-dev-nginx.spoke-other.svc.cluster.local/', { namespace: ns }).ok,
    false,
  );
  assert.equal(
    allowedRenderUrl('http://www.acme.example/', { namespace: ns }).ok,
    false,
    'public must be https',
  );
  assert.equal(allowedRenderUrl('http://127.0.0.1:9222/json', { namespace: ns }).ok, false);
  assert.equal(allowedRenderUrl('http://localhost:3737/', { namespace: ns }).ok, false);
  assert.equal(
    allowedRenderUrl('http://169.254.169.254/computeMetadata/v1/', { namespace: ns }).ok,
    false,
  );
  assert.equal(allowedRenderUrl('http://metadata.google.internal/', { namespace: ns }).ok, false);
  assert.equal(allowedRenderUrl('https://user:pw@www.acme.example/', { namespace: ns }).ok, false);
  assert.equal(allowedRenderUrl('file:///etc/passwd', { namespace: ns }).ok, false);
  assert.equal(allowedRenderUrl('', { namespace: ns }).ok, false);
});

test('renderOptions clamps sizes and parses fullPage', () => {
  assert.deepEqual(renderOptions({}), {
    width: 1280,
    height: 1600,
    fullPage: false,
    settleMs: 500,
    timeoutMs: 20_000,
    maxHeight: 8000,
  });
  const o = renderOptions({ width: '390', height: '99999', fullPage: 'true' });
  assert.equal(o.width, 390);
  assert.equal(o.height, 4000);
  assert.equal(o.fullPage, true);
  assert.equal(renderOptions({ width: 10 }).width, 320);
  assert.equal(renderOptions({ width: 'x' }).width, 1280);
});

/** A fake CDP session: records sends, answers from a table, and emits events after navigate. */
function fakeCdp({ contentHeight = 3000, failNav = '' } = {}) {
  const calls = [];
  const listeners = new Set();
  const emit = (m) => {
    for (const fn of listeners) fn(m);
  };
  return {
    calls,
    closed: false,
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() {
      this.closed = true;
    },
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      switch (method) {
        case 'Target.createBrowserContext':
          return { browserContextId: 'C1' };
        case 'Target.createTarget':
          return { targetId: 'T1' };
        case 'Target.attachToTarget':
          return { sessionId: 'S1' };
        case 'Page.navigate':
          if (failNav) return { errorText: failNav };
          queueMicrotask(() => {
            emit({
              sessionId: 'S1',
              method: 'Network.responseReceived',
              params: { type: 'Document', response: { status: 200, url: params.url } },
            });
            emit({
              sessionId: 'S1',
              method: 'Runtime.consoleAPICalled',
              params: { type: 'error', args: [{ value: 'boom' }] },
            });
            emit({
              sessionId: 'OTHER',
              method: 'Runtime.consoleAPICalled',
              params: { type: 'error', args: [{ value: 'not mine' }] },
            });
            emit({ sessionId: 'S1', method: 'Page.loadEventFired', params: {} });
          });
          return { frameId: 'F' };
        case 'Page.getLayoutMetrics':
          return { contentSize: { width: 1280, height: contentHeight } };
        case 'Runtime.evaluate':
          return { result: { value: { title: 'Hello', text: 'Hello world' } } };
        case 'Page.captureScreenshot':
          return { data: 'UE5H' };
        default:
          return {};
      }
    },
  };
}

test('renderPage drives one tab: viewport, enables, navigate, wait for load, screenshot, close', async () => {
  const cdp = fakeCdp();
  const out = await renderPage(cdp, {
    url: 'http://site-dev-nginx.spoke-acme.svc.cluster.local:8080/learn/',
    width: 1280,
    height: 1600,
    fullPage: false,
    settleMs: 0,
    timeoutMs: 1000,
    maxHeight: 8000,
  });
  assert.deepEqual(out, {
    image: { mimeType: 'image/png', base64: 'UE5H' },
    width: 1280,
    height: 1600,
    fullPage: false,
    url: 'http://site-dev-nginx.spoke-acme.svc.cluster.local:8080/learn/',
    finalUrl: 'http://site-dev-nginx.spoke-acme.svc.cluster.local:8080/learn/',
    status: 200,
    title: 'Hello',
    text: 'Hello world',
    consoleErrors: ['boom'],
  });
  const methods = cdp.calls.map((c) => c.method);
  assert.deepEqual(methods, [
    'Target.createBrowserContext',
    'Target.createTarget',
    'Target.attachToTarget',
    'Emulation.setDeviceMetricsOverride',
    'Page.enable',
    'Runtime.enable',
    'Log.enable',
    'Network.enable',
    'Page.navigate',
    'Runtime.evaluate',
    'Page.captureScreenshot',
    'Target.closeTarget',
    'Target.disposeBrowserContext',
  ]);
  assert.equal(
    cdp.calls[1].params.browserContextId,
    'C1',
    "the tab opens in the render's own browser context",
  );
  assert.deepEqual(cdp.calls[3].params, {
    width: 1280,
    height: 1600,
    deviceScaleFactor: 1,
    mobile: false,
  });
  assert.equal(cdp.calls[10].params.clip, undefined);
  assert.equal(cdp.calls.at(-2).params.targetId, 'T1');
  assert.deepEqual(
    cdp.calls.at(-1).params,
    { browserContextId: 'C1' },
    'cookies of a render never outlive it',
  );
});

test('renderPage fullPage grows the viewport to the content height, capped', async () => {
  const cdp = fakeCdp({ contentHeight: 30_000 });
  const out = await renderPage(cdp, {
    url: 'https://www.acme.example/',
    width: 390,
    height: 800,
    fullPage: true,
    settleMs: 0,
    timeoutMs: 1000,
    maxHeight: 8000,
  });
  assert.equal(out.height, 8000);
  const shot = cdp.calls.find((c) => c.method === 'Page.captureScreenshot');
  assert.deepEqual(shot.params.clip, { x: 0, y: 0, width: 390, height: 8000, scale: 1 });
  assert.equal(shot.params.captureBeyondViewport, true);
  const metrics = cdp.calls.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.equal(metrics.length, 2);
  assert.equal(metrics[0].params.mobile, true);
});

test('renderPage closes the tab when navigation fails or the load times out', async () => {
  const cdp = fakeCdp({ failNav: 'net::ERR_CONNECTION_REFUSED' });
  await assert.rejects(
    () =>
      renderPage(cdp, {
        url: 'https://www.acme.example/',
        width: 1280,
        height: 1600,
        fullPage: false,
        settleMs: 0,
        timeoutMs: 1000,
        maxHeight: 8000,
      }),
    /navigation failed: net::ERR_CONNECTION_REFUSED/,
  );
  assert.equal(cdp.calls.at(-2).method, 'Target.closeTarget');
  assert.equal(cdp.calls.at(-1).method, 'Target.disposeBrowserContext');
  const slow = fakeCdp();
  slow.send = async function (method, params, sessionId) {
    this.calls.push({ method, params, sessionId });
    if (method === 'Target.createBrowserContext') return { browserContextId: 'C1' };
    if (method === 'Target.createTarget') return { targetId: 'T1' };
    if (method === 'Target.attachToTarget') return { sessionId: 'S1' };
    return { frameId: 'F' }; // navigate never fires load
  };
  await assert.rejects(
    () =>
      renderPage(slow, {
        url: 'https://www.acme.example/',
        width: 1280,
        height: 1600,
        fullPage: false,
        settleMs: 0,
        timeoutMs: 20,
        maxHeight: 8000,
      }),
    /timed out after 20 ms/,
  );
  assert.equal(slow.calls.at(-1).method, 'Target.disposeBrowserContext');
});

test('Renderer: disabled is 503, refused url is 400, renders are serialised and the socket is closed', async () => {
  const off = new Renderer({ cdpUrl: '', namespace: 'spoke-acme' });
  assert.equal((await off.render({ url: 'https://www.acme.example/' })).status, 503);
  const sessions = [];
  let open = 0;
  let maxOpen = 0;
  const r = new Renderer({
    cdpUrl: 'http://127.0.0.1:9222',
    namespace: 'spoke-acme',
    now: () => 1_700_000_000_000,
    connect: async () => {
      const s = fakeCdp();
      open += 1;
      maxOpen = Math.max(maxOpen, open);
      const close = s.close.bind(s);
      s.close = () => {
        open -= 1;
        close();
      };
      sessions.push(s);
      return s;
    },
  });
  assert.equal((await r.render({ url: 'http://x.spoke-other.svc/' })).status, 400);
  const [a, b] = await Promise.all([
    r.render({ url: 'http://site-dev-nginx.spoke-acme.svc.cluster.local:8080/', width: 1280 }),
    r.render({ url: 'https://www.acme.example/learn/', width: 390, fullPage: 'true' }),
  ]);
  assert.equal(a.status, 200);
  assert.equal(a.body.kind, 'cluster');
  assert.equal(a.body.image.base64, 'UE5H');
  assert.equal(a.body.renderedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(b.body.kind, 'public');
  assert.equal(b.body.fullPage, true);
  assert.equal(maxOpen, 1, 'one render at a time');
  assert.ok(sessions.every((s) => s.closed));
  assert.equal(r.stats.renders, 2);
  const bad = new Renderer({
    cdpUrl: 'http://127.0.0.1:9222',
    namespace: 'spoke-acme',
    connect: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  const res = await bad.render({ url: 'https://www.acme.example/' });
  assert.equal(res.status, 502);
  assert.match(res.body.error, /ECONNREFUSED/);
  assert.equal(bad.stats.failures, 1);
});

test('CdpSession matches replies by id and fans events out', async () => {
  const sent = [];
  const handlers = {};
  const ws = {
    send: (s) => sent.push(JSON.parse(s)),
    close() {},
    addEventListener(type, fn) {
      handlers[type] = fn;
    },
  };
  const cdp = new CdpSession(ws);
  const events = [];
  cdp.on((m) => events.push(m.method));
  const p = cdp.send('Target.createTarget', { url: 'about:blank' });
  assert.deepEqual(sent, [
    { id: 1, method: 'Target.createTarget', params: { url: 'about:blank' } },
  ]);
  handlers.message({ data: JSON.stringify({ method: 'Page.loadEventFired', params: {} }) });
  handlers.message({ data: JSON.stringify({ id: 1, result: { targetId: 'T' } }) });
  assert.deepEqual(await p, { targetId: 'T' });
  assert.deepEqual(events, ['Page.loadEventFired']);
  const q = cdp.send('Page.navigate', { url: 'x' }, 'S1');
  assert.equal(sent[1].sessionId, 'S1');
  handlers.message({ data: JSON.stringify({ id: 2, error: { message: 'nope' } }) });
  await assert.rejects(q, /nope/);
  const r = cdp.send('Page.enable');
  handlers.close();
  await assert.rejects(r, /closed/);
});

test('renderPage keeps the visible text excerpt capped and tolerates a string-only evaluate reply', async () => {
  const long = fakeCdp();
  const send = long.send.bind(long);
  long.send = async (method, params, sessionId) =>
    method === 'Runtime.evaluate'
      ? { result: { value: { title: 'T', text: 'x'.repeat(9000) } } }
      : send(method, params, sessionId);
  const out = await renderPage(long, {
    url: 'https://www.acme.example/',
    width: 1280,
    height: 1600,
    fullPage: false,
    settleMs: 0,
    timeoutMs: 1000,
    maxHeight: 8000,
  });
  assert.equal(out.text.length, 4000);
  const old = fakeCdp();
  const send2 = old.send.bind(old);
  old.send = async (method, params, sessionId) =>
    method === 'Runtime.evaluate'
      ? { result: { value: 'Only title' } }
      : send2(method, params, sessionId);
  const out2 = await renderPage(old, {
    url: 'https://www.acme.example/',
    width: 1280,
    height: 1600,
    fullPage: false,
    settleMs: 0,
    timeoutMs: 1000,
    maxHeight: 8000,
  });
  assert.equal(out2.title, 'Only title');
  assert.equal(out2.text, '');
});

test('renderPage waits for pendingReady to clear before taking the screenshot', async () => {
  const cdp = fakeCdp();
  const send = cdp.send.bind(cdp);
  let evalCount = 0;
  cdp.send = async (method, params, sessionId) => {
    if (method === 'Runtime.evaluate') {
      evalCount += 1;
      cdp.calls.push({ method, params, sessionId });
      return {
        result: {
          value: { title: 'Pulse', text: 'PageForge', pendingReady: evalCount < 3 },
        },
      };
    }
    return send(method, params, sessionId);
  };
  const out = await renderPage(cdp, {
    url: 'https://www.acme.example/pageforge/diagrams/d1',
    width: 1280,
    height: 1600,
    fullPage: false,
    settleMs: 0,
    timeoutMs: 2000,
    maxHeight: 8000,
  });
  assert.equal(out.title, 'Pulse');
  const methods = cdp.calls.map((c) => c.method);
  const shotIndex = methods.indexOf('Page.captureScreenshot');
  const evalsBeforeShot = methods.slice(0, shotIndex).filter((m) => m === 'Runtime.evaluate');
  assert.equal(evalsBeforeShot.length, 3);
});

test('renderPage stops waiting once the readiness budget expires and still captures', async () => {
  const cdp = fakeCdp();
  const send = cdp.send.bind(cdp);
  cdp.send = async (method, params, sessionId) => {
    if (method === 'Runtime.evaluate') {
      cdp.calls.push({ method, params, sessionId });
      return {
        result: { value: { title: 'Slow', text: 'Loading', pendingReady: true } },
      };
    }
    return send(method, params, sessionId);
  };
  const start = Date.now();
  const out = await renderPage(cdp, {
    url: 'https://www.acme.example/pageforge/diagrams/d2',
    width: 1280,
    height: 1600,
    fullPage: false,
    settleMs: 0,
    timeoutMs: 250,
    maxHeight: 8000,
  });
  assert.equal(out.title, 'Slow');
  assert.equal(out.image.base64, 'UE5H');
  assert.ok(Date.now() - start < 2000, 'readiness wait must respect timeoutMs budget');
});
