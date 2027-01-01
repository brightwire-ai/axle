/**
 * Inbound .docx paragraph text must become the same extracted file text PDF
 * already places in the agent prompt. The docx is built here. No customer file.
 *
 * Run: node --test services/gateway-image/patches/docx-inbound-text/docx-inbound-text.test.mjs
 * Set OPENCLAW_DIST to an extracted openclaw@2026.9.5 dist to reuse one.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { bufferIsInboundDocx, extractDocxParagraphText } from './axle-docx-inbound-text.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const patchPy = path.join(here, 'patch.py');
const SENTENCE = 'The gateway reads this sentence.';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_GATE =
  'classification.class !== "text" && !(classification.class === "document" && classification.mime === "application/pdf")';
const TEXT_ALLOW =
  'if (!limits.allowedMimesConfigured && classification.class === "text") allowedMimes.add(mimeType);';
const TEXT_DECODE = '...decodeTextContent(buffer, charset, limits.maxChars)';
const PDF_BRANCH = 'if (mimeType === "application/pdf") {';

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let i = 0; i < 8; i += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** Minimal ZIP, deflated or stored, so the test can build a one-sentence docx. */
function buildZip(members, method = 8) {
  const locals = [];
  const cens = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name, 'utf8');
    const data = Buffer.from(member.data, 'utf8');
    const body = method === 0 ? data : deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    cens.push(cen, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(cens);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function documentXml(paragraphs) {
  const body = paragraphs
    .map((paragraph) => `<w:p><w:r><w:t xml:space="preserve">${paragraph}</w:t></w:r></w:p>`)
    .join('');
  return `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

function docx(paragraphs, method = 8) {
  return buildZip(
    [
      {
        name: '[Content_Types].xml',
        data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
      },
      { name: 'word/document.xml', data: documentXml(paragraphs) },
    ],
    method,
  );
}

/** One sentence split the way Word splits a run, still a single paragraph. */
function splitRunDocx() {
  const xml =
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">The gateway reads </w:t></w:r><w:r><w:t>this sentence.</w:t></w:r></w:p></w:body></w:document>';
  return buildZip([{ name: 'word/document.xml', data: xml }]);
}

test('a synthetic one-sentence docx extracts that sentence', () => {
  const file = splitRunDocx();
  assert.equal(bufferIsInboundDocx(file, DOCX_MIME), true);
  assert.equal(extractDocxParagraphText(file), SENTENCE);
  assert.equal(extractDocxParagraphText(docx([SENTENCE], 0), { maxChars: 60_000 }), SENTENCE);
  assert.equal(extractDocxParagraphText(file, { maxChars: 60_000 }), SENTENCE);
  // A saved Mattermost file is often sniffed as a zip. The member is what admits it.
  assert.equal(bufferIsInboundDocx(file, 'application/zip'), true);
  assert.equal(extractDocxParagraphText(file), SENTENCE);
});

test('paragraphs stay separate and entities decode', () => {
  const text = extractDocxParagraphText(docx(['First paragraph.', 'Fees &amp; costs']));
  assert.equal(text, 'First paragraph.\nFees & costs');
});

test('a non-docx zip is refused', () => {
  const notes = buildZip([{ name: 'notes.txt', data: 'not a document' }]);
  const lookalike = buildZip([{ name: 'word/document.xml.bak', data: documentXml([SENTENCE]) }]);
  const workbook = buildZip([{ name: 'xl/workbook.xml', data: '<workbook/>' }]);
  const claimed = Buffer.from('not a zip');
  for (const file of [notes, lookalike, workbook, claimed]) {
    assert.equal(bufferIsInboundDocx(file, DOCX_MIME), false);
    assert.equal(bufferIsInboundDocx(file, 'application/zip'), false);
    assert.equal(extractDocxParagraphText(file), null);
  }
});

test('extraction does not log file bytes or text', () => {
  const calls = [];
  const methods = ['log', 'info', 'debug', 'warn', 'error'];
  const originals = {};
  for (const method of methods) {
    originals[method] = console[method];
    console[method] = (...args) => {
      calls.push(args);
    };
  }
  try {
    extractDocxParagraphText(splitRunDocx());
    extractDocxParagraphText(buildZip([{ name: 'notes.txt', data: 'not a document' }]));
    bufferIsInboundDocx(docx([SENTENCE]), 'application/zip');
  } finally {
    for (const method of methods) console[method] = originals[method];
  }
  assert.deepEqual(calls, []);
});

test('character cap matches the PDF path and a huge member is refused', () => {
  const file = docx([SENTENCE]);
  assert.equal(extractDocxParagraphText(file, { maxChars: 11 }), 'The gateway');
  const emoji = extractDocxParagraphText(docx(['A😀B']), { maxChars: 2 });
  assert.equal(emoji, 'A');
  assert.equal(extractDocxParagraphText(file, { maxBytes: 32 }), null);
  assert.equal(extractDocxParagraphText(docx(['']), { maxChars: 100 }), '');
});

function distFile(dist, prefix, needle) {
  const hits = readdirSync(dist).filter((name) => {
    if (!name.startsWith(prefix) || !name.endsWith('.mjs')) return false;
    return readFileSync(path.join(dist, name), 'utf8').includes(needle);
  });
  assert.equal(hits.length, 1, `${prefix} matches: ${hits.join(', ')}`);
  return hits[0];
}

function distLooksPatched(dist) {
  if (existsSync(path.join(dist, 'axle-docx-inbound-text.mjs'))) return true;
  return readdirSync(dist).some((name) => {
    if (!name.startsWith('file-context-') || !name.endsWith('.mjs')) return false;
    return readFileSync(path.join(dist, name), 'utf8').includes('axleExtractDocxParagraphText');
  });
}

function packPristineDist() {
  const packRoot = mkdtempSync(path.join(tmpdir(), 'docx-openclaw-'));
  const packed = spawnSync('npm', ['pack', 'openclaw@2026.10.35'], {
    cwd: packRoot,
    encoding: 'utf8',
  });
  assert.equal(packed.status, 0, packed.stderr || packed.stdout);
  const tgz = readdirSync(packRoot).find((name) => name.endsWith('.tgz'));
  assert.ok(tgz, 'npm pack did not produce a tarball');
  const untar = spawnSync('tar', ['xzf', tgz], { cwd: packRoot, encoding: 'utf8' });
  assert.equal(untar.status, 0, untar.stderr || untar.stdout);
  const extracted = path.join(packRoot, 'package', 'dist');
  assert.equal(existsSync(extracted), true);
  return extracted;
}

function resolveDist() {
  for (const candidate of [process.env.OPENCLAW_DIST_PRISTINE, process.env.OPENCLAW_DIST]) {
    if (candidate && existsSync(candidate) && !distLooksPatched(candidate)) return candidate;
  }
  return packPristineDist();
}

function runPatch(dist, mode) {
  return spawnSync('python3', [patchPy, '--dist', dist, '--root', dist, '--mode', mode], {
    encoding: 'utf8',
  });
}

test('the patch admits docx beside PDF and plain text without changing those paths', async () => {
  const source = resolveDist();
  const fileContextName = distFile(source, 'file-context-', PDF_GATE);
  const inputFilesName = distFile(source, 'input-files-', PDF_BRANCH);
  const outcomesName = distFile(
    source,
    'file-attachment-outcomes-',
    'PDF and plain-text attachments can be read.',
  );
  const pristineContext = readFileSync(path.join(source, fileContextName), 'utf8');
  const pristineInput = readFileSync(path.join(source, inputFilesName), 'utf8');
  const pristineOutcomes = readFileSync(path.join(source, outcomesName), 'utf8');
  const pdfMarker = 'images: extracted.images.length > 0 ? extracted.images : void 0';
  const pdfStart = pristineInput.indexOf(PDF_BRANCH);
  const pdfEnd = pristineInput.indexOf(pdfMarker, pdfStart);
  assert.ok(pdfStart >= 0 && pdfEnd > pdfStart);
  const pdfBlock = pristineInput.slice(pdfStart, pdfEnd + pdfMarker.length);
  assert.match(pristineOutcomes, /PDF and plain-text attachments can be read\./);
  assert.equal(pristineInput.includes('axleExtractDocxParagraphText'), false);
  assert.equal(pristineContext.includes(TEXT_ALLOW), true);

  const dist = mkdtempSync(path.join(tmpdir(), 'docx-patch-'));
  copyFileSync(path.join(source, fileContextName), path.join(dist, fileContextName));
  copyFileSync(path.join(source, inputFilesName), path.join(dist, inputFilesName));

  const check = runPatch(dist, 'check');
  assert.equal(check.status, 0, check.stderr || check.stdout);

  const apply = runPatch(dist, 'apply');
  assert.equal(apply.status, 0, apply.stderr || apply.stdout);
  const patchedContext = readFileSync(path.join(dist, fileContextName), 'utf8');
  const patchedInput = readFileSync(path.join(dist, inputFilesName), 'utf8');
  assert.equal(patchedContext.includes(PDF_GATE), true);
  assert.equal(patchedContext.includes(TEXT_ALLOW), true);
  assert.equal(patchedContext.includes('axleBufferIsInboundDocx'), true);
  assert.equal(patchedInput.includes(pdfBlock), true);
  const docxCall = patchedInput.indexOf('axleExtractDocxParagraphText(buffer');
  const decodeAt = patchedInput.indexOf(TEXT_DECODE);
  assert.ok(patchedInput.indexOf(pdfMarker) < docxCall);
  assert.ok(docxCall < decodeAt);
  assert.equal(patchedInput.includes('extractPdfContent'), true);
  assert.equal(patchedInput.includes('truncateUtf16Safe(axleDocxText, limits.maxChars)'), true);
  assert.equal(readFileSync(path.join(source, fileContextName), 'utf8'), pristineContext);
  assert.equal(readFileSync(path.join(source, inputFilesName), 'utf8'), pristineInput);

  for (const name of [fileContextName, inputFilesName, 'axle-docx-inbound-text.mjs']) {
    const checked = spawnSync(process.execPath, ['--check', path.join(dist, name)], {
      encoding: 'utf8',
    });
    assert.equal(checked.status, 0, checked.stderr || name);
  }
  const installed = await import(pathToFileURL(path.join(dist, 'axle-docx-inbound-text.mjs')).href);
  assert.equal(installed.extractDocxParagraphText(splitRunDocx()), SENTENCE);
  assert.equal(
    installed.extractDocxParagraphText(buildZip([{ name: 'notes.txt', data: 'not a document' }])),
    null,
  );
  const again = runPatch(dist, 'apply');
  assert.equal(again.status, 0, again.stderr || again.stdout);
  assert.match(again.stdout, /already applied/);
  rmSync(dist, { recursive: true, force: true });
});
