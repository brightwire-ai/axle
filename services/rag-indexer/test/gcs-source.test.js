// gcs source against a fake Storage JSON API + fake rag-api: incremental skip, ingest v2 payload,
// exclusions, eval file, re-embed on chunker/profile change, reconcile guard. No network.
const test = require('node:test');
const assert = require('node:assert');
const gcsSource = require('../src/sources/gcs');
const { htmlToText, stripFrontMatter, isIndexable } = require('../src/extractors/text');
const { computeContentHash } = require('../src/contentHash');

function fakeFetch(objects, indexed, calls, { profile = 'text-embedding-005/768/default' } = {}) {
  return async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method, body: opts.body ? JSON.parse(opts.body) : undefined });
    const ok = (body, json = true) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => (json ? JSON.stringify(body) : body),
      arrayBuffer: async () => Buffer.from(body),
    });
    if (u.includes('/storage/v1/b/bkt/o?'))
      return ok({
        items: objects.map((o) => ({
          name: o.name,
          size: String(o.body.length),
          updated: '2026-09-27T00:00:00Z',
        })),
      });
    if (u.includes('/storage/v1/b/bkt/o/')) {
      const name = decodeURIComponent(u.split('/o/')[1].split('?')[0]);
      return ok(objects.find((o) => o.name === name).body, false);
    }
    if (u.endsWith('/health')) return ok({ embed_profile: profile });
    if (u.includes('/documents?include_unembedded=true&access_all=true') && method === 'GET')
      return ok(indexed);
    if (u.endsWith('/ingest')) return { ok: true, status: 200, text: async () => '{}' };
    if (u.endsWith('/eval/questions')) return ok({ upserted: 1, removed: 0 });
    if (u.includes('/documents/') && method === 'DELETE') return { ok: true, status: 200 };
    throw new Error(`unexpected ${method} ${u}`);
  };
}

const BODY =
  '---\ntitle: Intro page\n---\n# Intro page\n\n' +
  'Axle canary docs describe the pilot. '.repeat(20);
const fp = (body, extra = {}) => ({
  collection: 'docs',
  content_hash: computeContentHash(stripFrontMatter(body)),
  chunker: 'v2',
  ...extra,
});

function env(extra = {}) {
  process.env.RAG_API_TOKEN = 'tok';
  process.env.RAG_RECONCILE = 'true';
  process.env.RAG_INCREMENTAL = 'true';
  delete process.env.RAG_FORCE_REINDEX;
  delete process.env.GCS_EXCLUDE;
  delete process.env.GCS_URL_BASE;
  Object.assign(process.env, extra);
}

async function runWith(objects, indexed, opts = {}) {
  const calls = [];
  const r = await gcsSource.run({
    ragUrl: 'http://rag',
    gcsBucket: 'bkt',
    log: () => {},
    fetchImpl: fakeFetch(objects, indexed, calls, opts),
    tokenFn: async () => 't',
  });
  return { r, calls, ingests: calls.filter((c) => c.url.endsWith('/ingest')).map((c) => c.body) };
}

