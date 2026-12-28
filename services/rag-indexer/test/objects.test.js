// Docs-bucket source on the objects interface (plan unit A3): the same run against a fake Blob endpoint with an
// az:// GCS_BUCKET (sources keyed az://<account>/<container>/<key>, Entra token as the bearer, List Blobs paging),
// and the bucket-value forms. src/objects is a byte-identical copy of tools/objects/node.
const test = require('node:test');
const assert = require('node:assert');
const gcsSource = require('../src/sources/gcs');

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const BODY = '# Intro page\n\n' + 'Axle docs describe the pilot in plain words. '.repeat(20);

// biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
function ragFetch(storage, calls) {
  return async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('http://rag')) {
      calls.push({
        url: u,
        method: opts.method || 'GET',
        body: opts.body ? JSON.parse(opts.body) : undefined,
      });
      const ok = (body) => ({
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      });
      if (u.endsWith('/health')) return ok({ embed_profile: 'p' });
      if (u.includes('/documents?')) return ok([]);
      if (u.endsWith('/ingest')) return ok({});
      if (u.endsWith('/eval/questions')) return ok({ upserted: 1, removed: 0 });
      throw new Error(`unexpected ${u}`);
    }
    return fetch(url, opts);
  };
}

test('az:// docs container: lists with marker paging, downloads with the Entra token, keys sources by object URL', async () => {
  const { fakeStorage } = await import('./fake-storage.mjs');
  const s = await fakeStorage({ token: 'entra-objects' });
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      RAG_API_TOKEN: 'tok',
      RAG_RECONCILE: 'false',
      RAG_INCREMENTAL: 'true',
      AZURE_BLOB_ENDPOINT: s.blobEndpoint,
    });
    delete process.env.GCS_EXCLUDE;
    for (const name of ['documents/intro.md', 'documents/guide/setup.md', 'documents/notes.md']) {
      s.objects.set(`stax1prod/acme-docs/${name}`, {
        data: Buffer.from(BODY.replace('Intro page', name)),
        contentType: 'text/markdown',
      });
    }
    s.objects.set('stax1prod/acme-docs/documents/rag-eval.yaml', {
      data: Buffer.from('questions:\n  - question: What is the pilot?\n    expected: intro.md\n'),
      contentType: 'text/yaml',
    });
    s.objects.set('stax1prod/acme-docs/other/skip.md', {
      data: Buffer.from(BODY),
      contentType: 'text/markdown',
    });
    const calls = [];
    const r = await gcsSource.run({
      ragUrl: 'http://rag',
      gcsBucket: 'az://stax1prod/acme-docs',
      log: () => {},
      fetchImpl: ragFetch(s, calls),
      tokenFn: async () => 'entra-objects',
    });
    assert.strictEqual(r.indexed, 3);
    const ingests = calls.filter((c) => c.url.endsWith('/ingest')).map((c) => c.body);
    assert.deepStrictEqual(ingests.map((p) => p.source).sort(), [
      'az://stax1prod/acme-docs/documents/guide/setup.md',
      'az://stax1prod/acme-docs/documents/intro.md',
      'az://stax1prod/acme-docs/documents/notes.md',
    ]);
    const evalCall = calls.find((c) => c.url.endsWith('/eval/questions'));
    assert.strictEqual(
      evalCall.body.questions[0].expected_source,
      'az://stax1prod/acme-docs/documents/intro.md',
    );
    const blob = s.requests.filter((q) => q.path.startsWith('/blob/'));
    assert.ok(blob.filter((q) => q.query.comp === 'list').length >= 2, 'paged with markers');
    assert.ok(
      blob.every(
        (q) =>
          q.headers.authorization === 'Bearer entra-objects' &&
          q.headers['x-ms-version'] === '2024-11-04',
      ),
    );
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await s.close();
  }
});

test('bucket values: a bare name is gs://, object URLs pass through', () => {
  assert.strictEqual(gcsSource.bucketRoot('example-acme-docs'), 'gs://example-acme-docs');
  assert.strictEqual(gcsSource.bucketRoot('gs://example-acme-docs/'), 'gs://example-acme-docs');
  assert.strictEqual(gcsSource.bucketRoot('az://stax1prod/acme-docs'), 'az://stax1prod/acme-docs');
});
