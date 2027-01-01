import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { parseBindings } from '../src/runtime-config.mjs';

const execFileAsync = promisify(execFile);
const originalRequest = https.request;
const audience = 'axle-mail-service';
const reviewUrl = 'https://kubernetes.default.svc/apis/authentication.k8s.io/v1/tokenreviews';
const maxReviewBytes = 65536;
const maxBodyBytes = 131072;
const caFixture = '-----BEGIN CERTIFICATE-----\nTEST-CA-FIXTURE\n-----END CERTIFICATE-----\n';
const binding = {
  slug: 'pilot',
  tenantId: 'directory',
  mailboxId: 'mailbox',
  receiverServiceAccount: 'system:serviceaccount:platform:worker',
};
const id = 'a'.repeat(64);
const row = { tenant: 'pilot', tenantId: 'directory', mailboxId: 'mailbox', inboundId: id };
const route = `/internal/outlook/pilot/inbound/${id}`;
const okStatus = {
  authenticated: true,
  audiences: [audience],
  user: {
    username: binding.receiverServiceAccount,
    uid: 'uid',
    extra: { 'authentication.kubernetes.io/pod-uid': ['pod-uid'] },
  },
};
const transport = {
  calls: [],
  statusCode: 201,
  body: Buffer.from(JSON.stringify({ status: okStatus })),
  requestError: null,
  responseError: null,
};

function resetTransport() {
  transport.calls = [];
  transport.statusCode = 201;
  transport.body = Buffer.from(JSON.stringify({ status: okStatus }));
  transport.requestError = null;
  transport.responseError = null;
}

function stubHttpsRequest(url, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = url;
    url = options?.href ?? '';
  }
  const req = new EventEmitter();
  req.end = (body) => {
    transport.calls.push({
      url: String(url),
      options,
      body: body == null ? '' : Buffer.from(body).toString('utf8'),
    });
    queueMicrotask(() => {
      if (transport.requestError) {
        req.emit('error', transport.requestError);
        return;
      }
      const res = new EventEmitter();
      res.statusCode = transport.statusCode;
      let destroyed = false;
      res.destroy = (error) => {
        destroyed = true;
        res.emit('error', error ?? new Error('destroyed'));
      };
      callback(res);
      queueMicrotask(() => {
        if (destroyed) return;
        if (transport.responseError) {
          res.emit('error', transport.responseError);
          return;
        }
        res.emit('data', transport.body);
        if (!destroyed) res.emit('end');
      });
    });
  };
  return req;
}

https.request = stubHttpsRequest;
syncBuiltinESMExports();
const { intakeHandler, intakeServer, kubernetesTokenReviewer } = await import(
  '../src/intake-http.mjs'
);
test.after(() => {
  https.request = originalRequest;
  syncBuiltinESMExports();
});

async function tokenFixture(t, contents = '  reviewer-token-one  \n') {
  const dir = await mkdtemp(join(tmpdir(), 'mail-intake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, contents);
  return tokenFile;
}

function paddedJson(object, size) {
  const encoded = JSON.stringify(object);
  const pad = size - Buffer.byteLength(encoded) - ',"pad":""'.length;
  assert.ok(pad >= 0, 'object exceeds target size');
  const padded = `${encoded.slice(0, -1)},"pad":"${'a'.repeat(pad)}"}`;
  assert.equal(Buffer.byteLength(padded), size);
  return padded;
}

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}

function handlerServer({ reviewToken, receiver, ready } = {}) {
  let calls = 0;
  const wrap =
    (fn) =>
    async (...args) => {
      calls++;
      return fn(...args);
    };
  const server = createServer(
    intakeHandler({
      bindings: parseBindings([binding]),
      ready: ready ?? (async () => {}),
      receiver: {
        read: wrap(receiver?.read ?? (async () => row)),
        accept: wrap(receiver?.accept ?? (async (_, value) => value)),
      },
      reviewToken: reviewToken ?? (async () => okStatus),
    }),
  );
  return { server, calls: () => calls };
}

async function readResponse(response) {
  return {
    status: response.status,
    headers: response.headers,
    text: await response.text(),
  };
}

function assertEmptyError(result, status) {
  assert.equal(result.status, status);
  assert.equal(result.text, '{}');
  assert.equal(result.headers.get('cache-control'), 'no-store');
}

test('kubernetesTokenReviewer posts a TokenReview with the configured TLS and timeout', async (t) => {
  resetTransport();
  const tokenFile = await tokenFixture(t);
  const status = await kubernetesTokenReviewer({ ca: caFixture, tokenFile })('caller-token');
  assert.deepEqual(status, okStatus);
  assert.equal(transport.calls.length, 1);
  const call = transport.calls[0];
  const body = JSON.stringify({
    apiVersion: 'authentication.k8s.io/v1',
    kind: 'TokenReview',
    spec: { token: 'caller-token', audiences: [audience] },
  });
  assert.equal(call.url, reviewUrl);
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.ca, caFixture);
  assert.equal(call.options.rejectUnauthorized, true);
  assert.ok(call.options.signal instanceof AbortSignal);
  assert.equal(call.options.headers.authorization, 'Bearer reviewer-token-one');
  assert.equal(call.options.headers['content-type'], 'application/json');
  assert.equal(call.body, body);
  assert.equal(call.options.headers['content-length'], Buffer.byteLength(body));
});

