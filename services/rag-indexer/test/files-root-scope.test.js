// Local files source stays inside the configured root: symlink files and resolved
// paths outside the root are skipped.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const files = require('../src/sources/files');

function fakeRag(ingested) {
  return async (url, opts = {}) => {
    const u = String(url);
    const ok = (body) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    if (u.endsWith('/ingest')) {
      ingested.push(JSON.parse(opts.body));
      return ok({});
    }
    if (u.includes('/documents')) return ok([]);
    throw new Error(`unexpected ${opts.method || 'GET'} ${u}`);
  };
}

test('files: a symlink to a file outside the root is not indexed', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-files-scope-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(
    path.join(root, 'handbook.md'),
    '# Handbook\n\nInside the configured files root. '.repeat(4),
  );
  const secret = path.join(outside, 'secret.md');
  fs.writeFileSync(secret, '# Secret\n\nThis file lives outside the configured root. '.repeat(4));
  fs.symlinkSync(secret, path.join(root, 'link.md'));

  const ingested = [];
  const logs = [];
  const prev = process.env.RAG_API_TOKEN;
  process.env.RAG_API_TOKEN = 'tok';
  try {
    const result = await files.run({
      filesRoot: root,
      filesCollection: 'files',
      ragUrl: 'http://rag',
      log: (m) => logs.push(String(m)),
      fetchImpl: fakeRag(ingested),
    });
    const names = ingested.map((d) => d.document_name);
    assert.deepStrictEqual(names, ['handbook.md']);
    assert.ok(!JSON.stringify(ingested).includes('outside the configured root'));
    assert.ok(result.skipped >= 1);
    assert.ok(
      logs.some((m) => m.includes('symlink_skipped')),
      'skip reason is logged',
    );
  } finally {
    if (prev === undefined) delete process.env.RAG_API_TOKEN;
    else process.env.RAG_API_TOKEN = prev;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('files: a resolved path outside the root is refused even when the name looks local', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-files-realpath-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(
    path.join(root, 'kept.md'),
    '# Kept\n\nA regular file under the root. '.repeat(4),
  );
  fs.writeFileSync(
    path.join(outside, 'escaped.md'),
    '# Escaped\n\nResolved content must stay unread. '.repeat(4),
  );
  fs.symlinkSync(path.join(outside, 'escaped.md'), path.join(root, 'escaped.md'));

  const ingested = [];
  const prev = process.env.RAG_API_TOKEN;
  process.env.RAG_API_TOKEN = 'tok';
  try {
    await files.run({
      filesRoot: root,
      ragUrl: 'http://rag',
      fetchImpl: fakeRag(ingested),
    });
    assert.deepStrictEqual(
      ingested.map((d) => d.document_name),
      ['kept.md'],
    );
  } finally {
    if (prev === undefined) delete process.env.RAG_API_TOKEN;
    else process.env.RAG_API_TOKEN = prev;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
