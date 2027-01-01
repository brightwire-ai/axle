const test = require('node:test');
const assert = require('node:assert');
const {
  buildIngestPayload,
  parseDocumentCount,
  computeOrphans,
  indexBySource,
  _authHeaders,
  fingerprintsBySource,
  isUnchanged,
  listAllDocuments,
  listDocuments,
} = require('../src/ragClient');

test('buildIngestPayload matches the rag-api contract and strips NUL', () => {
  const p = buildIngestPayload({
    name: 'doc\u0000',
    source: 'gs://b/o',
    collection: 'docs',
    chunks: ['a\u0000b'],
    contentHash: 'h',
    extra: { object: 'o' },
  });
  assert.deepStrictEqual(p, {
    document_name: 'doc',
    source: 'gs://b/o',
    metadata: { collection: 'docs', content_hash: 'h', object: 'o' },
    chunks: ['ab'],
  });
});

test('buildIngestPayload v2: chunk objects and document fields', () => {
  const p = buildIngestPayload({
    name: 'd',
    source: 's',
    collection: 'docs',
    chunker: 'v2',
    title: 'T',
    url: 'https://u',
    modifiedAt: '2026-09-27T00:00:00Z',
    acl: { visibility: 'tenant' },
    chunks: [{ text: 'a', sectionPath: 'S', page: 2, tokenCount: 1 }],
  });
  assert.deepStrictEqual(p.chunks, [{ text: 'a', section_path: 'S', page: 2, token_count: 1 }]);
  assert.strictEqual(p.metadata.chunker, 'v2');
  assert.deepStrictEqual(
    [p.title, p.url, p.modified_at, p.acl],
    ['T', 'https://u', '2026-09-27T00:00:00Z', { visibility: 'tenant' }],
  );
  assert.ok(!('title' in buildIngestPayload({ name: 'd', chunks: ['x'] })), 'v1 payload unchanged');
});

test('isUnchanged needs hash, chunker and embed profile to match', () => {
  const fp = fingerprintsBySource([
    { source: 's', embed_profile: 'm/768/default', metadata: { content_hash: 'h', chunker: 'v2' } },
  ]).get('s');
  assert.ok(isUnchanged(fp, { hash: 'h', chunker: 'v2', embedProfile: 'm/768/default' }));
  assert.ok(!isUnchanged(fp, { hash: 'x', chunker: 'v2', embedProfile: 'm/768/default' }));
  assert.ok(!isUnchanged(fp, { hash: 'h', chunker: 'v3', embedProfile: 'm/768/default' }));
  assert.ok(!isUnchanged(fp, { hash: 'h', chunker: 'v2', embedProfile: 'm/768/doc' }));
  assert.ok(
    isUnchanged(fp, { hash: 'h', chunker: 'v2', embedProfile: undefined }),
    'unknown API profile: hash decides',
  );
});

test('parseDocumentCount handles array and garbage', () => {
  assert.strictEqual(parseDocumentCount(JSON.stringify([{ id: 1 }, { id: 2 }])), 2);
  assert.strictEqual(parseDocumentCount('nope'), null);
});

test('computeOrphans is collection-scoped', () => {
  const docs = [
    { id: 'a', source: 's1', metadata: { collection: 'docs' } },
    { id: 'b', source: 's2', metadata: { collection: 'docs' } },
    { id: 'c', source: 's3', metadata: { collection: 'files' } },
    { id: 'd', source: 's4' },
  ];
  assert.deepStrictEqual(computeOrphans(docs, new Set(['s1']), 'docs'), ['b']);
  assert.strictEqual(indexBySource(docs).get('s1'), undefined);
});

test('listDocuments pages until a short page', async () => {
  process.env.RAG_API_TOKEN = process.env.RAG_API_TOKEN || 'tok';
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const parsed = new URL(url);
    const offset = Number(parsed.searchParams.get('offset') || 0);
    const limit = Number(parsed.searchParams.get('limit') || 0);
    assert.strictEqual(limit, 1000);
    const page =
      offset === 0 ? Array.from({ length: 1000 }, (_, i) => ({ id: String(i) })) : [{ id: 'last' }];
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(page),
    };
  };
  const docs = await listDocuments('http://rag', { fetchImpl });
  assert.strictEqual(docs.length, 1001);
  assert.strictEqual(docs[1000].id, 'last');
  assert.strictEqual(calls.length, 2);
});

test('listAllDocuments requests unembedded rows and access_all on every page', async () => {
  process.env.RAG_API_TOKEN = process.env.RAG_API_TOKEN || 'tok';
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return { ok: true, status: 200, text: async () => '[]' };
  };
  const docs = await listAllDocuments('http://rag', { fetchImpl });
  assert.deepStrictEqual(docs, []);
  assert.strictEqual(calls.length, 1);
  const parsed = new URL(calls[0]);
  assert.strictEqual(parsed.searchParams.get('include_unembedded'), 'true');
  assert.strictEqual(parsed.searchParams.get('access_all'), 'true');
  assert.strictEqual(parsed.searchParams.get('limit'), '1000');
  assert.strictEqual(parsed.searchParams.get('offset'), '0');
});

test('auth header is mandatory', () => {
  const prev = process.env.RAG_API_TOKEN;
  delete process.env.RAG_API_TOKEN;
  assert.throws(() => _authHeaders(), /RAG_API_TOKEN/);
  process.env.RAG_API_TOKEN = 'tok';
  assert.strictEqual(_authHeaders().Authorization, 'Bearer tok');
  if (prev) process.env.RAG_API_TOKEN = prev;
  else delete process.env.RAG_API_TOKEN;
});