test('kubernetesTokenReviewer rereads a rotated token file and skips a missing file', async (t) => {
  resetTransport();
  const tokenFile = await tokenFixture(t, ' first-token \n');
  const reviewer = kubernetesTokenReviewer({ ca: caFixture, tokenFile });
  await reviewer('caller-token');
  assert.equal(transport.calls[0].options.headers.authorization, 'Bearer first-token');
  await writeFile(tokenFile, '\nsecond-token\t');
  await reviewer('caller-token');
  assert.equal(transport.calls[1].options.headers.authorization, 'Bearer second-token');
  await unlink(tokenFile);
  await assert.rejects(() => reviewer('caller-token'));
  assert.equal(transport.calls.length, 2);
});

test('kubernetesTokenReviewer accepts 200, 201, and a 65536-byte JSON body', async (t) => {
  const reviewer = kubernetesTokenReviewer({
    ca: caFixture,
    tokenFile: await tokenFixture(t, 'reviewer-token'),
  });
  for (const statusCode of [200, 201]) {
    resetTransport();
    transport.statusCode = statusCode;
    assert.deepEqual(await reviewer('caller-token'), okStatus);
  }
  resetTransport();
  transport.body = Buffer.from(paddedJson({ status: okStatus }, maxReviewBytes));
  assert.deepEqual(await reviewer('caller-token'), okStatus);
});

test('kubernetesTokenReviewer rejects failed, invalid, oversized, and broken responses', async (t) => {
  const reviewer = kubernetesTokenReviewer({
    ca: caFixture,
    tokenFile: await tokenFixture(t, 'reviewer-token'),
  });
  for (const arrange of [
    () => {
      transport.statusCode = 500;
    },
    () => {
      transport.statusCode = 403;
    },
    () => {
      transport.body = Buffer.from('{');
    },
    () => {
      transport.body = Buffer.alloc(maxReviewBytes + 1, 0x61);
    },
    () => {
      transport.requestError = new Error('connect failed');
    },
    () => {
      transport.responseError = new Error('response failed');
    },
  ]) {
    resetTransport();
    arrange();
    await assert.rejects(() => reviewer('caller-token'));
  }
});

test('intake returns 503 and skips the receiver when the real reviewer fails', async (t) => {
  const tokenFile = await tokenFixture(t, 'reviewer-token');
  const harness = handlerServer({
    reviewToken: kubernetesTokenReviewer({ ca: caFixture, tokenFile }),
  });
  const base = await listen(harness.server, t);
  for (const arrange of [
    () => {
      resetTransport();
      transport.statusCode = 503;
    },
    () => {
      resetTransport();
      transport.body = Buffer.from('{');
    },
    () => {
      resetTransport();
      transport.requestError = new Error('connect failed');
    },
    async () => {
      resetTransport();
      await unlink(tokenFile);
    },
  ]) {
    await arrange();
    const result = await readResponse(
      await fetch(`${base}${route}`, { headers: { Authorization: 'Bearer opaque-fixture' } }),
    );
    assertEmptyError(result, 503);
    assert.equal(result.text.includes('Authentication'), false);
    assert.equal(result.text.includes('connect'), false);
  }
  assert.equal(harness.calls(), 0);
});

