/** Attachment denylist, sanitization and the stubbed GCS upload path. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AttachmentStore, isDenylisted, messageIdHash, sanitizeFilename } from '../attachments.js';

const METADATA_URL = 'http://metadata.example.test/token';

function stubFetch(
  opts: { tokenStatus?: number; uploadStatus?: number | ((n: number) => number) } = {},
) {
  const calls: { url: string; method: string; headers: Record<string, string>; bodyLen: number }[] =
    [];
  let uploads = 0;
  const f = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>))
      headers[k.toLowerCase()] = v;
    const body = init?.body as Uint8Array | undefined;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers,
      bodyLen: body ? body.byteLength : 0,
    });
    if (url === METADATA_URL) {
      const st = opts.tokenStatus ?? 200;
      return new Response(
        st === 200 ? JSON.stringify({ access_token: 'tok-metadata', expires_in: 3600 }) : 'nope',
        { status: st },
      );
    }
    if (url.startsWith('https://storage.googleapis.com/upload/storage/v1/b/')) {
      uploads++;
      const st =
        typeof opts.uploadStatus === 'function'
          ? opts.uploadStatus(uploads)
          : (opts.uploadStatus ?? 200);
      return new Response('{}', { status: st });
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('unexpected url ' + url);
  };
  return { fetch: f, calls };
}

function store(
  fetchImpl: (u: string, i?: RequestInit) => Promise<Response>,
  bucketTemplate = 'example-project-{slug}-docs',
) {
  return new AttachmentStore({
    bucketTemplate,
    prefix: 'inbound-mail/',
    maxBytes: 1024,
    metadataUrl: METADATA_URL,
    fetch: fetchImpl,
    nowMs: () => 0,
  });
}

describe('denylist and sanitization', () => {
  it('denylists dangerous extensions case-insensitively', () => {
    for (const f of [
      'a.exe',
      'a.JS',
      'page.html',
      'p.htm',
      'i.svg',
      'z.zip',
      'b.bat',
      'c.cmd',
      's.sh',
      'p.ps1',
      'j.jar',
      'dir/x.EXE',
    ]) {
      assert.equal(isDenylisted(f), true, f);
    }
    for (const f of ['report.pdf', 'data.csv', 'notes.txt', 'noext', 'image.png', '.bashrc'])
      assert.equal(isDenylisted(f), false, f);
  });
  it('sanitizes filenames to a safe basename', () => {
    assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeFilename('my report (final).pdf'), 'my_report_final_.pdf');
    assert.equal(sanitizeFilename('..hidden'), 'hidden');
    assert.equal(sanitizeFilename('   '), 'attachment');
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    assert.equal(sanitizeFilename('a'.repeat(200) + '.pdf').length, 120);
  });
  it('hashes messageId|recipient deterministically', () => {
    assert.equal(
      messageIdHash('<m@example.test>', 'agents@alpha.example.test'),
      messageIdHash('<m@example.test>', 'agents@alpha.example.test'),
    );
    assert.notEqual(
      messageIdHash('<m@example.test>', 'agents@alpha.example.test'),
      messageIdHash('<m@example.test>', 'agents@beta.example.test'),
    );
    assert.match(messageIdHash('a', 'b'), /^[0-9a-f]{64}$/);
  });
});

describe('AttachmentStore', () => {
  const files = [
    { filename: 'report.pdf', contentType: 'application/pdf', buffer: Buffer.from('pdf-bytes') },
    { filename: 'evil.exe', contentType: 'application/octet-stream', buffer: Buffer.from('mz') },
    { filename: 'big.bin', contentType: 'application/octet-stream', buffer: Buffer.alloc(2048) },
  ];

  it('records metadata only when no bucket template is configured', async () => {
    const s = stubFetch();
    const out = await store(s.fetch, '').process('alpha', 'h'.repeat(64), files);
    assert.equal(s.calls.length, 0);
    assert.deepEqual(out[0], { filename: 'report.pdf', contentType: 'application/pdf', size: 9 });
    assert.equal(out[1]?.skipped, 'denylisted-extension');
    assert.equal(out[2]?.skipped, 'too-large');
  });

  it('uploads allowed files with a metadata token and records gs:// uris', async () => {
    const s = stubFetch();
    const hash = 'ab'.repeat(32);
    const out = await store(s.fetch).process('alpha', hash, files);
    assert.equal(out.length, 3);
    assert.equal(out[0]?.uri, `gs://example-project-alpha-docs/inbound-mail/${hash}/report.pdf`);
    assert.equal(out[0]?.uploadError, undefined);
    assert.equal(out[1]?.skipped, 'denylisted-extension');
    assert.equal(out[1]?.uri, undefined);
    assert.equal(out[2]?.skipped, 'too-large');
    // one metadata call, one upload; denylisted/too-large never hit the network
    assert.equal(s.calls.length, 2);
    assert.equal(s.calls[0]?.url, METADATA_URL);
    assert.equal(s.calls[0]?.headers['metadata-flavor'], 'Google');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const up = s.calls[1]!;
    assert.equal(up.method, 'POST');
    assert.equal(up.headers.authorization, 'Bearer tok-metadata');
    assert.equal(up.headers['content-type'], 'application/pdf');
    assert.equal(up.bodyLen, 9);
    const u = new URL(up.url);
    assert.equal(u.pathname, '/upload/storage/v1/b/example-project-alpha-docs/o');
    assert.equal(u.searchParams.get('uploadType'), 'media');
    assert.equal(u.searchParams.get('name'), `inbound-mail/${hash}/report.pdf`);
  });

  it('caches the access token across messages', async () => {
    const s = stubFetch();
    const st = store(s.fetch);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    await st.process('alpha', '1'.repeat(64), [files[0]!]);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    await st.process('beta', '2'.repeat(64), [files[0]!]);
    assert.equal(s.calls.filter((c) => c.url === METADATA_URL).length, 1);
    assert.ok(s.calls.some((c) => c.url.includes('/b/example-project-beta-docs/')));
  });

  it('marks uploadError and continues when storage or metadata fail', async () => {
    const s1 = stubFetch({ uploadStatus: 500 });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const out1 = await store(s1.fetch).process('alpha', '3'.repeat(64), [files[0]!]);
    assert.equal(out1[0]?.uploadError, true);
    assert.equal(out1[0]?.uri, undefined);
    assert.equal(out1[0]?.size, 9);

    const s2 = stubFetch({ tokenStatus: 403 });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const out2 = await store(s2.fetch).process('alpha', '4'.repeat(64), [files[0]!]);
    assert.equal(out2[0]?.uploadError, true);

    const s3 = {
      fetch: async () => {
        throw new Error('network');
      },
    };
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const out3 = await store(s3.fetch).process('alpha', '5'.repeat(64), [files[0]!]);
    assert.equal(out3[0]?.uploadError, true);
  });

  it('de-duplicates sanitized names within one message', async () => {
    const s = stubFetch();
    const out = await store(s.fetch).process('alpha', '6'.repeat(64), [
      { filename: 'a b.txt', contentType: 'text/plain', buffer: Buffer.from('1') },
      { filename: 'a_b.txt', contentType: 'text/plain', buffer: Buffer.from('2') },
    ]);
    assert.notEqual(out[0]?.uri, out[1]?.uri);
  });
});
