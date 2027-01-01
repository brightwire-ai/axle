// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Source download caps: object count, per-object bytes, and total bytes. Defaults sit well above a
// normal site; exceeding a configured cap fails the build with a clear message before staging.
const test = require('node:test');
const assert = require('node:assert');
const b = require('../build.js');

test('sourceLimits uses defaults well above a normal site and reads env overrides', () => {
  const defaults = b.sourceLimits({});
  assert.ok(defaults.maxObjects >= 1000, defaults.maxObjects);
  assert.ok(defaults.maxObjectBytes >= 8 * 1024 * 1024, defaults.maxObjectBytes);
  assert.ok(defaults.maxTotalBytes >= 64 * 1024 * 1024, defaults.maxTotalBytes);
  assert.deepStrictEqual(
    b.sourceLimits({
      SITE_SOURCE_MAX_OBJECTS: '3',
      SITE_SOURCE_MAX_OBJECT_BYTES: '10',
      SITE_SOURCE_MAX_TOTAL_BYTES: '20',
    }),
    { maxObjects: 3, maxObjectBytes: 10, maxTotalBytes: 20 },
  );
  assert.throws(() => b.sourceLimits({ SITE_SOURCE_MAX_OBJECTS: '0' }), /SITE_SOURCE_MAX_OBJECTS/);
  assert.throws(
    () => b.sourceLimits({ SITE_SOURCE_MAX_OBJECT_BYTES: 'nope' }),
    /SITE_SOURCE_MAX_OBJECT_BYTES/,
  );
});

test('assertSourceListing fails clearly when count, per-object bytes, or total bytes exceed the cap', () => {
  const limits = { maxObjects: 2, maxObjectBytes: 10, maxTotalBytes: 15 };
  b.assertSourceListing(
    [
      { name: 'a.md', size: '4' },
      { name: 'b.md', size: '5' },
    ],
    limits,
  );
  assert.throws(
    () =>
      b.assertSourceListing(
        [
          { name: 'a.md', size: '1' },
          { name: 'b.md', size: '1' },
          { name: 'c.md', size: '1' },
        ],
        limits,
      ),
    /source object count 3 exceeds SITE_SOURCE_MAX_OBJECTS 2/,
  );
  assert.throws(
    () => b.assertSourceListing([{ name: 'big.bin', size: '11' }], limits),
    /source object big.bin is 11 bytes, exceeds SITE_SOURCE_MAX_OBJECT_BYTES 10/,
  );
  assert.throws(
    () =>
      b.assertSourceListing(
        [
          { name: 'a.md', size: '8' },
          { name: 'b.md', size: '8' },
        ],
        limits,
      ),
    /source total 16 bytes exceeds SITE_SOURCE_MAX_TOTAL_BYTES 15/,
  );
});

test('assertDownloadedObject fails when the downloaded body exceeds the per-object or remaining total cap', () => {
  const limits = { maxObjects: 10, maxObjectBytes: 8, maxTotalBytes: 10 };
  assert.strictEqual(b.assertDownloadedObject('a.md', Buffer.alloc(4), 0, limits), 4);
  assert.throws(
    () => b.assertDownloadedObject('big.bin', Buffer.alloc(9), 0, limits),
    /source object big.bin is 9 bytes, exceeds SITE_SOURCE_MAX_OBJECT_BYTES 8/,
  );
  assert.throws(
    () => b.assertDownloadedObject('b.md', Buffer.alloc(7), 4, limits),
    /source total 11 bytes exceeds SITE_SOURCE_MAX_TOTAL_BYTES 10/,
  );
});

async function withStore(fn) {
  const { fakeStorage } = await import('./fake-storage.mjs');
  const s = await fakeStorage({ token: 'tok' });
  const savedBlob = process.env.AZURE_BLOB_ENDPOINT;
  process.env.AZURE_BLOB_ENDPOINT = s.blobEndpoint;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    realFetch(String(url).replace('https://storage.googleapis.com', s.gcsEndpoint), init);
  try {
    await fn(s);
  } finally {
    globalThis.fetch = realFetch;
    if (savedBlob === undefined) delete process.env.AZURE_BLOB_ENDPOINT;
    else process.env.AZURE_BLOB_ENDPOINT = savedBlob;
    await s.close();
  }
}

test('main fails the object-store build when the source listing exceeds a configured cap', async () => {
  await withStore(async () => {
    await b.upload(
      'docs',
      'website/src/main/pages/home.mdx',
      Buffer.from('# hi\n'),
      'text/markdown',
      'tok',
    );
    await b.upload(
      'docs',
      'website/src/main/pages/about.mdx',
      Buffer.from('# about\n'),
      'text/markdown',
      'tok',
    );
    await assert.rejects(
      b.main({
        SITE_BUCKET: 'docs',
        SITE_SOURCE_PREFIX: 'website/src/main/',
        SITE_TARGET_PREFIX: 'website/dev/',
        SITE_TARGET: 'dev',
        SITE_BUILD_LOCK: 'off',
        GCS_ACCESS_TOKEN: 'tok',
        SITE_SOURCE_MAX_OBJECTS: '1',
        KIT_DIR: require('node:path').join(__dirname, '..', 'kit'),
        WORK_DIR: '/tmp/site-builder-source-limit',
      }),
      /source object count 2 exceeds SITE_SOURCE_MAX_OBJECTS 1/,
    );
  });
});
