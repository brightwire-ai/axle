import assert from 'node:assert/strict';
import test from 'node:test';
import { RenderAuth } from '../src/auth.js';
import { RenderError } from '../src/errors.js';
import { FairScheduler } from '../src/scheduler.js';
import { createRenderServer } from '../src/server.js';
import { keys, renderToken } from './helpers.js';

const SECRET_SOURCE = 'flowchart LR\n  payroll[Confidential payroll export] --> bank';

async function harness(overrides = {}) {
  const lines = [];
  const calls = [];
  const server = createRenderServer({
    auth: new RenderAuth({ keys: [keys.publicKey] }),
    scheduler: new FairScheduler({ concurrency: 2 }),
    mermaid: {
      render: async (req) => {
        calls.push(['mermaid', req]);
        return {
          artifact: {
            mimeType: 'image/png',
            data: Buffer.from('png-bytes'),
            width: 20,
            height: 10,
          },
          preview: { mimeType: 'image/png', data: Buffer.from('prev'), width: 10, height: 5 },
          checks: [{ id: 'edge_crossing', severity: 'warn', message: '1 edge crossing' }],
          summary: { errors: 0, warnings: 1, nodes: 2, edges: 1 },
          engine: { mermaid: '12.2.0' },
        };
      },
    },
    html: {
      render: async (req) => {
        calls.push(['html', req]);
        return {
          artifact: { mimeType: 'application/pdf', data: Buffer.from('%PDF-1.7'), pages: 2 },
          previews: [
            { page: 1, mimeType: 'image/png', data: Buffer.from('p1'), width: 848, height: 1200 },
          ],
          engine: { gotenberg: '8.39.0' },
        };
      },
    },
    audit: (event, fields) => lines.push({ event, ...fields }),
    ...overrides,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token = renderToken()) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  return { server, base, post, lines, calls, close: () => new Promise((r) => server.close(r)) };
}

test('mermaid render: artifact, preview, checks, hash and timings; audit line has no content', async () => {
  const h = await harness();
  try {
    const res = await h.post('/v1/mermaid', { tenant: 'acme', source: SECRET_SOURCE });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.tenant, 'acme');
    assert.equal(body.caller, 'agent');
    assert.equal(Buffer.from(body.artifact.base64, 'base64').toString(), 'png-bytes');
    assert.equal(body.preview.width, 10);
    assert.equal(body.checks[0].id, 'edge_crossing');
    assert.match(body.sourceSha256, /^[0-9a-f]{64}$/);
    const line = h.lines.find((l) => l.event === 'render.performed');
    assert.equal(line.tenant, 'acme');
    assert.equal(line.actor, 'hub-agent:elena');
    assert.equal(line.kind, 'mermaid');
    assert.equal(line.sourceSha256, body.sourceSha256);
    assert.doesNotMatch(JSON.stringify(h.lines), /payroll|png-bytes/i, 'never content');
  } finally {
    await h.close();
  }
});

test('cross-tenant body, missing token and wrong audience are refused before any engine runs', async () => {
  const h = await harness();
  try {
    const cross = await h.post('/v1/mermaid', { tenant: 'globex', source: 'graph TD;a-->b' });
    assert.equal(cross.status, 403);
    assert.equal((await cross.json()).code, 'tenant_mismatch');
    const moduleCross = await h.post(
      '/v1/html',
      { tenant: 'globex', html: '<p/>' },
      renderToken({ caller: 'module' }),
    );
    assert.equal(moduleCross.status, 403);
    const none = await h.post('/v1/mermaid', { tenant: 'acme', source: 'graph TD;a-->b' }, '');
    assert.equal(none.status, 401);
    const aud = await h.post(
      '/v1/mermaid',
      { tenant: 'acme', source: 'graph TD;a-->b' },
      renderToken({ aud: 'axle-governed-gateway' }),
    );
    assert.equal(aud.status, 401);
    assert.equal(h.calls.length, 0);
    assert.ok(h.lines.every((l) => l.event === 'render.refused'));
  } finally {
    await h.close();
  }
});

test('html render returns the PDF and page previews; module callers ride the batch lane', async () => {
  const lanes = [];
  const scheduler = new FairScheduler({ concurrency: 2 });
  const run = scheduler.run.bind(scheduler);
  scheduler.run = (job, fn) => {
    lanes.push(job.lane);
    return run(job, fn);
  };
  const h = await harness({ scheduler });
  try {
    const res = await h.post(
      '/v1/html',
      { tenant: 'acme', html: '<h1>Invoice</h1>', previews: 1 },
      renderToken({ caller: 'module', actor: 'module:akaunting' }),
    );
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.artifact.mimeType, 'application/pdf');
    assert.equal(body.artifact.pages, 2);
    assert.equal(body.previews[0].page, 1);
    assert.deepEqual(lanes, ['batch']);
    assert.equal(h.lines[0].actor, 'module:akaunting');
  } finally {
    await h.close();
  }
});

test('typed errors pass through; unknown crashes are a generic 500 without detail', async () => {
  const h = await harness({
    mermaid: {
      render: async (req) => {
        if (req.source.includes('bad'))
          throw new RenderError(422, 'parse_error', 'Parse error on line 1');
        throw new Error('secret internal path /app/x');
      },
    },
  });
  try {
    const parse = await h.post('/v1/mermaid', { tenant: 'acme', source: 'bad' });
    assert.deepEqual(await parse.json(), { error: 'Parse error on line 1', code: 'parse_error' });
    const crash = await h.post('/v1/mermaid', { tenant: 'acme', source: 'graph TD;a-->b' });
    assert.equal(crash.status, 500);
    assert.doesNotMatch(JSON.stringify(await crash.json()), /secret internal/);
    const bad = await h.post('/v1/mermaid', { tenant: 'acme', source: 'graph', format: 'gif' });
    assert.equal((await bad.json()).code, 'invalid_request');
  } finally {
    await h.close();
  }
});

test('health, readiness and unknown routes', async () => {
  const h = await harness({ ready: async () => false });
  try {
    assert.equal((await fetch(`${h.base}/healthz`)).status, 200);
    assert.equal((await fetch(`${h.base}/readyz`)).status, 503);
    assert.equal((await fetch(`${h.base}/v1/other`, { method: 'POST' })).status, 404);
  } finally {
    await h.close();
  }
});
