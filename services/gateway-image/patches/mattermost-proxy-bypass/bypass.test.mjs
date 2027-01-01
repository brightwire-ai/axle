// Runtime regression for the managed-proxy Mattermost bypass.
//   OPENCLAW_DIST=<openclaw dist> node --test bypass.test.mjs
// Copies that dist, applies patch.py, and (for the runtime cases) resolves
// @openclaw/proxyline and @openclaw/fs-safe beside the copy. The given dist
// is never written. Missing packages skip the runtime case with a clear message.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  mattermostDirectHost,
  mattermostManagedProxyBypass,
} from './axle-mattermost-proxy-bypass.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const patchPy = path.join(here, 'patch.py');
const sourceDist = process.env.OPENCLAW_DIST;
const isolationModules = path.join(repoRoot, 'tools/isolation/node_modules');
const HOST = 'mattermost.spoke-example.svc';
const PROVIDERS = [
  'https://api.x.ai/v1/models',
  'https://api.openai.com/v1/responses',
  'https://clawhub.ai/v1/feeds/plugins',
];
const PRIVATE_NOT_MATTERMOST = [
  'http://metadata.google.internal/computeMetadata/v1/',
  'http://169.254.169.254/computeMetadata/v1/',
  'http://mattermost.other.svc:8065/api/v4/users/me',
  'http://evil.mattermost.spoke-example.svc/api/v4/websocket',
  'ws://10.0.0.8:8065/api/v4/websocket',
  'https://llm-proxy.platform.svc.cluster.local/v1/models',
];
const LOOPBACK = ['http://127.0.0.1:9/api/v4/websocket', 'http://localhost:9/api/v4/users/me'];

test('only an exact hostname is eligible', () => {
  const eligible = (value) => mattermostDirectHost({ AXLE_MATTERMOST_DIRECT_HOST: value });
  assert.equal(eligible(HOST), HOST);
  assert.equal(eligible(` ${HOST}. `), HOST);
  assert.equal(eligible(`[${HOST}]`), HOST);
  assert.equal(eligible('127.0.0.1'), '127.0.0.1');
  assert.equal(eligible('::1'), '::1');
  assert.equal(eligible('[::1]'), '::1');
  assert.equal(eligible(''), '');
  assert.equal(eligible('.svc'), '');
  assert.equal(eligible('*.svc.cluster.local'), '');
  assert.equal(eligible(`${HOST},api.x.ai`), '');
  assert.equal(eligible(`${HOST}:8065`), '');
  assert.equal(eligible(`mattermost.${HOST}`), `mattermost.${HOST}`);
});

test('the policy matches that host on HTTP and WebSocket and nothing else', () => {
  const env = { AXLE_MATTERMOST_DIRECT_HOST: HOST };
  const bypass = (url) => mattermostManagedProxyBypass({ surface: 'websocket', url }, env);
  assert.equal(bypass(`ws://${HOST}:8065/api/v4/websocket`), true);
  assert.equal(bypass(`wss://${HOST}/api/v4/websocket`), true);
  assert.equal(bypass(`http://${HOST}:8065/api/v4/users/me`), true);
  assert.equal(bypass(`https://${HOST}/api/v4/posts`), true);
  assert.equal(bypass(`WS://${HOST}:8065/api/v4/websocket`), true);
  for (const url of [...PROVIDERS, ...PRIVATE_NOT_MATTERMOST])
    assert.equal(bypass(url), false, url);
  assert.equal(bypass(`http://api.x.ai@${HOST}/v1/models`), true);
  assert.equal(bypass(`http://${HOST}@api.x.ai/v1/models`), false);
  assert.equal(mattermostManagedProxyBypass({ url: `ws://${HOST}/api/v4/websocket` }, {}), false);
  assert.equal(mattermostManagedProxyBypass({ url: 'not a url' }, env), false);
  assert.equal(
    mattermostManagedProxyBypass(
      { url: `ws://${HOST}/api/v4/websocket` },
      { AXLE_MATTERMOST_DIRECT_HOST: `${HOST},api.x.ai` },
    ),
    false,
  );
});

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => {
    if (!server?.listening) return resolve();
    server.close(() => resolve());
  });
}

