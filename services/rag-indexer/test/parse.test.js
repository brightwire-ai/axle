// parse sidecar client and its use by toDocument: routing by extension, pages, reasons, fallback.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const parse = require('../src/parse');
const { toDocument, isIndexable } = require('../src/extractors/text');

function sidecar(handler) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/healthz')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    calls.push({ name: opts.headers['X-File-Name'], bytes: opts.body.length });
    const { status = 200, body } = handler(opts.headers['X-File-Name']);
    return { ok: status < 400, status, json: async () => body };
  };
  return { fetchImpl, calls };
}

const ENV = { PARSE_URL: 'http://127.0.0.1:8200/' };

test('routing: only binary office, PDF and image types go to the sidecar', () => {
  assert.ok(
    parse.handles('a.pdf', ENV) && parse.handles('b.PPTX', ENV) && parse.handles('c.png', ENV),
  );
  assert.ok(
    !parse.handles('a.md', ENV) && !parse.handles('a.html', ENV) && !parse.handles('a.pdf', {}),
  );
  assert.ok(isIndexable('deck.pptx', ENV) && !isIndexable('deck.pptx', {}));
});

test('toDocument uses the sidecar markdown and pages', async () => {
  parse._resetForTests();
  const s = sidecar(() => ({
    body: {
      markdown: '# Manual\n\npage one\n\npage two',
      pages: [
        { page: 1, markdown: 'page one' },
        { page: 2, markdown: 'page two' },
      ],
      method: 'layout+ocr',
      page_count: 2,
    },
  }));
  const d = await toDocument('x/manual.pdf', Buffer.from('%PDF'), {
    env: ENV,
    fetchImpl: s.fetchImpl,
  });
  assert.deepStrictEqual(s.calls, [{ name: 'manual.pdf', bytes: 4 }]);
  assert.strictEqual(d.title, 'Manual');
  assert.deepStrictEqual(d.pages, [
    { page: 1, text: 'page one' },
    { page: 2, text: 'page two' },
  ]);
  assert.strictEqual(d.format, 'pdf:layout+ocr');
});

test('a one-page PDF cites page 1', async () => {
  parse._resetForTests();
  const s = sidecar(() => ({
    body: { markdown: 'Scanned page text', pages: [], page_count: 1, method: 'layout+ocr' },
  }));
  const d = await toDocument('scan.pdf', Buffer.from('%PDF'), { env: ENV, fetchImpl: s.fetchImpl });
  assert.deepStrictEqual(d.pages, [{ page: 1, text: 'Scanned page text' }]);
});

test('ocr_empty is a skip; a sidecar failure on a PDF falls back to pdf-parse; pptx has no fallback', async () => {
  parse._resetForTests();
  const empty = sidecar(() => ({ status: 422, body: { reason: 'empty' } }));
  await assert.rejects(
    () => toDocument('scan.pdf', Buffer.from('%PDF'), { env: ENV, fetchImpl: empty.fetchImpl }),
    (e) => e.reason === 'ocr_empty',
  );
  const down = sidecar(() => ({ status: 500, body: { reason: 'convert_failed' } }));
  const pdf = fs.readFileSync(path.join(__dirname, 'fixtures', 'two-pages.pdf'));
  const d = await toDocument('manual.pdf', pdf, {
    env: { ...ENV, PARSE_PDF_TEXT_FIRST: 'false' },
    fetchImpl: down.fetchImpl,
  });
  assert.match(d.text, /maintenance schedule/);
  assert.strictEqual(d.format, 'pdf');
  await assert.rejects(
    () => toDocument('deck.pptx', Buffer.from('PK'), { env: ENV, fetchImpl: down.fetchImpl }),
    (e) => e.reason === 'convert_failed',
  );
});

test('oversized extracted text is skipped instead of retried in the local extractor', async () => {
  parse._resetForTests();
  const limited = sidecar(() => ({ status: 422, body: { reason: 'extracted_over_size' } }));
  const buf = fs.readFileSync(path.join(__dirname, 'fixtures', 'two-pages.pdf'));
  await assert.rejects(
    () =>
      toDocument('manual.pdf', buf, {
        env: { ...ENV, PARSE_PDF_TEXT_FIRST: 'false' },
        fetchImpl: limited.fetchImpl,
      }),
    (e) => e.reason === 'extracted_over_size',
  );
  assert.strictEqual(limited.calls.length, 1);
});

test('a bounded sidecar conversion timeout is a parse skip, not a provider read failure', async () => {
  parse._resetForTests();
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/healthz')) return { ok: true, json: async () => ({ ok: true }) };
    throw new Error('request timeout after 180000ms');
  };
  await assert.rejects(
    () => toDocument('slow.xlsx', Buffer.from('PK'), { env: ENV, fetchImpl }),
    (e) => e.reason === 'parse_timeout',
  );
});