test('indexes markdown objects, skips unchanged by fingerprint, reconciles orphans', async () => {
  env();
  const objects = [
    { name: 'documents/intro.md', body: BODY },
    {
      name: 'documents/new.md',
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      body: '# Invoices\n\n' + 'Brand new content about invoices. '.repeat(10),
    },
    { name: 'documents/image.png', body: 'binary' },
  ];
  const indexed = [
    {
      id: 'keep',
      source: 'gs://bkt/documents/intro.md',
      embed_profile: 'text-embedding-005/768/default',
      metadata: fp(BODY),
    },
    { id: 'gone', source: 'gs://bkt/documents/old.md', metadata: { collection: 'docs' } },
    { id: 'other', source: 'file:///x', metadata: { collection: 'files' } },
  ];
  const { r, calls, ingests } = await runWith(objects, indexed);
  assert.deepStrictEqual(
    {
      indexed: r.indexed,
      unchanged: r.unchanged,
      skipped: r.skipped,
      reconciled: r.reconciled,
      total: r.total,
    },
    { indexed: 1, unchanged: 1, skipped: 0, reconciled: 1, total: 2 },
  );
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/documents/gone')));
  assert.ok(!calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/documents/other')));
  const p = ingests[0];
  assert.strictEqual(p.document_name, 'new.md');
  assert.strictEqual(p.title, 'Invoices');
  assert.strictEqual(p.modified_at, '2026-09-27T00:00:00Z');
  assert.strictEqual(p.metadata.chunker, 'v2');
  assert.ok(p.chunks[0].text.startsWith('Invoices\n\n'), 'context header carries the title');
  assert.strictEqual(typeof p.chunks[0].token_count, 'number');
});

test('a chunker or embed-profile change re-embeds an unchanged text', async () => {
  env();
  const objects = [{ name: 'documents/intro.md', body: BODY }];
  const oldChunker = [
    {
      id: 'k',
      source: 'gs://bkt/documents/intro.md',
      embed_profile: 'text-embedding-005/768/default',
      metadata: fp(BODY, { chunker: undefined }),
    },
  ];
  assert.strictEqual((await runWith(objects, oldChunker)).r.indexed, 1);
  const current = [
    {
      id: 'k',
      source: 'gs://bkt/documents/intro.md',
      embed_profile: 'text-embedding-005/768/default',
      metadata: fp(BODY),
    },
  ];
  assert.strictEqual((await runWith(objects, current)).r.unchanged, 1);
  assert.strictEqual(
    (await runWith(objects, current, { profile: 'text-embedding-005/768/doc' })).r.indexed,
    1,
  );
});

test('wiki scaffolding and generated files are excluded; eval file becomes curated questions', async () => {
  env();
  const long = 'Real content paragraph for the wiki page. '.repeat(5);
  const objects = [
    { name: 'documents/wiki/page.md', body: long },
    { name: 'documents/wiki/README.md', body: long },
    {
      name: 'documents/wiki/_category_.json',
      body: '{"label": "Wiki", "position": 1, "padding": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}',
    },
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    { name: 'documents/samples/deck.motion.json', body: '{"frames": [' + '1,'.repeat(40) + '1]}' },
    {
      name: 'documents/rag-eval.yaml',
      body: 'questions:\n  - question: What does the wiki page say?\n    expected: wiki/page.md\n',
    },
  ];
  const { r, calls, ingests } = await runWith(objects, []);
  assert.strictEqual(r.indexed, 1);
  assert.strictEqual(r.excluded, 3);
  assert.deepStrictEqual(
    ingests.map((p) => p.document_name),
    ['wiki/page.md'],
  );
  const ev = calls.find((c) => c.url.endsWith('/eval/questions'));
  assert.deepStrictEqual(ev.body, {
    questions: [
      {
        question: 'What does the wiki page say?',
        expected_source: 'gs://bkt/documents/wiki/page.md',
        expected_doc_name: null,
        tags: { origin: 'curated' },
      },
    ],
    replace_origin: 'curated',
  });
  assert.strictEqual(r.eval_questions, 1);
});

test('skip reasons are counted', async () => {
  env({ GCS_EXCLUDE: '' });
  const objects = [
    { name: 'documents/short.md', body: 'tiny' },
    { name: 'documents/broken.pdf', body: 'not a pdf at all' },
  ];
  const { r } = await runWith(objects, []);
  assert.strictEqual(r.skipped, 2);
  assert.strictEqual(r.skip_reasons.too_short, 1);
  assert.strictEqual(r.skip_reasons.extract_failed, 1);
});

test('reconcile refuses to run on an empty live listing', async () => {
  env();
  const { r, calls } = await runWith(
    [],
    [{ id: 'x', source: 'gs://bkt/documents/a.md', metadata: { collection: 'docs' } }],
  );
  assert.strictEqual(r.reconciled, 0);
  assert.ok(!calls.some((c) => c.method === 'DELETE'));
});

test('exclude globs', () => {
  const ex = gcsSource.makeExcluder(gcsSource.DEFAULT_EXCLUDE);
  assert.ok(
    ex('wiki/README.md') &&
      ex('a/wiki/README.md') &&
      ex('x/_category_.json') &&
      ex('s/d.motion.json') &&
      ex('x/.keep'),
  );
  assert.ok(ex('x/deck.motion.html') && ex('s/loop.scene.html'));
  assert.ok(!ex('README.md') && !ex('wiki/page.md') && !ex('x/deck.html'));
});

test('text helpers', () => {
  assert.strictEqual(htmlToText('<p>Hi &amp; <b>bye</b></p><script>x()</script>'), 'Hi & bye');
  assert.ok(isIndexable('a/b.pdf') && isIndexable('c.MD') && !isIndexable('x.png'));
});
