// Local files source: a complete listing removes rows for files deleted from disk.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const files = require('../src/sources/files');

test('files: a complete listing deletes indexed rows for files removed from disk', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-files-'));
  const kept = path.join(root, 'kept.md');
  fs.writeFileSync(kept, '# Kept\n\nThis local file stays on disk for the crawl.\n');
  const keptSource = files.sourceUriFor({
    root,
    filePath: kept,
    collection: 'files',
    sourceRootMap: new Map(),
  });
  const goneSource = `file://${path.join(root, 'gone.md')}`;
  const calls = { deletes: [], ingest: [] };
  const indexed = [
    {
      id: 'keep-id',
      source: keptSource,
      metadata: { collection: 'files', content_hash: 'old' },
    },
    { id: 'gone-id', source: goneSource, metadata: { collection: 'files' } },
    { id: 'other-id', source: 'file:///other/x.md', metadata: { collection: 'docs' } },
  ];
  const prev = { ...process.env };
  process.env.RAG_API_TOKEN = 'tok';
  process.env.RAG_INCREMENTAL = 'false';
  process.env.RAG_RECONCILE = 'true';
  process.env.RAG_FORCE_REINDEX = 'true';
  try {
    const result = await files.run({
      filesRoot: root,
      filesCollection: 'files',
      ragUrl: 'http://rag',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const ok = (body) => ({
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        });
        if (u.includes('/documents?')) return ok(indexed);
        if (u.endsWith('/ingest')) {
          calls.ingest.push(JSON.parse(opts.body));
          return ok({});
        }
        if (opts.method === 'DELETE') {
          calls.deletes.push(u.split('/').pop());
          return ok({});
        }
        throw new Error(`unexpected ${opts.method || 'GET'} ${u}`);
      },
    });
    assert.strictEqual(result.reconciled, 1);
    assert.deepStrictEqual(calls.deletes, ['gone-id']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('files: an existing root with no indexable files skips deletion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-files-empty-'));
  const calls = { deletes: [] };
  const prev = { ...process.env };
  process.env.RAG_API_TOKEN = 'tok';
  process.env.RAG_RECONCILE = 'true';
  try {
    const result = await files.run({
      filesRoot: root,
      filesCollection: 'files',
      ragUrl: 'http://rag',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const ok = (body) => ({
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        });
        if (u.includes('/documents?'))
          return ok([
            { id: 'gone-id', source: 'file:///gone.md', metadata: { collection: 'files' } },
          ]);
        if (opts.method === 'DELETE') {
          calls.deletes.push(u);
          return ok({});
        }
        throw new Error(`unexpected ${opts.method || 'GET'} ${u}`);
      },
    });
    assert.strictEqual(result.reconciled, 0);
    assert.deepStrictEqual(calls.deletes, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('files: a missing root is an incomplete listing and does not reconcile', async () => {
  const missing = path.join(os.tmpdir(), `rag-files-missing-${Date.now()}`);
  const calls = { deletes: [] };
  const prev = { ...process.env };
  process.env.RAG_API_TOKEN = 'tok';
  process.env.RAG_RECONCILE = 'true';
  try {
    const result = await files.run({
      filesRoot: missing,
      filesCollection: 'files',
      ragUrl: 'http://rag',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const ok = (body) => ({
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        });
        if (u.includes('/documents?'))
          return ok([
            { id: 'gone-id', source: 'file:///gone.md', metadata: { collection: 'files' } },
          ]);
        if (opts.method === 'DELETE') {
          calls.deletes.push(u);
          return ok({});
        }
        throw new Error(`unexpected ${opts.method || 'GET'} ${u}`);
      },
    });
    assert.strictEqual(result.reconciled, 0);
    assert.deepStrictEqual(calls.deletes, []);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