// Memory guard (2026-09-28): large images never reach the sidecar; large PDFs fall back to the in-image extractor.
test('oversize: images over PARSE_MAX_IMAGE_BYTES skip; other types over PARSE_MAX_BYTES fall back', async () => {
  const env = { ...ENV, PARSE_MAX_IMAGE_BYTES: '10', PARSE_MAX_BYTES: '20' };
  assert.deepStrictEqual(parse.oversize('a.png', 11, env).reason, 'over_size');
  assert.strictEqual(parse.oversize('a.png', 10, env), null);
  assert.deepStrictEqual(parse.oversize('a.pdf', 21, env).reason, 'parse_size');
  assert.strictEqual(parse.oversize('a.pdf', undefined, env), null, 'unknown size is not refused');
  assert.strictEqual(
    parse.oversize('big.png', 5 * 1024 * 1024, ENV).reason,
    'over_size',
    'default image cap 4 MiB',
  );

  parse._resetForTests();
  const s = sidecar(() => ({ body: { markdown: 'never' } }));
  await assert.rejects(
    toDocument('shot.png', Buffer.alloc(11), { env, fetchImpl: s.fetchImpl }),
    (e) => e.reason === 'over_size',
  );
  assert.deepStrictEqual(s.calls, [], 'the sidecar never saw the image');
  // A PDF over the parse cap is not sent to the sidecar; toDocument falls back to the in-image extractor.
  const pdf = 'two-pages.pdf';
  if (pdf) {
    const buf = fs.readFileSync(path.join(__dirname, 'fixtures', pdf));
    const d = await toDocument(pdf, buf, {
      env: { ...env, PARSE_MAX_BYTES: '1', PARSE_PDF_TEXT_FIRST: 'false' },
      fetchImpl: s.fetchImpl,
    });
    assert.deepStrictEqual(s.calls, []);
    assert.strictEqual(d.format, 'pdf');
  }
});

test('a sidecar that restarted mid-run is awaited again and the call retried once', async () => {
  parse._resetForTests();
  let converts = 0;
  let health = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith('/healthz')) {
      health++;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    converts++;
    if (converts === 1)
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return {
      ok: true,
      status: 200,
      json: async () => ({ markdown: '# Back\n\ntext after restart', page_count: 1 }),
    };
  };
  const r = await parse.parseDocument('doc.pdf', Buffer.from('%PDF'), { env: ENV, fetchImpl });
  assert.strictEqual(converts, 2);
  assert.strictEqual(health, 2, 'readiness checked again before the retry');
  assert.match(r.text, /after restart/);
});

test('PDFs are text-first: a text-layer PDF never reaches the sidecar; a scanned one does', async () => {
  parse._resetForTests();
  const s = sidecar(() => ({
    body: { markdown: '# OCR\n\nscanned words here', page_count: 1, method: 'layout+ocr' },
  }));
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'two-pages.pdf'));
  const d = await toDocument('report.pdf', text, { env: ENV, fetchImpl: s.fetchImpl });
  assert.strictEqual(d.format, 'pdf:text');
  assert.deepStrictEqual(s.calls, [], 'text layer used, no sidecar call');
  const scanned = fs.readFileSync(path.join(__dirname, 'fixtures', 'scanned.pdf'));
  const o = await toDocument('scan.pdf', scanned, { env: ENV, fetchImpl: s.fetchImpl });
  assert.strictEqual(s.calls.length, 1, 'scanned PDF goes to the sidecar');
  assert.match(o.format, /pdf:layout\+ocr/);
  const off = await toDocument('report.pdf', text, {
    env: { ...ENV, PARSE_PDF_TEXT_FIRST: 'false' },
    fetchImpl: s.fetchImpl,
  });
  assert.strictEqual(s.calls.length, 2, 'opt-out sends every PDF to the sidecar');
  assert.match(off.format, /pdf:/);
});

test('a scanned PDF still reaches the sidecar intact after the text-layer check (buffer not detached)', async () => {
  parse._resetForTests();
  const seen = [];
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).endsWith('/healthz'))
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    seen.push(opts.body.length);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        markdown: '# OCR\n\nscanned words',
        page_count: 1,
        method: 'layout+ocr',
      }),
    };
  };
  const scanned = fs.readFileSync(path.join(__dirname, 'fixtures', 'scanned.pdf'));
  const size = scanned.length;
  const d = await toDocument('scan.pdf', scanned, { env: ENV, fetchImpl });
  assert.deepStrictEqual(seen, [size], 'the sidecar received the full, readable bytes');
  assert.match(d.text, /scanned words/);
});

test('Unicode and control characters in filenames are safe on the parser wire without losing the document title', async () => {
  parse._resetForTests();
  const name = 'folder/REFERENCE — Quarterly 日本語 🗂\r\n deck.pptx';
  const s = sidecar((wireName) => {
    // Uses the actual Fetch header validator: the raw em dash fails ByteString
    // conversion and CR/LF is rejected, even with a mocked provider response.
    assert.doesNotThrow(() => new Headers({ 'X-File-Name': wireName }));
    assert.match(wireName, /^[\x20-\x7e]+\.pptx$/);
    assert.ok(!wireName.includes('folder/'));
    return {
      body: {
        markdown: 'Approved quarterly operating plan and milestones.',
        method: 'layout+ocr',
        page_count: 1,
      },
    };
  });
  const doc = await toDocument(name, Buffer.from('PK'), { env: ENV, fetchImpl: s.fetchImpl });
  assert.match(doc.title, /REFERENCE — Quarterly 日本語/);
  assert.strictEqual(doc.format, 'pptx:layout+ocr');
  assert.strictEqual(s.calls.length, 1);
});
