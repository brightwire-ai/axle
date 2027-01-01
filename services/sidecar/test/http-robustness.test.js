// Status-port robustness: a malformed request target, a client that drops
// mid-upload, and a body over the proxy cap must not take the process down.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const sidecarRoot = fileURLToPath(new URL('..', import.meta.url));
const sidecarMain = fileURLToPath(new URL('../src/main.js', import.meta.url));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on('error', reject);
  });
}

async function waitForHealth(port, child, timeoutMs = 5_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (child.exitCode !== null) {
      throw new Error(`sidecar exited before listen (code ${child.exitCode})`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('sidecar did not become healthy');
}

async function withSidecar(fn, extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'axle-sidecar-http-'));
  await mkdir(join(dir, 'base'), { recursive: true });
  await mkdir(join(dir, 'policy'), { recursive: true });
  await mkdir(join(dir, 'pack', 'skills'), { recursive: true });
  await mkdir(join(dir, 'pack', 'plugins'), { recursive: true });
  await mkdir(join(dir, 'state'), { recursive: true });
  await mkdir(join(dir, 'overlay'), { recursive: true });
  const port = await freePort();
  const child = spawn(process.execPath, [sidecarMain], {
    cwd: sidecarRoot,
    env: {
      ...process.env,
      AXLE_TENANT_SLUG: 'canary',
      AXLE_CONTROL_API_URL: 'http://127.0.0.1:9',
      AXLE_CONTROL_API_TOKEN: 'test-token',
      POD_NAMESPACE: 'spoke-canary',
      AXLE_LISTEN_PORT: String(port),
      AXLE_BASE_DIR: join(dir, 'base'),
      AXLE_POLICY_DIR: join(dir, 'policy'),
      AXLE_PACK_DIR: join(dir, 'pack'),
      AXLE_STATE_DIR: join(dir, 'state'),
      AXLE_OVERLAY_DIR: join(dir, 'overlay'),
      AXLE_MCP_JWT_ENABLED: 'false',
      AXLE_MODEL_AUTH_ENABLED: 'false',
      AXLE_MCP_PROXY_PORT: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitForHealth(port, child);
    await fn({ port, child });
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2_000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function rawRequest(port, payload, { timeoutMs = 2_000 } = {}) {
  return new Promise((resolve, reject) => {
    const client = connect(port, '127.0.0.1');
    const chunks = [];
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error('raw request timed out'));
    }, timeoutMs);
    const done = (value, err) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    client.on('connect', () => client.write(payload));
    client.on('data', (c) => {
      chunks.push(c);
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.includes('\r\n\r\n')) {
        client.end();
      }
    });
    client.on('error', (err) => done(null, err));
    client.on('close', () => done(Buffer.concat(chunks).toString('utf8')));
  });
}

test('malformed request target returns 400 and the sidecar stays up', async () => {
  await withSidecar(async ({ port, child }) => {
    const raw = await rawRequest(
      port,
      'GET //[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n',
    );
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.equal(child.exitCode, null, 'sidecar process stayed up');
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
  });
});

test('aborted proxy upload does not crash the sidecar', async () => {
  await withSidecar(async ({ port, child }) => {
    await new Promise((resolve) => {
      const client = connect(port, '127.0.0.1');
      client.on('connect', () => {
        client.write(
          'POST /control-api/api/tenants/canary/reviews HTTP/1.1\r\n' +
            'Host: localhost\r\n' +
            'Content-Type: application/json\r\n' +
            'Content-Length: 1000\r\n' +
            '\r\n' +
            '{"title":"wiki"}',
        );
        setTimeout(() => {
          client.destroy();
          resolve();
        }, 40);
      });
      client.on('error', () => resolve());
      client.on('close', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(child.exitCode, null, 'sidecar process stayed up after abort');
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
  });
});

function postOverLimit(port, path, payload) {
  return new Promise((resolve, reject) => {
    const client = connect(port, '127.0.0.1');
    let sent = 0;
    let response = '';
    let settled = false;
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      resolve({ sent, response, ...extra });
    };
    client.on('connect', () => {
      client.write(
        `POST ${path} HTTP/1.1\r\n` +
          'Host: localhost\r\n' +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${payload.length}\r\n` +
          '\r\n',
      );
      const pump = () => {
        if (settled || client.destroyed) return;
        if (sent >= payload.length) return;
        const chunk = payload.subarray(sent, sent + 8 * 1024);
        client.write(chunk);
        sent += chunk.length;
        setTimeout(pump, 5);
      };
      pump();
    });
    client.on('data', (c) => {
      response += c.toString('utf8');
      if (response.includes('\r\n\r\n')) finish();
    });
    client.on('error', (err) => {
      if (response.includes('\r\n\r\n')) finish({ error: err.code || err.message });
      else reject(err);
    });
    client.on('close', () => {
      if (response.includes('\r\n\r\n')) finish({ closed: true });
      else reject(new Error('connection closed before an HTTP response'));
    });
    client.setTimeout(3_000, () => {
      client.destroy();
      reject(new Error('over-limit request timed out'));
    });
  });
}

test('over-limit proxy body returns 413 and is cut off before the full upload finishes', async () => {
  await withSidecar(async ({ port, child }) => {
    const limit = 128 * 1024;
    const payload = Buffer.alloc(limit + 256 * 1024, 0x78);
    const result = await postOverLimit(port, '/control-api/api/tenants/canary/reviews', payload);
    assert.equal(child.exitCode, null, 'sidecar process stayed up after over-limit body');
    assert.equal(result.error, undefined, `expected HTTP 413, got ${result.error || 'no error'}`);
    assert.match(result.response, /^HTTP\/1\.1 413 /);
    assert.match(result.response, /Connection: close/i);
    assert.ok(
      result.sent < payload.length,
      `expected the upload to be cut off, sent ${result.sent} of ${payload.length}`,
    );
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
  });
});

test('over-limit render body returns 413 instead of resetting the connection', async () => {
  await withSidecar(async ({ port, child }) => {
    const payload = Buffer.alloc(4096 + 8 * 1024, 0x78);
    const result = await postOverLimit(port, '/render', payload);
    assert.equal(child.exitCode, null, 'sidecar process stayed up after over-limit render body');
    assert.equal(result.error, undefined, `expected HTTP 413, got ${result.error || 'no error'}`);
    assert.match(result.response, /^HTTP\/1\.1 413 /);
    assert.match(result.response, /Connection: close/i);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
  });
});

test('status server keep-alive timeout defaults to 65s and accepts an env override', async () => {
  await withSidecar(async ({ port }) => {
    const raw = await rawRequest(
      port,
      'GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n',
    );
    assert.match(raw, /Keep-Alive: timeout=65/i);
  });
  await withSidecar(
    async ({ port }) => {
      const raw = await rawRequest(
        port,
        'GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n',
      );
      assert.match(raw, /Keep-Alive: timeout=8/i);
    },
    { AXLE_KEEPALIVE_TIMEOUT_MS: '8000', AXLE_HEADERS_TIMEOUT_MS: '12000' },
  );
});