test('intake rejects a review error, a missing user UID, and multiple pod UIDs', async (t) => {
  let authorization = okStatus;
  const harness = handlerServer({ reviewToken: async () => authorization });
  const base = await listen(harness.server, t);
  for (const status of [
    { ...okStatus, error: 'denied' },
    { ...okStatus, user: { ...okStatus.user, uid: '' } },
    {
      ...okStatus,
      user: {
        ...okStatus.user,
        extra: { 'authentication.kubernetes.io/pod-uid': ['pod-a', 'pod-b'] },
      },
    },
  ]) {
    authorization = status;
    assertEmptyError(
      await readResponse(
        await fetch(`${base}${route}`, { headers: { Authorization: 'Bearer opaque-fixture' } }),
      ),
      403,
    );
  }
  assert.equal(harness.calls(), 0);
});

test('intake readiness returns 200 when ready and 503 without exposing a failure', async (t) => {
  let fail = false;
  const harness = handlerServer({
    ready: async () => {
      if (fail) throw new Error('database secret leaked');
    },
  });
  const base = await listen(harness.server, t);
  const ready = await readResponse(await fetch(`${base}/readyz`));
  assert.equal(ready.status, 200);
  assert.equal(ready.text, '{}');
  fail = true;
  const failed = await readResponse(await fetch(`${base}/readyz`));
  assertEmptyError(failed, 503);
  assert.equal(failed.text.includes('database'), false);
  assert.equal(failed.text.includes('secret'), false);
});

test('intake rejects unsupported methods, bearer tokens, and content types', async (t) => {
  const harness = handlerServer();
  const base = await listen(harness.server, t);
  const put = (headers) =>
    fetch(`${base}${route}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer opaque-fixture', ...headers },
      body: JSON.stringify(row),
    });
  assertEmptyError(await readResponse(await fetch(`${base}${route}`, { method: 'POST' })), 405);
  for (const authorization of [
    undefined,
    '',
    'Bearer ',
    'Bearer bad token',
    'Basic opaque-fixture',
    `Bearer ${'a'.repeat(12289)}`,
  ]) {
    const headers = authorization === undefined ? {} : { Authorization: authorization };
    assertEmptyError(await readResponse(await fetch(`${base}${route}`, { headers })), 401);
  }
  assertEmptyError(await readResponse(await put({ 'Content-Type': 'text/plain' })), 415);
  const accepted = await put({ 'Content-Type': 'Application/JSON; charset=utf-8' });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), row);
});

test('intake rejects malformed JSON, JSON null, and envelope mismatches', async (t) => {
  const harness = handlerServer();
  const base = await listen(harness.server, t);
  const put = (body) =>
    fetch(`${base}${route}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer opaque-fixture', 'Content-Type': 'application/json' },
      body,
    });
  assertEmptyError(await readResponse(await put('{')), 400);
  assertEmptyError(await readResponse(await put('null')), 400);
  assertEmptyError(
    await readResponse(await put(JSON.stringify({ ...row, inboundId: 'b'.repeat(64) }))),
    400,
  );
  assertEmptyError(
    await readResponse(await put(JSON.stringify({ ...row, tenantId: 'other-directory' }))),
    400,
  );
});

