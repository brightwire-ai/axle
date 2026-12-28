// Subscription egress probe: a CONNECT through the tenant egress proxy says whether a
// provider host is admitted. A local HTTP server plays the proxy; nothing leaves the machine.

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { PROBE_HOSTS, parseProxyUrl, probeConnect, probeFamilies } from '../src/egressprobe.js';

/** A forward proxy that answers each CONNECT from `rules[host]`: a status code, or 'hang'. */
async function fakeProxy(rules) {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.statusCode = 400;
    res.end();
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('connect', (req, socket) => {
    seen.push(req.url);
    const host = String(req.url).split(':')[0];
    const rule = rules[host] ?? 403;
    if (rule === 'hang') return;
    const text = rule === 200 ? 'Connection established' : 'Refused';
    socket.end(`HTTP/1.1 ${rule} ${text}\r\n\r\n`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(r);
      }),
  };
}

test('parseProxyUrl takes an http proxy and refuses anything else', () => {
  assert.deepEqual(parseProxyUrl('http://egress-proxy.spoke-a.svc.cluster.local:3128'), {
    host: 'egress-proxy.spoke-a.svc.cluster.local',
    port: 3128,
  });
  assert.deepEqual(parseProxyUrl('http://proxy.example'), { host: 'proxy.example', port: 80 });
  for (const bad of ['', null, 'https://proxy.example:3128', 'not a url', 'socks5://p:1'])
    assert.equal(parseProxyUrl(bad), null);
});

test('probeConnect: 200 is ok, 403 is denied, another status is unreachable', async () => {
  const proxy = await fakeProxy({ 'auth.openai.com': 200, 'chatgpt.com': 403, 'api.x.ai': 503 });
  try {
    const p = parseProxyUrl(proxy.url);
    assert.deepEqual(await probeConnect(p, 'auth.openai.com'), {
      host: 'auth.openai.com',
      ok: true,
    });
    assert.deepEqual(await probeConnect(p, 'chatgpt.com'), {
      host: 'chatgpt.com',
      ok: false,
      reason: 'denied',
    });
    assert.deepEqual(await probeConnect(p, 'api.x.ai'), {
      host: 'api.x.ai',
      ok: false,
      reason: 'unreachable',
    });
    assert.deepEqual(proxy.seen, ['auth.openai.com:443', 'chatgpt.com:443', 'api.x.ai:443']);
  } finally {
    await proxy.close();
  }
});

test('probeConnect: a silent proxy times out and a closed port is an error', async () => {
  const proxy = await fakeProxy({ 'auth.openai.com': 'hang' });
  const p = parseProxyUrl(proxy.url);
  try {
    assert.deepEqual(await probeConnect(p, 'auth.openai.com', { timeoutMs: 50 }), {
      host: 'auth.openai.com',
      ok: false,
      reason: 'timeout',
    });
  } finally {
    await proxy.close();
  }
  assert.deepEqual(await probeConnect(p, 'auth.openai.com', { timeoutMs: 500 }), {
    host: 'auth.openai.com',
    ok: false,
    reason: 'error',
  });
});

test('probeFamilies probes each family host once and is null without a proxy', async () => {
  const proxy = await fakeProxy({ 'auth.openai.com': 200, 'chatgpt.com': 200 });
  try {
    const out = await probeFamilies(proxy.url, ['openai', 'xai', 'unknown'], {
      now: () => Date.parse('2026-12-10T21:00:00Z'),
    });
    assert.deepEqual(Object.keys(out), ['openai', 'xai']);
    assert.equal(out.openai.checkedAt, '2026-12-10T21:00:00.000Z');
    assert.deepEqual(out.openai.hosts, [
      { host: 'auth.openai.com', ok: true },
      { host: 'chatgpt.com', ok: true },
    ]);
    assert.deepEqual(
      out.xai.hosts,
      PROBE_HOSTS.xai.map((host) => ({ host, ok: false, reason: 'denied' })),
    );
  } finally {
    await proxy.close();
  }
  assert.equal(await probeFamilies('', ['openai']), null);
  assert.equal(await probeFamilies('https://tls-proxy.example:3128', ['openai']), null);
});
