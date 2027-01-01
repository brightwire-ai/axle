const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  safeRel,
  sourceHash,
  shouldSkipRebuild,
  brandCss,
  hasRootDocument,
  sectionSummary,
  builderIdentity,
  makeWritable,
} = require('../build.js');

test('safeRel strips the prefix and rejects traversal or dotfiles', () => {
  assert.strictEqual(safeRel('documents/a/b.md', 'documents/'), 'a/b.md');
  assert.strictEqual(safeRel('documents/../x.md', 'documents/'), null);
  assert.strictEqual(safeRel('documents/.hidden', 'documents/'), null);
  assert.strictEqual(safeRel('documents/', 'documents/'), null);
});

test('shouldSkipRebuild rebuilds a published tree that has no index.html', () => {
  const previous = { sourceHash: 'abc' };
  assert.equal(shouldSkipRebuild(previous, 'abc', undefined, true), true);
  assert.equal(shouldSkipRebuild(previous, 'abc', 'true', true), false);
  assert.equal(shouldSkipRebuild(previous, 'abc', undefined, false), false);
  assert.equal(shouldSkipRebuild(previous, 'other', undefined, false), false);
  assert.equal(shouldSkipRebuild(null, 'abc', undefined, false), false);
});

test('sourceHash is order independent and content sensitive', () => {
  const a = sourceHash([
    { name: 'a', md5Hash: '1' },
    { name: 'b', md5Hash: '2' },
  ]);
  const b = sourceHash([
    { name: 'b', md5Hash: '2' },
    { name: 'a', md5Hash: '1' },
  ]);
  assert.strictEqual(a, b);
  assert.notStrictEqual(
    a,
    sourceHash([
      { name: 'a', md5Hash: 'x' },
      { name: 'b', md5Hash: '2' },
    ]),
  );
});

test('makeWritable lets a read-only scaffold copy be rewritten and removed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-copy-'));
  const source = path.join(root, 'source');
  const copied = path.join(root, 'site');
  try {
    fs.mkdirSync(path.join(source, 'src/css'), { recursive: true });
    fs.writeFileSync(path.join(source, 'src/css/brand.css'), 'old\n');
    const script = path.join(source, 'src/css/tool.sh');
    fs.writeFileSync(script, '#!/bin/sh\n');
    fs.chmodSync(path.join(source, 'src/css/brand.css'), 0o444);
    fs.chmodSync(script, 0o555);
    fs.chmodSync(path.join(source, 'src/css'), 0o555);
    fs.chmodSync(path.join(source, 'src'), 0o555);
    fs.chmodSync(source, 0o555);
    fs.mkdirSync(copied);
    for (const entry of fs.readdirSync(source)) {
      fs.cpSync(path.join(source, entry), path.join(copied, entry), { recursive: true });
    }
    makeWritable(copied);
    assert.strictEqual(fs.statSync(path.join(copied, 'src/css')).mode & 0o777, 0o755);
    assert.strictEqual(fs.statSync(path.join(copied, 'src/css/brand.css')).mode & 0o777, 0o644);
    assert.strictEqual(fs.statSync(path.join(copied, 'src/css/tool.sh')).mode & 0o777, 0o755);
    fs.writeFileSync(path.join(copied, 'src/css/brand.css'), 'new\n');
    assert.strictEqual(fs.readFileSync(path.join(copied, 'src/css/brand.css'), 'utf8'), 'new\n');
  } finally {
    makeWritable(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('makeWritable refuses a symlink root and leaves the target unchanged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-link-'));
  const outside = path.join(root, 'outside');
  const link = path.join(root, 'site');
  try {
    fs.mkdirSync(outside);
    const secret = path.join(outside, 'secret');
    fs.writeFileSync(secret, 'keep\n');
    fs.chmodSync(secret, 0o444);
    fs.symlinkSync(outside, link);
    assert.throws(() => makeWritable(link), /symlink/);
    assert.strictEqual(fs.statSync(secret).mode & 0o777, 0o444);
    assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'keep\n');
  } finally {
    fs.chmodSync(path.join(outside, 'secret'), 0o644);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('brandCss only accepts 6-digit hex', () => {
  assert.match(brandCss({ colors: { primary: '#123456' } }), /--ifm-color-primary: #123456/);
  assert.match(brandCss({ colors: { primary: 'red' } }), /no brand/);
});

test('hasRootDocument detects index, README, and slug root', () => {
  assert.equal(hasRootDocument(['wiki/a.md', 'product-wiki/b.md']), false);
  assert.equal(hasRootDocument(['index.md', 'wiki/a.md']), true);
  assert.equal(hasRootDocument(['index.mdx']), true);
  assert.equal(hasRootDocument(['README.md']), true);
  assert.equal(hasRootDocument(['docs/index.md']), false);
});

test('sectionSummary lists top-level folders with counts', () => {
  const s = sectionSummary(['wiki/a.md', 'wiki/b.md', 'product-wiki/x.md', 'loose.md']);
  assert.deepEqual(s, [
    { id: 'product-wiki', title: 'product-wiki', count: 1 },
    { id: 'wiki', title: 'wiki', count: 2 },
  ]);
});

test('builderIdentity is stable and non-empty when env set', () => {
  assert.equal(builderIdentity({ BUILDER_IMAGE: 'img@sha256:abc' }), 'img@sha256:abc');
  assert.equal(builderIdentity({}), 'unknown');
});

test('local search is a static plugin and freshness badges stay off', () => {
  const config = require('../site/docusaurus.config.js');
  const plugins = config.plugins || [];
  const entry = plugins.find(
    (p) => (Array.isArray(p) ? p[0] : p) === '@cmfcmf/docusaurus-search-local',
  );
  assert.ok(entry, 'local-search plugin missing');
  const opts = entry[1];
  assert.equal(opts.indexDocs, true);
  assert.equal(opts.indexBlog, false);
  assert.equal(opts.indexPages, false);
  assert.equal(opts.language, 'en');
  assert.equal(config.presets[0][1].docs.showLastUpdateTime, false);
  assert.equal(config.themeConfig.algolia, undefined);
  const guard = plugins.find((p) => typeof p === 'function');
  assert.equal(guard().name, 'axle-no-remote-search');
});
