const test = require('node:test');
const assert = require('node:assert');
const {
  safeRel,
  sourceHash,
  shouldSkipRebuild,
  brandCss,
  hasRootDocument,
  sectionSummary,
  builderIdentity,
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