function requestOnce(url, headers) {
  const lib = url.startsWith('https:') ? https : http;
  return new Promise((resolve) => {
    const req = lib.request(url, { headers, timeout: 2000 }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, upgrade: false }));
    });
    req.on('upgrade', (res, socket) => {
      socket.end();
      resolve({ status: res.statusCode, upgrade: true });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ error: err.message }));
    req.end();
  });
}

function openclawDepVersion(name, fallback) {
  const pkgPath = sourceDist ? path.join(path.dirname(sourceDist), 'package.json') : '';
  if (pkgPath && fs.existsSync(pkgPath)) {
    const version = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).dependencies?.[name];
    if (typeof version === 'string' && version) return version;
  }
  return fallback;
}

function linkIsolationModules(work) {
  if (!fs.existsSync(path.join(isolationModules, '@openclaw/proxyline'))) return false;
  if (!fs.existsSync(path.join(isolationModules, '@openclaw/fs-safe'))) return false;
  const dest = path.join(work, 'node_modules');
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(isolationModules)) {
    if (name === '.bin') continue;
    const from = path.join(isolationModules, name);
    const to = path.join(dest, name);
    if (!fs.existsSync(to)) fs.symlinkSync(from, to);
  }
  return (
    fs.existsSync(path.join(dest, '@openclaw/proxyline')) &&
    fs.existsSync(path.join(dest, '@openclaw/fs-safe'))
  );
}

function installRuntimeDeps(work) {
  if (linkIsolationModules(work)) return true;
  const proxyline = openclawDepVersion('@openclaw/proxyline', '0.4.0');
  const fsSafe = openclawDepVersion('@openclaw/fs-safe', '0.26.7');
  const install = spawnSync(
    'npm',
    [
      'install',
      '--prefix',
      work,
      '--omit=dev',
      '--no-audit',
      '--no-fund',
      `@openclaw/proxyline@${proxyline}`,
      `@openclaw/fs-safe@${fsSafe}`,
    ],
    { encoding: 'utf8' },
  );
  return (
    install.status === 0 &&
    fs.existsSync(path.join(work, 'node_modules/@openclaw/proxyline')) &&
    fs.existsSync(path.join(work, 'node_modules/@openclaw/fs-safe'))
  );
}

function stubLifecycleHelpers(dist) {
  const lifecycleName = fs
    .readdirSync(dist)
    .find(
      (name) =>
        name.startsWith('proxy-lifecycle-') &&
        name.endsWith('.mjs') &&
        fs.readFileSync(path.join(dist, name), 'utf8').includes('axle mattermost-proxy-bypass'),
    );
  assert.ok(lifecycleName, 'patched proxy-lifecycle module missing');
  const src = fs.readFileSync(path.join(dist, lifecycleName), 'utf8');
  // Logger and error formatting import the rest of OpenClaw (tslog, fs-safe).
  // The proxy decision does not. Stub those modules in the copy only.
  for (const match of src.matchAll(/from "\.\/((?:logger|errors)-[^"]+)"/g)) {
    const name = match[1];
    if (name.startsWith('logger-')) {
      fs.writeFileSync(
        path.join(dist, name),
        'export function i() {}\nexport function n() {}\nexport function r() {}\nexport function t() {}\n',
      );
    } else {
      fs.writeFileSync(
        path.join(dist, name),
        'export function i() {}\nexport function n(err) { return err instanceof Error ? err.message : String(err ?? ""); }\nexport function r(err) { return n(err); }\nexport function t(err) { return n(err); }\n',
      );
    }
  }
  return lifecycleName;
}

function bindLifecycle(mod, src) {
  const exported = src.match(/export \{([^}]+)\}/);
  assert.ok(exported, 'proxy-lifecycle export list missing');
  const api = {};
  for (const part of exported[1].split(',')) {
    const [orig, alias] = part.trim().split(/\s+as\s+/);
    api[orig] = mod[alias || orig];
  }
  for (const name of [
    'startProxy',
    'stopProxy',
    'explainManagedProxyRoute',
    'ensureInheritedManagedProxyRoutingActive',
  ]) {
    assert.equal(typeof api[name], 'function', name);
  }
  return api;
}