test('intake rejects a chunked body over 131072 bytes and accepts an exact-size body', async (t) => {
  const harness = handlerServer();
  const base = await listen(harness.server, t);
  const sendChunked = (payload) =>
    fetch(`${base}${route}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer opaque-fixture', 'Content-Type': 'application/json' },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(payload));
          controller.close();
        },
      }),
      duplex: 'half',
    });
  assertEmptyError(
    await readResponse(await sendChunked(paddedJson({ ...row }, maxBodyBytes + 1))),
    413,
  );
  const accepted = await sendChunked(paddedJson({ ...row }, maxBodyBytes));
  assert.equal(accepted.status, 200);
  const stored = await accepted.json();
  assert.equal(stored.inboundId, id);
  assert.equal(stored.tenantId, 'directory');
});

test('intake maps receiver errors to empty JSON responses without leaking text', async (t) => {
  for (const [error, status] of [
    [{ code: 'AXLE_INBOUND_INVALID', message: 'invalid envelope secret' }, 400],
    [{ code: 'AXLE_INBOUND_LIMIT', message: 'hourly limit secret' }, 429],
    [{ code: '23505', message: 'duplicate key secret' }, 409],
    [{ code: 'AXLE_INBOUND_CONFLICT', message: 'conflict secret' }, 409],
    [{ code: 'ECONNRESET', message: 'database secret' }, 503],
  ]) {
    const harness = handlerServer({
      receiver: {
        accept: async () => {
          throw Object.assign(new Error(error.message), { code: error.code });
        },
      },
    });
    const base = await listen(harness.server, t);
    const result = await readResponse(
      await fetch(`${base}${route}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer opaque-fixture', 'Content-Type': 'application/json' },
        body: JSON.stringify(row),
      }),
    );
    assertEmptyError(result, status);
    assert.equal(result.text.includes('secret'), false);
    assert.equal(result.text.includes(error.code), false);
  }
});

test('intakeServer sets TLS 1.2, header limits, timeouts, and serves readiness', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mail-intake-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'key.pem');
  const certFile = join(dir, 'cert.pem');
  await execFileAsync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-keyout',
    keyFile,
    '-out',
    certFile,
    '-days',
    '1',
    '-nodes',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ]);
  const cert = await readFile(certFile);
  const server = intakeServer(
    { cert, key: await readFile(keyFile) },
    {
      bindings: parseBindings([binding]),
      ready: async () => {},
      receiver: { read: async () => row, accept: async (_, value) => value },
      reviewToken: async () => okStatus,
    },
  );
  await listen(server, t);
  assert.equal(server.minVersion, 'TLSv1.2');
  assert.equal(server.maxHeaderSize, 16384);
  assert.equal(server.headersTimeout, 10000);
  assert.equal(server.requestTimeout, 30000);
  const result = await new Promise((resolve, reject) => {
    const req = originalRequest(
      {
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/readyz',
        method: 'GET',
        ca: cert,
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(result.status, 200);
  assert.equal(result.body, '{}');
  assert.equal(result.headers['cache-control'], 'no-store');
});

test('parseBindings rejects invalid lists and accepts positive hourly limits', () => {
  const parsed = parseBindings([{ ...binding, maxTenantPerHour: 2, maxSenderPerHour: 3 }]);
  assert.equal(parsed.get('pilot').maxTenantPerHour, 2);
  assert.equal(parsed.get('pilot').maxSenderPerHour, 3);
  assert.throws(() => parseBindings({}), /Expected an Outlook binding list/);
  assert.throws(() => parseBindings(null), /Expected an Outlook binding list/);
  assert.throws(() => parseBindings([binding, { ...binding }]), /Invalid Outlook intake binding/);
  for (const slug of ['', 'Pilot', '-pilot', 'pilot_one', 'a'.repeat(64)]) {
    assert.throws(() => parseBindings([{ ...binding, slug }]), /Invalid Outlook intake binding/);
  }
  assert.throws(
    () => parseBindings([{ ...binding, mailboxId: '' }]),
    /Invalid Outlook intake binding/,
  );
  assert.throws(
    () => parseBindings([{ ...binding, tenantId: '' }]),
    /Invalid Outlook intake binding/,
  );
  assert.throws(
    () => parseBindings([{ ...binding, receiverServiceAccount: 'platform:worker' }]),
    /Invalid Outlook intake binding/,
  );
  for (const cap of [0, -1, 1.5]) {
    assert.throws(
      () => parseBindings([{ ...binding, maxTenantPerHour: cap }]),
      /Invalid intake limit/,
    );
    assert.throws(
      () => parseBindings([{ ...binding, maxSenderPerHour: cap }]),
      /Invalid intake limit/,
    );
  }
});
