import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { MAX_BYTES, RagStatus, toDocuments } from '../src/ragstatus.js';

const status = {
  version: '0.4.0',
  tenant: 'canary',
  collections: {
    docs: {
      documents: 33,
      unembedded_documents: 0,
      embedded_chunks: 120,
      last_updated: '2026-09-27T03:18:09+00:00',
    },
  },
  totals: { documents: 33, unembedded_documents: 0, embedded_chunks: 120 },
  sources: {
    gcs: {
      last_run_at: '2026-09-27T08:00:00Z',
      last_ok_at: '2026-09-27T08:00:00Z',
      counts: { indexed: 2, unchanged: 31 },
      error: null,
      cursor: null,
    },
  },
  eval: { questions: 32, last_runs: [{ mode: 'hybrid', recall_at_5: 0.94, mrr: 0.79 }] },
  search: { default_mode: 'hybrid', rerank_provider: 'none' },
  embedding: { model: 'text-embedding-005', profile: 'text-embedding-005/768/default' },
};

function serve(handler) {
  return new Promise((resolve) => {
    const srv = createServer(handler);
    srv.listen(0, '127.0.0.1', () =>
      resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/status` }),
    );
  });
}

test('toDocuments keeps the telemetry fields and drops the rest', () => {
  const d = toDocuments(status);
  assert.deepEqual(Object.keys(d), [
    'version',
    'collections',
    'totals',
    'sources',
    'eval',
    'search',
    'embedding',
  ]);
  assert.equal(d.eval.questions, 32);
  assert.equal(d.tenant, undefined);
  assert.equal(toDocuments(null), null);
});

test('toDocuments stays under 8 KiB: long source fields first, then runs, then counts', () => {
  const big = structuredClone(status);
  for (let i = 0; i < 15; i++)
    big.sources[`src${i}`] = {
      error: 'x'.repeat(500),
      cursor: 'c'.repeat(300),
      counts: { indexed: i },
    };
  big.eval.last_runs = Array.from({ length: 20 }, (_, i) => ({ mode: 'hybrid', i }));
  const d = toDocuments(big);
  assert.ok(Buffer.byteLength(JSON.stringify(d)) <= MAX_BYTES);
  assert.ok(d.sources.src0.error.length <= 120);
  assert.equal(d.collections.docs.documents, 33);
  const huge = structuredClone(big);
  for (let i = 0; i < 400; i++)
    huge.sources[`more${i}`] = { counts: { indexed: i }, last_run_at: '2026-09-27T08:00:00Z' };
  const h = toDocuments(huge);
  assert.ok(Buffer.byteLength(JSON.stringify(h)) <= MAX_BYTES);
  assert.equal(typeof h.sources.truncated, 'number');
});

test('RagStatus fetches with the bearer and returns documents', async () => {
  let auth;
  const { srv, url } = await serve((req, res) => {
    auth = req.headers.authorization;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(status));
  });
  try {
    const d = await new RagStatus({ url, token: 'tok' }).documents();
    assert.equal(auth, 'Bearer tok');
    assert.equal(d.totals.documents, 33);
  } finally {
    srv.close();
  }
});

test('RagStatus failures return null (HTTP error, timeout, disabled)', async () => {
  const { srv, url } = await serve((req, res) => {
    if (req.url === '/slow') return;
    res.statusCode = 500;
    res.end('{}');
  });
  try {
    const rs = new RagStatus({ url, token: 'tok' });
    assert.equal(await rs.documents(), null);
    assert.match(rs.lastError, /HTTP 500/);
    const slow = new RagStatus({
      url: url.replace('/status', '/slow'),
      token: 'tok',
      timeoutMs: 200,
    });
    assert.equal(await slow.documents(), null);
    assert.match(slow.lastError, /timed out/);
    assert.equal(await new RagStatus({ url: '', token: 'tok' }).documents(), null);
    assert.equal(new RagStatus({ url, token: '' }).enabled, false);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test('config: RAG_STATUS_URL with RAG_API_TOKEN or the variable named by RAG_TOKEN_ENV', () => {
  const base = { AXLE_TENANT_SLUG: 'canary', AXLE_CONTROL_API_URL: 'http://c' };
  assert.deepEqual(loadConfig(base).rag, { statusUrl: '', token: '', timeoutMs: 3000 });
  assert.equal(
    loadConfig({ ...base, RAG_STATUS_URL: 'http://r/status', RAG_API_TOKEN: 't' }).rag.token,
    't',
  );
  assert.equal(loadConfig({ ...base, RAG_TOKEN_ENV: 'OTHER', OTHER: 'o' }).rag.token, 'o');
});