test('OPENCLAW_PROXY_ACTIVE=1 bypasses only the configured Mattermost host', {
  skip: !sourceDist,
}, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-proxy-bypass-'));
  const dist = path.join(work, 'dist');
  fs.cpSync(sourceDist, dist, { recursive: true });
  const applied = spawnSync('python3', [patchPy, '--dist', dist, '--mode', 'apply'], {
    encoding: 'utf8',
  });
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);
  stubLifecycleHelpers(dist);
  if (!installRuntimeDeps(work)) {
    fs.rmSync(work, { recursive: true, force: true });
    t.skip('missing @openclaw/proxyline or @openclaw/fs-safe');
    return;
  }

  const seen = [];
  const proxy = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(403);
    res.end();
  });
  proxy.on('connect', (req, socket) => {
    seen.push(`CONNECT ${req.url}`);
    socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    socket.end();
  });
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const direct = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('direct-http');
  });
  direct.on('upgrade', (req, socket) => {
    if (req.url !== '/api/v4/websocket') {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    socket.end();
  });
  const proxyPort = await listen(proxy);
  const directPort = await listen(direct);
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;

  const lifecycleName = fs
    .readdirSync(dist)
    .find(
      (name) =>
        name.startsWith('proxy-lifecycle-') &&
        name.endsWith('.mjs') &&
        fs.readFileSync(path.join(dist, name), 'utf8').includes('axle mattermost-proxy-bypass'),
    );
  assert.ok(lifecycleName, 'patched proxy-lifecycle module missing');
  let lifecycle;
  let proxyApi;
  let handle;
  const saved = {};
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
    'OPENCLAW_PROXY_ACTIVE',
    'OPENCLAW_PROXY_URL',
    'OPENCLAW_PROXY_LOOPBACK_MODE',
    'OPENCLAW_PROXY_CA_FILE',
    'AXLE_MATTERMOST_DIRECT_HOST',
  ]) {
    saved[key] = process.env[key];
  }

  try {
    lifecycle = await import(pathToFileURL(path.join(dist, lifecycleName)).href);
    proxyApi = bindLifecycle(lifecycle, fs.readFileSync(path.join(dist, lifecycleName), 'utf8'));
    // Chart-shaped NO_PROXY, then the blanking startProxy performs. The flag
    // is already set, which is the inherited fleet path.
    process.env.OPENCLAW_PROXY_ACTIVE = '1';
    process.env.HTTP_PROXY = proxyUrl;
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.http_proxy = proxyUrl;
    process.env.https_proxy = proxyUrl;
    process.env.NO_PROXY = `localhost,127.0.0.1,.svc,.svc.cluster.local,.platform,169.254.169.254,metadata.google.internal,${HOST}`;
    process.env.no_proxy = process.env.NO_PROXY;
    process.env.AXLE_MATTERMOST_DIRECT_HOST = HOST;
    delete process.env.OPENCLAW_PROXY_URL;
    delete process.env.OPENCLAW_PROXY_CA_FILE;

    proxyApi.ensureInheritedManagedProxyRoutingActive();
    process.env.NO_PROXY = '';
    process.env.no_proxy = '';

    const mattermostWs = proxyApi.explainManagedProxyRoute(
      `ws://${HOST}:8065/api/v4/websocket`,
      'websocket',
    );
    const mattermostHttp = proxyApi.explainManagedProxyRoute(
      `http://${HOST}:8065/api/v4/users/me`,
      'node-http',
    );
    assert.equal(mattermostWs.kind, 'direct');
    assert.equal(mattermostWs.reason, 'managed-proxy-bypass-policy');
    assert.equal(mattermostHttp.kind, 'direct');
    assert.equal(mattermostHttp.reason, 'managed-proxy-bypass-policy');
    for (const url of PROVIDERS) {
      const decision = proxyApi.explainManagedProxyRoute(url, 'undici');
      assert.equal(decision.kind, 'proxied', url);
      assert.equal(decision.reason, 'managed-proxy-active', url);
    }
    for (const url of PRIVATE_NOT_MATTERMOST) {
      const decision = proxyApi.explainManagedProxyRoute(url, 'websocket');
      assert.equal(decision.kind, 'proxied', url);
    }
    // Pinned runtime default loopbackMode is gateway-only, so loopback is direct
    // even when the Mattermost host is a DNS name. Other private hosts stay proxied.
    for (const url of LOOPBACK) {
      const decision = proxyApi.explainManagedProxyRoute(url, 'websocket');
      assert.equal(decision.kind, 'direct', url);
    }

    // The same http.request path is what `ws` uses for the upgrade.
    seen.length = 0;
    const loopback = await requestOnce(`http://127.0.0.1:${directPort}/api/v4/users/me`);
    assert.equal(loopback.status, 200, JSON.stringify(loopback));
    assert.deepEqual(seen, [], seen.join('\n'));

    process.env.AXLE_MATTERMOST_DIRECT_HOST = '127.0.0.1';
    seen.length = 0;
    const httpDirect = await requestOnce(`http://127.0.0.1:${directPort}/api/v4/users/me`);
    assert.equal(httpDirect.status, 200, JSON.stringify(httpDirect));
    // RFC 6455 nonce: 16 random bytes, base64. Built at runtime so the source
    // does not carry the sample key generic-api-key flags.
    const wsDirect = await requestOnce(`http://127.0.0.1:${directPort}/api/v4/websocket`, {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'Sec-WebSocket-Version': '13',
    });
    assert.equal(wsDirect.upgrade, true, JSON.stringify(wsDirect));
    assert.equal(wsDirect.status, 101, JSON.stringify(wsDirect));
    assert.deepEqual(seen, [], seen.join('\n'));

    for (const url of PROVIDERS) {
      seen.length = 0;
      const result = await requestOnce(url);
      const host = new URL(url).host;
      assert.ok(
        seen.some((line) => line.includes(host)),
        `${url} was not proxied (${result.error || result.status}); saw ${seen.join(' | ')}`,
      );
    }
    seen.length = 0;
    const metadata = await requestOnce('http://metadata.google.internal/computeMetadata/v1/');
    assert.equal(metadata.status, 403, JSON.stringify(metadata));
    assert.ok(
      seen.some((line) => line.includes('metadata.google.internal')),
      seen.join('\n'),
    );

    // startProxy is the path that clears NO_PROXY. The bypass is the env host,
    // so blanking the list does not put the Mattermost socket back on Squid
    // and does not exempt the provider hosts that were in the old list.
    process.env.NO_PROXY = `localhost,127.0.0.1,.svc,metadata.google.internal,${HOST}`;
    process.env.no_proxy = process.env.NO_PROXY;
    process.env.AXLE_MATTERMOST_DIRECT_HOST = HOST;
    delete process.env.OPENCLAW_PROXY_ACTIVE;
    handle = await proxyApi.startProxy({ proxyUrl });
    assert.ok(handle, 'startProxy did not install the managed proxy');
    assert.equal(process.env.NO_PROXY, '127.0.0.1,localhost,localhost.,::1,[::1],127.0.0.0/8');
    assert.equal(process.env.no_proxy, process.env.NO_PROXY);
    assert.equal(process.env.OPENCLAW_PROXY_ACTIVE, '1');
    const afterClear = proxyApi.explainManagedProxyRoute(
      `ws://${HOST}:8065/api/v4/websocket`,
      'websocket',
    );
    assert.equal(afterClear.kind, 'direct');
    assert.equal(afterClear.reason, 'managed-proxy-bypass-policy');
    for (const url of PROVIDERS)
      assert.equal(proxyApi.explainManagedProxyRoute(url, 'undici').kind, 'proxied', url);
    delete process.env.AXLE_MATTERMOST_DIRECT_HOST;
    assert.equal(
      proxyApi.explainManagedProxyRoute(`ws://${HOST}:8065/api/v4/websocket`, 'websocket').kind,
      'proxied',
    );
    await handle.stop();
  } finally {
    if (handle) await handle.stop();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([close(proxy), close(direct)]);
    fs.rmSync(work, { recursive: true, force: true });
  }
});
