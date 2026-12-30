/**
 * Tests for governed Word accept-tracked-changes (src/word-accept.ts and
 * sharepoint_word_accept_tracked_changes in src/server.ts).
 *
 * Uses only synthetic, non-confidential OOXML fixtures built in memory (or in a
 * temporary directory removed immediately when testing write_docx.py + redline_docx.py).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { ACL_OFF, parseActorAcl } from '../actor-acl.js';
import { crc32, listZipEntries, readZipMember } from '../archive.js';
import { extractDocumentText } from '../document.js';
import { clearTokenCache } from '../graph.js';
import { hubAgentToolRefusal } from '../hub-agent.js';
import { DailyQuotaTracker, loadSharePointSitePolicy, SafetyError } from '../policy.js';
import { DOCX_MIME } from '../private-office.js';
import { buildMcpServer, createApp } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';
import {
  ALL_REVISION_TAGS,
  acceptWordTrackedChanges,
  deriveCleanDocxName,
  extractWordBodyParagraphs,
  M_NS,
  MC_NS,
  resolveBesideParentId,
  W_NS,
} from '../word-accept.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..', '..', '..');
const WORD_SCRIPTS_DIR = join(REPO_ROOT, 'packs/spoke-base/groups/office/skills/word-docs/scripts');

const W_DECL = `xmlns:w="${W_NS}"`;
const R_DECL = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const MC_DECL = `xmlns:mc="${MC_NS}"`;
const M_DECL = `xmlns:m="${M_NS}"`;
const A_DECL = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const V_DECL = 'xmlns:v="urn:schemas-microsoft-com:vml"';
const O_DECL = 'xmlns:o="urn:schemas-microsoft-com:office:office"';
const W14_NS = 'http://schemas.microsoft.com/office/word/2010/wordml';
const WP14_NS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing';

function defaultRootRels(target = 'word/document.xml'): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/>` +
    '</Relationships>'
  );
}

// 1x1 synthetic PNG fixture (non-confidential).
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=',
  'base64',
);

interface ZipInput {
  name: string;
  data: string | Buffer;
  flags?: number;
}

function buildZip(members: ZipInput[]): Buffer {
  const locals: Buffer[] = [];
  const cens: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const raw = Buffer.isBuffer(m.data) ? m.data : Buffer.from(m.data, 'utf8');
    const body = deflateRawSync(raw);
    const crc = crc32(raw);
    const flags = (m.flags ?? 0) | 0x800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(flags, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(raw.length, 24);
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

async function readAllMembers(buf: Buffer): Promise<Map<string, Buffer>> {
  const reader = async (start: number, end: number) => buf.subarray(start, end);
  const entries = await listZipEntries(reader, buf.length);
  const map = new Map<string, Buffer>();
  for (const e of entries) {
    if (e.isDirectory) continue;
    map.set(e.name, await readZipMember(reader, buf.length, e, 16 * 1024 * 1024));
  }
  return map;
}

function defaultContentTypes(extra = ''): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
    '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
    '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' +
    '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' +
    '<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
    extra +
    '</Types>'
  );
}

function makeRichDocx(opts: {
  bodyInner: string;
  settingsInner?: string;
  headerXml?: string;
  footerXml?: string;
  contentTypes?: string;
  rootRelsXml?: string;
  docRelsXml?: string;
  extraMembers?: ZipInput[];
}): Buffer {
  const docXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<w:document ${W_DECL} ${R_DECL} ${MC_DECL} ${M_DECL} ${A_DECL} ${V_DECL} ${O_DECL} xmlns:w14="${W14_NS}" xmlns:wp14="${WP14_NS}" mc:Ignorable="w14 wp14">` +
    `<w:body>${opts.bodyInner}<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:footerReference w:type="default" r:id="rIdF"/><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body>` +
    `</w:document>`;
  const settingsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:settings ${W_DECL} xmlns:w14="${W14_NS}">` +
    (opts.settingsInner ??
      '<w:zoom w:percent="100"/><w:trackRevisions/><w:defaultTabStop w:val="720"/><w:compat/>') +
    `</w:settings>`;
  const members: ZipInput[] = [
    { name: '[Content_Types].xml', data: opts.contentTypes ?? defaultContentTypes() },
    {
      name: '_rels/.rels',
      data: opts.rootRelsXml ?? defaultRootRels(),
    },
    {
      name: 'word/_rels/document.xml.rels',
      data:
        opts.docRelsXml ??
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
          '<Relationship Id="rIdN" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
          '<Relationship Id="rIdSet" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
          '<Relationship Id="rIdH" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>' +
          '<Relationship Id="rIdF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>' +
          '<Relationship Id="rIdT" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>' +
          '<Relationship Id="rIdL" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>' +
          '<Relationship Id="rIdUrl" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>' +
          '</Relationships>',
    },
    { name: 'word/document.xml', data: docXml },
    {
      name: 'word/styles.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W_DECL}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:color w:val="112233"/></w:rPr></w:style></w:styles>`,
    },
    {
      name: 'word/numbering.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${W_DECL}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    },
    { name: 'word/settings.xml', data: settingsXml },
    {
      name: 'word/header1.xml',
      data:
        opts.headerXml ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${W_DECL}><w:p><w:r><w:t>Synthetic Header</w:t></w:r></w:p></w:hdr>`,
    },
    {
      name: 'word/footer1.xml',
      data:
        opts.footerXml ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${W_DECL}><w:p><w:r><w:t>Synthetic Footer</w:t></w:r></w:p></w:ftr>`,
    },
    {
      name: 'word/theme/theme1.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ExampleTheme"/>',
    },
    { name: 'word/media/logo.png', data: TINY_PNG },
    {
      name: 'docProps/core.xml',
      data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Synthetic Sample</dc:title></cp:coreProperties>',
    },
    ...(opts.extraMembers ?? []),
  ];
  return buildZip(members);
}

function assertNoRevisionTags(xml: string, partName: string): void {
  for (const tag of ALL_REVISION_TAGS) {
    const re = new RegExp(`<([A-Za-z0-9_.-]+:)?${tag}(\\s|>|/)`);
    assert.equal(re.test(xml), false, `unexpected revision tag '${tag}' in ${partName}`);
  }
}

const origFetch = globalThis.fetch;
afterEach(() => {
  clearTokenCache();
  globalThis.fetch = origFetch;
});

describe('acceptWordTrackedChanges', () => {
  it('accepts rich tracked changes and preserves all untouched package parts byte-for-byte', async () => {
    const bodyInner =
      // Styled heading with inserted paragraph mark
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:rPr><w:ins w:id="1" w:author="Alex" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr>' +
      '<w:r><w:t>Synthetic Agreement</w:t></w:r></w:p>' +
      // Split-run replacement + nested del/ins inside ins + ins inside del (dropped)
      '<w:p><w:r><w:t xml:space="preserve">Payment is due within </w:t></w:r>' +
      '<w:del w:id="2" w:author="Alex" w:date="2026-01-01T00:00:00Z">' +
      '<w:r><w:rPr><w:b/></w:rPr><w:delText>thirty</w:delText></w:r>' +
      '<w:ins w:id="3" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:t>dropped</w:t></w:r></w:ins>' +
      '</w:del>' +
      '<w:ins w:id="4" w:author="Alex" w:date="2026-01-01T00:00:00Z">' +
      '<w:r><w:t xml:space="preserve">fifteen </w:t></w:r>' +
      '<w:del w:id="5" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>business </w:delText></w:r></w:del>' +
      '<w:ins w:id="6" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:t>calendar</w:t></w:r></w:ins>' +
      '</w:ins>' +
      '<w:r><w:t xml:space="preserve"> days.</w:t></w:r></w:p>' +
      // Numbered list item with hyperlink and SDT content control
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>' +
      '<w:hyperlink r:id="rIdUrl"><w:r><w:t>Portal</w:t></w:r></w:hyperlink>' +
      '<w:r><w:t xml:space="preserve"> - </w:t></w:r>' +
      '<w:sdt><w:sdtContent><w:ins w:id="7" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:t>verified</w:t></w:r></w:ins></w:sdtContent></w:sdt>' +
      '</w:p>' +
      // Deleted whole paragraph
      '<w:p><w:pPr><w:rPr><w:del w:id="8" w:author="Alex" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr>' +
      '<w:del w:id="9" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>Obsolete clause removed.</w:delText></w:r></w:del></w:p>' +
      // Deleted paragraph mark with surviving text merged into next paragraph
      '<w:p><w:pPr><w:rPr><w:del w:id="10" w:author="Alex" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr>' +
      '<w:r><w:t xml:space="preserve">Merged start </w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>and continuation.</w:t></w:r></w:p>' +
      // Table cell with tracked edit
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Owner</w:t></w:r></w:p></w:tc>' +
      '<w:tc><w:p><w:del w:id="11" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>Draft</w:delText></w:r></w:del>' +
      '<w:ins w:id="12" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:t>Final</w:t></w:r></w:ins></w:p></w:tc></w:tr></w:tbl>';

    const source = makeRichDocx({ bodyInner });
    const sourceSnapshot = Buffer.from(source);
    const { buffer: clean, summary } = await acceptWordTrackedChanges(source);

    // Source buffer is untouched.
    assert.deepEqual(source, sourceSnapshot);

    assert.equal(summary.remainingRevisions, 0);
    assert.equal(summary.textVerified, true);
    assert.equal(summary.trackingDisabled, true);
    assert.equal(summary.deletedParagraphsAccepted, 2);
    assert.ok(summary.insertionsAccepted >= 5);
    assert.ok(summary.deletionsAccepted >= 6);
    assert.deepEqual(summary.partsModified.sort(), ['word/document.xml', 'word/settings.xml']);

    const expectedParagraphs = [
      'Synthetic Agreement',
      'Payment is due within fifteen calendar days.',
      'Portal - verified',
      'Merged start and continuation.',
      'Owner',
      'Final',
    ];
    assert.deepEqual(await extractWordBodyParagraphs(clean), expectedParagraphs);

    // Cross-check extracted text via mammoth (same extractor sharepoint_get_doc uses).
    const mammothDoc = await extractDocumentText(clean, 'sample.docx', DOCX_MIME, 8 * 1024 * 1024);
    for (const line of expectedParagraphs) {
      assert.ok(mammothDoc.text.includes(line), `mammoth output missing '${line}'`);
    }
    assert.doesNotMatch(mammothDoc.text, /thirty|dropped|business|Obsolete|Draft/);

    // Verify package parts byte-for-byte preservation & zero remaining revision tags.
    const srcMembers = await readAllMembers(source);
    const outMembers = await readAllMembers(clean);
    assert.deepEqual([...outMembers.keys()], [...srcMembers.keys()]);

    for (const part of [
      '[Content_Types].xml',
      '_rels/.rels',
      'word/_rels/document.xml.rels',
      'word/styles.xml',
      'word/numbering.xml',
      'word/header1.xml',
      'word/footer1.xml',
      'word/theme/theme1.xml',
      'word/media/logo.png',
      'docProps/core.xml',
    ]) {
      assert.deepEqual(outMembers.get(part), srcMembers.get(part), `part changed: ${part}`);
    }

    const outDocXml = (outMembers.get('word/document.xml') ?? Buffer.alloc(0)).toString('utf8');
    assertNoRevisionTags(outDocXml, 'word/document.xml');
    assert.match(outDocXml, /mc:Ignorable="w14 wp14"/);
    assert.match(outDocXml, new RegExp(`xmlns:w14="${W14_NS}"`));
    assert.match(outDocXml, new RegExp(`xmlns:wp14="${WP14_NS}"`));
    assert.match(outDocXml, /<w:pStyle w:val="Heading1"\/>/);
    assert.match(outDocXml, /<w:numId w:val="1"\/>/);
    assert.match(outDocXml, /<w:hyperlink r:id="rIdUrl">/);

    const outSettingsXml = (outMembers.get('word/settings.xml') ?? Buffer.alloc(0)).toString(
      'utf8',
    );
    assert.doesNotMatch(outSettingsXml, /trackRevisions/);
    assert.match(outSettingsXml, /<w:zoom w:percent="100"\/>/);
    assert.match(outSettingsXml, /<w:defaultTabStop w:val="720"\/>/);
    assert.match(outSettingsXml, /<w:compat\/>/);
  });

  it('round-trips synthetic output from write_docx.py and redline_docx.py', async (t) => {
    const writer = join(WORD_SCRIPTS_DIR, 'write_docx.py');
    const redliner = join(WORD_SCRIPTS_DIR, 'redline_docx.py');
    if (!existsSync(writer) || !existsSync(redliner)) {
      t.skip('word-docs Python scripts are not present in this checkout/image');
      return;
    }

    const tmp = mkdtempSync(join(tmpdir(), 'word-accept-rt-'));
    try {
      const contentPath = join(tmp, 'memo.txt');
      const basePath = join(tmp, 'base.docx');
      const editsPath = join(tmp, 'edits.json');
      const redlinePath = join(tmp, 'redline.docx');

      writeFileSync(
        contentPath,
        [
          '# Synthetic Project Brief',
          '## Working Draft',
          'Payment is due within thirty days of invoice.',
          'Remove this temporary sentence.',
          '- First deliverable',
          '1. Numbered step one',
          '| Deliverable | Status |',
          '| Outline | Pending |',
          '',
        ].join('\n'),
        'utf8',
      );
      execFileSync(
        'python3',
        ['-B', writer, basePath, contentPath, '--footer-text', 'Synthetic Footer Note'],
        { stdio: 'pipe' },
      );

      writeFileSync(
        editsPath,
        JSON.stringify({
          author: 'Casey Example',
          date: '2026-09-30T12:00:00Z',
          edits: [
            { op: 'replace', find: 'thirty days', text: 'fifteen days' },
            { op: 'delete', find: 'Remove this temporary sentence.' },
            { op: 'insert_after', find: 'First deliverable', text: ' confirmed' },
            { op: 'replace', find: 'Pending', text: 'Accepted' },
          ],
        }),
        'utf8',
      );
      execFileSync('python3', ['-B', redliner, basePath, editsPath, redlinePath], {
        stdio: 'pipe',
      });

      const redlineBytes = readFileSync(redlinePath);
      const redlineSnapshot = Buffer.from(redlineBytes);
      const { buffer: clean, summary } = await acceptWordTrackedChanges(redlineBytes);

      assert.deepEqual(redlineBytes, redlineSnapshot);
      assert.equal(summary.remainingRevisions, 0);
      assert.equal(summary.textVerified, true);
      assert.equal(summary.trackingDisabled, true);
      assert.equal(summary.deletedParagraphsAccepted, 1);

      const cleanParas = await extractWordBodyParagraphs(clean);
      assert.ok(cleanParas.includes('Payment is due within fifteen days of invoice.'));
      assert.ok(!cleanParas.includes('Remove this temporary sentence.'));
      assert.ok(cleanParas.includes('First deliverable confirmed'));
      assert.ok(cleanParas.includes('Numbered step one'));
      assert.ok(cleanParas.includes('Accepted'));
      assert.ok(!cleanParas.some((p) => p.includes('thirty days') || p === 'Pending'));

      const srcMembers = await readAllMembers(redlineBytes);
      const outMembers = await readAllMembers(clean);
      for (const part of ['word/styles.xml', 'word/numbering.xml', 'word/footer1.xml']) {
        if (srcMembers.has(part)) {
          assert.deepEqual(outMembers.get(part), srcMembers.get(part), `part changed: ${part}`);
        }
      }
      assertNoRevisionTags(
        (outMembers.get('word/document.xml') ?? Buffer.alloc(0)).toString('utf8'),
        'word/document.xml',
      );
      assert.doesNotMatch(
        (outMembers.get('word/settings.xml') ?? Buffer.alloc(0)).toString('utf8'),
        /trackRevisions/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('accepts header revisions while leaving untouched footer byte-for-byte identical', async () => {
    const header =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:hdr ${W_DECL}><w:p><w:del w:id="1" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>Draft </w:delText></w:r></w:del>` +
      `<w:ins w:id="2" w:author="Alex" w:date="2026-01-01T00:00:00Z"><w:r><w:t>Final </w:t></w:r></w:ins>` +
      `<w:r><w:t>Header</w:t></w:r></w:p></w:hdr>`;
    const source = makeRichDocx({
      bodyInner: '<w:p><w:r><w:t>Unchanged body.</w:t></w:r></w:p>',
      settingsInner: '<w:zoom w:percent="100"/>',
      headerXml: header,
    });
    const { buffer: clean, summary } = await acceptWordTrackedChanges(source);
    assert.deepEqual(summary.partsModified, ['word/header1.xml']);
    const srcMembers = await readAllMembers(source);
    const outMembers = await readAllMembers(clean);
    assert.deepEqual(outMembers.get('word/document.xml'), srcMembers.get('word/document.xml'));
    assert.deepEqual(outMembers.get('word/footer1.xml'), srcMembers.get('word/footer1.xml'));
    assert.deepEqual(outMembers.get('word/settings.xml'), srcMembers.get('word/settings.xml'));
    const outHeader = (outMembers.get('word/header1.xml') ?? Buffer.alloc(0)).toString('utf8');
    assertNoRevisionTags(outHeader, 'word/header1.xml');
    assert.match(outHeader, /Final /);
    assert.doesNotMatch(outHeader, /Draft /);
  });

  it('supports default WordprocessingML namespace without w: prefix', async () => {
    const docXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<document xmlns="${W_NS}"><body>` +
      `<p><r><t xml:space="preserve">Alpha </t></r>` +
      `<del id="1" author="A" date="2026-01-01T00:00:00Z"><r><delText>beta</delText></r></del>` +
      `<ins id="2" author="A" date="2026-01-01T00:00:00Z"><r><t>gamma</t></r></ins></p>` +
      `</body></document>`;
    const source = buildZip([
      { name: '[Content_Types].xml', data: defaultContentTypes() },
      { name: '_rels/.rels', data: defaultRootRels() },
      { name: 'word/document.xml', data: docXml },
      {
        name: 'word/settings.xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><settings xmlns="${W_NS}"><trackRevisions/></settings>`,
      },
    ]);
    const { buffer: clean, summary } = await acceptWordTrackedChanges(source);
    assert.deepEqual(await extractWordBodyParagraphs(clean), ['Alpha gamma']);
    assert.equal(summary.insertionsAccepted, 1);
    assert.equal(summary.deletionsAccepted, 1);
    assert.equal(summary.trackingDisabled, true);
  });

  it('handles zero-revision documents cleanly and keeps document bytes identical', async () => {
    const source = makeRichDocx({
      bodyInner: '<w:p><w:r><w:t>Clean already.</w:t></w:r></w:p>',
      settingsInner: '<w:zoom w:percent="100"/>',
    });
    const { buffer: clean, summary } = await acceptWordTrackedChanges(source);
    assert.equal(summary.insertionsAccepted, 0);
    assert.equal(summary.deletionsAccepted, 0);
    assert.equal(summary.deletedParagraphsAccepted, 0);
    assert.equal(summary.trackingDisabled, false);
    assert.deepEqual(summary.partsModified, []);
    const srcMembers = await readAllMembers(source);
    const outMembers = await readAllMembers(clean);
    for (const [name, data] of srcMembers) {
      assert.deepEqual(outMembers.get(name), data, `part changed: ${name}`);
    }
  });

  it('keeps schema-valid empty paragraph when sole paragraph in table cell or body is deleted', async () => {
    const source = makeRichDocx({
      bodyInner:
        '<w:tbl><w:tr><w:tc>' +
        '<w:p><w:pPr><w:rPr><w:del w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr>' +
        '<w:del w:id="2" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>Cell gone</w:delText></w:r></w:del></w:p>' +
        '</w:tc></w:tr></w:tbl>',
    });
    const { buffer: clean } = await acceptWordTrackedChanges(source);
    assert.deepEqual(await extractWordBodyParagraphs(clean), ['']);
    const outMembers = await readAllMembers(clean);
    const docXml = (outMembers.get('word/document.xml') ?? Buffer.alloc(0)).toString('utf8');
    assert.match(docXml, /<w:tc><w:p\b[^>]*\/?>(<\/w:p>)?<\/w:tc>/);
    assertNoRevisionTags(docXml, 'word/document.xml');

    const soleBody = makeRichDocx({
      bodyInner:
        '<w:p><w:pPr><w:rPr><w:del w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr>' +
        '<w:del w:id="2" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>All gone</w:delText></w:r></w:del></w:p>',
    });
    const { buffer: cleanSole } = await acceptWordTrackedChanges(soleBody);
    assert.deepEqual(await extractWordBodyParagraphs(cleanSole), ['']);
  });

  it('accepts tracked changes in footnotes and textboxes, and permits disabled documentProtection', async () => {
    const footnoteXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:footnotes ${W_DECL}><w:footnote w:id="1"><w:p>` +
      `<w:del w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>Old</w:delText></w:r></w:del>` +
      `<w:ins w:id="2" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t>New</w:t></w:r></w:ins>` +
      `</w:p></w:footnote></w:footnotes>`;
    const source = makeRichDocx({
      bodyInner:
        '<w:p><w:r><w:t>Main </w:t></w:r>' +
        '<w:r><w:txbxContent><w:p><w:ins w:id="3" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t>Boxed</w:t></w:r></w:ins></w:p></w:txbxContent></w:r></w:p>',
      settingsInner: '<w:documentProtection w:edit="none" w:enforcement="0"/><w:trackRevisions/>',
      contentTypes: defaultContentTypes(
        '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>',
      ),
      extraMembers: [{ name: 'word/footnotes.xml', data: footnoteXml }],
    });
    const { buffer: clean } = await acceptWordTrackedChanges(source);
    assert.deepEqual(await extractWordBodyParagraphs(clean), ['Boxed', 'Main ']);
    const outMembers = await readAllMembers(clean);
    const outFn = (outMembers.get('word/footnotes.xml') ?? Buffer.alloc(0)).toString('utf8');
    assertNoRevisionTags(outFn, 'word/footnotes.xml');
    assert.match(outFn, /New/);
    assert.doesNotMatch(outFn, /Old/);
  });

  it('fails closed on protected, encrypted, macro-enabled, signed, and malformed packages', async () => {
    const cases: { label: string; buf: Buffer; re: RegExp }[] = [
      {
        label: 'documentProtection enforcement=1',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          settingsInner: '<w:documentProtection w:edit="trackedChanges" w:enforcement="1"/>',
        }),
        re: /protected/,
      },
      {
        label: 'documentProtection enforcement=true',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          settingsInner: '<w:documentProtection w:enforcement="true"/>',
        }),
        re: /protected/,
      },
      {
        label: 'documentProtection enforcement=on',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          settingsInner: '<w:documentProtection w:enforcement="on"/>',
        }),
        re: /protected/,
      },
      {
        label: 'documentProtection hashed',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          settingsInner: '<w:documentProtection w:enforcement="0" w:hash="abcd=="/>',
        }),
        re: /protected/,
      },
      {
        label: 'documentProtection edit without explicit enforcement=0',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          settingsInner: '<w:documentProtection w:edit="trackedChanges"/>',
        }),
        re: /protected/,
      },
      {
        label: 'writeProtection',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          settingsInner: '<w:writeProtection w:recommended="1"/>',
        }),
        re: /write-protected/,
      },
      {
        label: 'EncryptedPackage',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          extraMembers: [{ name: 'EncryptedPackage', data: Buffer.from('enc') }],
        }),
        re: /encrypted/,
      },
      {
        label: 'OLE2 magic',
        buf: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]),
        re: /encrypted|protected/,
      },
      {
        label: 'digital signature',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          extraMembers: [{ name: '_xmlsignatures/sig1.xml', data: '<Signature/>' }],
        }),
        re: /signed/,
      },
      {
        label: 'vbaProject macro',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          extraMembers: [{ name: 'word/vbaProject.bin', data: Buffer.from('vba') }],
        }),
        re: /macro/,
      },
      {
        label: 'macroEnabled content type',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          contentTypes: defaultContentTypes(
            '<Override PartName="/word/vbaData.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/>',
          ),
        }),
        re: /non-macro/,
      },
      {
        label: 'non-ZIP bytes',
        buf: Buffer.from('not a docx at all'),
        re: /not a valid Word/,
      },
      {
        label: 'missing word/document.xml',
        buf: buildZip([{ name: '[Content_Types].xml', data: defaultContentTypes() }]),
        re: /not a valid OOXML Word/,
      },
      {
        label: 'unsafe ZIP member path',
        buf: buildZip([
          { name: '[Content_Types].xml', data: defaultContentTypes() },
          { name: 'word/document.xml', data: `<w:document ${W_DECL}><w:body/></w:document>` },
          { name: '../evil.xml', data: '<x/>' },
        ]),
        re: /unsafe path/,
      },
      {
        label: 'duplicate ZIP entry names',
        buf: buildZip([
          { name: '[Content_Types].xml', data: defaultContentTypes() },
          { name: 'word/document.xml', data: `<w:document ${W_DECL}><w:body/></w:document>` },
          { name: 'word/document.xml', data: `<w:document ${W_DECL}><w:body/></w:document>` },
        ]),
        re: /duplicate entry/,
      },
      {
        label: 'DOCTYPE declaration',
        buf: buildZip([
          { name: '[Content_Types].xml', data: defaultContentTypes() },
          { name: '_rels/.rels', data: defaultRootRels() },
          {
            name: 'word/document.xml',
            data: `<!DOCTYPE foo><w:document ${W_DECL}><w:body/></w:document>`,
          },
        ]),
        re: /DTD or entity/,
      },
      {
        label: 'malformed XML',
        buf: buildZip([
          { name: '[Content_Types].xml', data: defaultContentTypes() },
          { name: '_rels/.rels', data: defaultRootRels() },
          { name: 'word/document.xml', data: `<w:document ${W_DECL}><w:body></w:document>` },
        ]),
        re: /mismatched XML/,
      },
    ];

    for (const c of cases) {
      await assert.rejects(
        () => acceptWordTrackedChanges(c.buf),
        (err: unknown) => err instanceof SafetyError && c.re.test(err.message),
        c.label,
      );
    }
  });

  it('fails closed on unsupported revision markup', async () => {
    const unsupportedBodies: { label: string; bodyInner: string; re: RegExp }[] = [
      {
        label: 'moveFrom',
        bodyInner: '<w:p><w:moveFrom w:id="1"><w:r><w:t>X</w:t></w:r></w:moveFrom></w:p>',
        re: /w:moveFrom/,
      },
      {
        label: 'moveTo',
        bodyInner: '<w:p><w:moveTo w:id="1"><w:r><w:t>X</w:t></w:r></w:moveTo></w:p>',
        re: /w:moveTo/,
      },
      {
        label: 'rPrChange',
        bodyInner: '<w:p><w:r><w:rPr><w:rPrChange w:id="1"/></w:rPr><w:t>X</w:t></w:r></w:p>',
        re: /w:rPrChange/,
      },
      {
        label: 'pPrChange',
        bodyInner: '<w:p><w:pPr><w:pPrChange w:id="1"/></w:pPr><w:r><w:t>X</w:t></w:r></w:p>',
        re: /w:pPrChange/,
      },
      {
        label: 'sectPrChange',
        bodyInner: '<w:p><w:pPr><w:sectPr><w:sectPrChange w:id="1"/></w:sectPr></w:pPr></w:p>',
        re: /w:sectPrChange/,
      },
      {
        label: 'tblPrChange',
        bodyInner:
          '<w:tbl><w:tblPr><w:tblPrChange w:id="1"/></w:tblPr><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:tblPrChange/,
      },
      {
        label: 'tblGridChange',
        bodyInner:
          '<w:tbl><w:tblGrid><w:tblGridChange w:id="1"/></w:tblGrid><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:tblGridChange/,
      },
      {
        label: 'trPrChange',
        bodyInner:
          '<w:tbl><w:tr><w:trPr><w:trPrChange w:id="1"/></w:trPr><w:tc><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:trPrChange/,
      },
      {
        label: 'tcPrChange',
        bodyInner:
          '<w:tbl><w:tr><w:tc><w:tcPr><w:tcPrChange w:id="1"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:tcPrChange/,
      },
      {
        label: 'cellIns',
        bodyInner:
          '<w:tbl><w:tr><w:tc><w:tcPr><w:cellIns w:id="1"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:cellIns/,
      },
      {
        label: 'cellDel',
        bodyInner:
          '<w:tbl><w:tr><w:tc><w:tcPr><w:cellDel w:id="1"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:cellDel/,
      },
      {
        label: 'cellMerge',
        bodyInner:
          '<w:tbl><w:tr><w:tc><w:tcPr><w:cellMerge w:id="1"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:cellMerge/,
      },
      {
        label: 'trPr/w:del',
        bodyInner:
          '<w:tbl><w:tr><w:trPr><w:del w:id="1"/></w:trPr><w:tc><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:trPr/,
      },
      {
        label: 'trPr/w:ins',
        bodyInner:
          '<w:tbl><w:tr><w:trPr><w:ins w:id="1"/></w:trPr><w:tc><w:p/></w:tc></w:tr></w:tbl>',
        re: /w:trPr/,
      },
      {
        label: 'run-level w:rPr/w:ins',
        bodyInner: '<w:p><w:r><w:rPr><w:ins w:id="1"/></w:rPr><w:t>X</w:t></w:r></w:p>',
        re: /w:rPr/,
      },
      {
        label: 'numberingChange',
        bodyInner: '<w:p><w:pPr><w:rPr><w:numberingChange w:id="1"/></w:rPr></w:pPr></w:p>',
        re: /w:numberingChange/,
      },
      {
        label: 'customXmlInsRangeStart',
        bodyInner: '<w:p><w:customXmlInsRangeStart w:id="1"/></w:p>',
        re: /w:customXmlInsRangeStart/,
      },
      {
        label: 'delInstrText',
        bodyInner:
          '<w:p><w:del w:id="1"><w:r><w:delInstrText>DATE</w:delInstrText></w:r></w:del></w:p>',
        re: /w:delInstrText/,
      },
      {
        label: 'fldChar inside w:del',
        bodyInner:
          '<w:p><w:del w:id="1"><w:r><w:fldChar w:fldCharType="begin"/></w:r></w:del></w:p>',
        re: /w:fldChar/,
      },
      {
        label: 'mc:AlternateContent revision',
        bodyInner:
          '<mc:AlternateContent><mc:Choice Requires="w14"><w:p><w:ins w:id="1"><w:r><w:t>A</w:t></w:r></w:ins></w:p></mc:Choice></mc:AlternateContent>',
        re: /AlternateContent/,
      },
      {
        label: 'deleted section break',
        bodyInner:
          '<w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr></w:p>',
        re: /section break/,
      },
      {
        label: 'deleted paragraph with text before table',
        bodyInner:
          '<w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr><w:r><w:t>Leftover</w:t></w:r></w:p>' +
          '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
        re: /cannot merge deleted paragraph mark/,
      },
      {
        label: 'stray w:delText outside w:del',
        bodyInner: '<w:p><w:r><w:delText>stray</w:delText></w:r></w:p>',
        re: /stray w:delText/,
      },
    ];

    for (const c of unsupportedBodies) {
      const buf = makeRichDocx({ bodyInner: c.bodyInner });
      await assert.rejects(
        () => acceptWordTrackedChanges(buf),
        (err: unknown) => err instanceof SafetyError && c.re.test(err.message),
        c.label,
      );
    }

    // Revision inside word/comments.xml must fail closed.
    const withCommentRev = makeRichDocx({
      bodyInner: '<w:p><w:r><w:t>Body</w:t></w:r></w:p>',
      extraMembers: [
        {
          name: 'word/comments.xml',
          data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments ${W_DECL}><w:comment w:id="1"><w:p><w:ins w:id="2"><w:r><w:t>hi</w:t></w:r></w:ins></w:p></w:comment></w:comments>`,
        },
      ],
    });
    await assert.rejects(
      () => acceptWordTrackedChanges(withCommentRev),
      (err: unknown) => err instanceof SafetyError && /word\/comments\.xml/.test(err.message),
    );

    // Output size cap fails closed.
    const normal = makeRichDocx({ bodyInner: '<w:p><w:r><w:t>Hello</w:t></w:r></w:p>' });
    await assert.rejects(
      () => acceptWordTrackedChanges(normal, { maxOutputBytes: 10 }),
      (err: unknown) => err instanceof SafetyError && /exceeds size cap/.test(err.message),
    );
  });

  it('fails closed when a deletion would remove images, objects, notes, comments, or relationships', async () => {
    const cases: { label: string; bodyInner: string; re: RegExp }[] = [
      {
        label: 'deleted inline drawing',
        bodyInner:
          '<w:p><w:del w:id="1"><w:r><w:drawing><a:blip r:embed="rIdL"/></w:drawing></w:r></w:del></w:p>',
        re: /relationship-backed|referenced content|w:drawing/,
      },
      {
        label: 'deleted VML picture',
        bodyInner:
          '<w:p><w:del w:id="1"><w:r><w:pict><v:shape><v:imagedata r:id="rIdL"/></v:shape></w:pict></w:r></w:del></w:p>',
        re: /relationship-backed|referenced content|w:pict/,
      },
      {
        label: 'deleted embedded object',
        bodyInner:
          '<w:p><w:del w:id="1"><w:r><w:object><o:OLEObject r:id="rIdObj"/></w:object></w:r></w:del></w:p>',
        re: /relationship-backed|referenced content|w:object/,
      },
      {
        label: 'deleted footnoteReference',
        bodyInner: '<w:p><w:del w:id="1"><w:r><w:footnoteReference w:id="1"/></w:r></w:del></w:p>',
        re: /referenced content|w:footnoteReference/,
      },
      {
        label: 'deleted endnoteReference',
        bodyInner: '<w:p><w:del w:id="1"><w:r><w:endnoteReference w:id="1"/></w:r></w:del></w:p>',
        re: /referenced content|w:endnoteReference/,
      },
      {
        label: 'deleted commentReference',
        bodyInner: '<w:p><w:del w:id="1"><w:r><w:commentReference w:id="1"/></w:r></w:del></w:p>',
        re: /referenced content|w:commentReference/,
      },
      {
        label: 'deleted commentRangeStart',
        bodyInner: '<w:p><w:del w:id="1"><w:commentRangeStart w:id="1"/></w:del></w:p>',
        re: /referenced content|w:commentRangeStart/,
      },
      {
        label: 'deleted external hyperlink',
        bodyInner:
          '<w:p><w:del w:id="1"><w:hyperlink r:id="rIdUrl"><w:r><w:t>Link</w:t></w:r></w:hyperlink></w:del></w:p>',
        re: /relationship-backed/,
      },
      {
        label: 'deletion emptying relationship-backed hyperlink',
        bodyInner:
          '<w:p><w:hyperlink r:id="rIdUrl"><w:del w:id="1"><w:r><w:delText>Gone</w:delText></w:r></w:del></w:hyperlink></w:p>',
        re: /empt|all content.*w:hyperlink/i,
      },
      {
        label: 'deleted paragraph mark with relationship attr on pPr',
        bodyInner:
          '<w:p><w:pPr r:id="rIdUrl"><w:rPr><w:del w:id="1"/></w:rPr></w:pPr><w:r><w:t>Keep</w:t></w:r></w:p>',
        re: /deleted paragraph properties/,
      },
      {
        label: 'non-empty paragraph-mark w:del',
        bodyInner:
          '<w:p><w:pPr><w:rPr><w:del w:id="1"><w:r><w:t>x</w:t></w:r></w:del></w:rPr></w:pPr><w:r><w:t>Keep</w:t></w:r></w:p>',
        re: /paragraph-mark revision/,
      },
      {
        label: 'deleted paragraph containing w:del drawing',
        bodyInner:
          '<w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr><w:del w:id="2"><w:r><w:drawing/></w:r></w:del></w:p>' +
          '<w:p><w:r><w:t>Next</w:t></w:r></w:p>',
        re: /referenced content|w:drawing/,
      },
      {
        label: 'deleted paragraph containing w:del footnoteReference',
        bodyInner:
          '<w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr><w:del w:id="2"><w:r><w:footnoteReference w:id="1"/></w:r></w:del></w:p>' +
          '<w:p><w:r><w:t>Next</w:t></w:r></w:p>',
        re: /referenced content|w:footnoteReference/,
      },
    ];

    for (const c of cases) {
      const buf = makeRichDocx({ bodyInner: c.bodyInner });
      await assert.rejects(
        () => acceptWordTrackedChanges(buf),
        (err: unknown) => err instanceof SafetyError && c.re.test(err.message),
        c.label,
      );
    }

    // Editing text inside a hyperlink where surviving content remains still succeeds.
    const editedHyperlink = makeRichDocx({
      bodyInner:
        '<w:p><w:hyperlink r:id="rIdUrl">' +
        '<w:del w:id="1"><w:r><w:delText>Old</w:delText></w:r></w:del>' +
        '<w:ins w:id="2"><w:r><w:t>New</w:t></w:r></w:ins>' +
        '</w:hyperlink></w:p>',
    });
    const { buffer: clean } = await acceptWordTrackedChanges(editedHyperlink);
    assert.deepEqual(await extractWordBodyParagraphs(clean), ['New']);
  });

  it('validates OPC relationships and content types and scans all XML/WordprocessingML parts', async () => {
    const cases: { label: string; buf: Buffer; re: RegExp }[] = [
      {
        label: 'missing _rels/.rels',
        buf: buildZip([
          { name: '[Content_Types].xml', data: defaultContentTypes() },
          {
            name: 'word/document.xml',
            data: `<w:document ${W_DECL}><w:body><w:p/></w:body></w:document>`,
          },
        ]),
        re: /_rels\/\.rels/,
      },
      {
        label: 'officeDocument points outside word/document.xml',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          rootRelsXml: defaultRootRels('custom/document.xml'),
          extraMembers: [
            {
              name: 'custom/document.xml',
              data: `<w:document ${W_DECL}><w:body><w:p><w:ins w:id="1"><w:r><w:t>X</w:t></w:r></w:ins></w:p></w:body></w:document>`,
            },
          ],
        }),
        re: /main document relationship target/,
      },
      {
        label: 'Content_Types spoofs main doc on another part',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          contentTypes: defaultContentTypes(
            '<Override PartName="/other.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
          ),
        }),
        re: /unexpected main document part/,
      },
      {
        label: 'revision hidden in XML part outside word/',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          extraMembers: [
            {
              name: 'custom/header1.xml',
              data: `<w:hdr ${W_DECL}><w:p><w:ins w:id="1"><w:r><w:t>Hidden</w:t></w:r></w:ins></w:p></w:hdr>`,
            },
          ],
        }),
        re: /custom\/header1\.xml/,
      },
      {
        label: 'revision hidden in docProps/extra.xml',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          extraMembers: [
            {
              name: 'docProps/extra.xml',
              data: `<w:root ${W_DECL}><w:del w:id="1"><w:r><w:delText>Hidden</w:delText></w:r></w:del></w:root>`,
            },
          ],
        }),
        re: /docProps\/extra\.xml/,
      },
      {
        label: 'revision hidden in non-.xml WordprocessingML part',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          contentTypes: defaultContentTypes(
            '<Override PartName="/word/header1.dat" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>',
          ),
          extraMembers: [
            {
              name: 'word/header1.dat',
              data: `<w:hdr ${W_DECL}><w:p><w:ins w:id="1"><w:r><w:t>Hidden</w:t></w:r></w:ins></w:p></w:hdr>`,
            },
          ],
        }),
        re: /word\/header1\.dat/,
      },
      {
        label: 'settings relationship points outside word/settings.xml',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          docRelsXml:
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rIdSet" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="../custom/settings.xml"/>' +
            '</Relationships>',
          extraMembers: [
            {
              name: 'custom/settings.xml',
              data: `<w:settings ${W_DECL}><w:documentProtection w:enforcement="1"/></w:settings>`,
            },
          ],
        }),
        re: /settings relationship target/,
      },
      {
        label: 'header relationship points outside supported word/ content part',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          docRelsXml:
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rIdH" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="../custom/header1.xml"/>' +
            '</Relationships>',
          extraMembers: [
            {
              name: 'custom/header1.xml',
              data: `<w:hdr ${W_DECL}><w:p><w:r><w:t>H</w:t></w:r></w:p></w:hdr>`,
            },
          ],
        }),
        re: /content part relationship target/,
      },
    ];

    for (const c of cases) {
      await assert.rejects(
        () => acceptWordTrackedChanges(c.buf),
        (err: unknown) => err instanceof SafetyError && c.re.test(err.message),
        c.label,
      );
    }
  });

  it('accepts endnotes and deleted paragraph marks in headers and footnotes with text verification', async () => {
    const endnoteXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:endnotes ${W_DECL}><w:endnote w:id="1">` +
      `<w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">Note </w:t></w:r></w:p>` +
      `<w:p><w:del w:id="2"><w:r><w:delText>old</w:delText></w:r></w:del>` +
      `<w:ins w:id="3"><w:r><w:t>updated</w:t></w:r></w:ins></w:p>` +
      `</w:endnote></w:endnotes>`;
    const headerMergeXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:hdr ${W_DECL}>` +
      `<w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">Head </w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>Merged</w:t></w:r></w:p>` +
      `</w:hdr>`;
    const footnoteMergeXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:footnotes ${W_DECL}><w:footnote w:id="1">` +
      `<w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">Foot </w:t></w:r></w:p>` +
      `<w:p><w:r><w:t>Combined</w:t></w:r></w:p>` +
      `</w:footnote></w:footnotes>`;

    const source = makeRichDocx({
      bodyInner: '<w:p><w:r><w:t>Body text</w:t></w:r></w:p>',
      headerXml: headerMergeXml,
      contentTypes: defaultContentTypes(
        '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' +
          '<Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>',
      ),
      extraMembers: [
        { name: 'word/footnotes.xml', data: footnoteMergeXml },
        { name: 'word/endnotes.xml', data: endnoteXml },
      ],
    });
    const { buffer: clean, summary } = await acceptWordTrackedChanges(source);
    assert.equal(summary.textVerified, true);
    assert.equal(summary.remainingRevisions, 0);
    assert.equal(summary.deletedParagraphsAccepted, 3);
    const outMembers = await readAllMembers(clean);
    assert.match(
      (outMembers.get('word/header1.xml') ?? Buffer.alloc(0)).toString('utf8'),
      /<w:t xml:space="preserve">Head <\/w:t>.*<w:t>Merged<\/w:t>/,
    );
    assert.match(
      (outMembers.get('word/footnotes.xml') ?? Buffer.alloc(0)).toString('utf8'),
      /<w:t xml:space="preserve">Foot <\/w:t>.*<w:t>Combined<\/w:t>/,
    );
    assert.match(
      (outMembers.get('word/endnotes.xml') ?? Buffer.alloc(0)).toString('utf8'),
      /<w:t xml:space="preserve">Note <\/w:t>.*<w:t>updated<\/w:t>/,
    );
    for (const part of ['word/header1.xml', 'word/footnotes.xml', 'word/endnotes.xml']) {
      assertNoRevisionTags((outMembers.get(part) ?? Buffer.alloc(0)).toString('utf8'), part);
    }

    // Deleting the sole paragraph in a header and footnote keeps a schema-valid empty <w:p>.
    const soleSource = makeRichDocx({
      bodyInner: '<w:p><w:r><w:t>Body</w:t></w:r></w:p>',
      headerXml:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<w:hdr ${W_DECL}><w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr>` +
        `<w:del w:id="2"><w:r><w:delText>Gone</w:delText></w:r></w:del></w:p></w:hdr>`,
      contentTypes: defaultContentTypes(
        '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>',
      ),
      extraMembers: [
        {
          name: 'word/footnotes.xml',
          data:
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
            `<w:footnotes ${W_DECL}><w:footnote w:id="1"><w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr>` +
            `<w:del w:id="2"><w:r><w:delText>Gone</w:delText></w:r></w:del></w:p></w:footnote></w:footnotes>`,
        },
      ],
    });
    const { buffer: soleClean } = await acceptWordTrackedChanges(soleSource);
    const soleOut = await readAllMembers(soleClean);
    assert.match(
      (soleOut.get('word/header1.xml') ?? Buffer.alloc(0)).toString('utf8'),
      /<w:hdr[^>]*><w:p\b[^>]*\/?>(<\/w:p>)?<\/w:hdr>/,
    );
    assert.match(
      (soleOut.get('word/footnotes.xml') ?? Buffer.alloc(0)).toString('utf8'),
      /<w:footnote w:id="1"><w:p\b[^>]*\/?>(<\/w:p>)?<\/w:footnote>/,
    );
  });

  it('rejects revisions inside Office Math and preserves clean math expressions', async () => {
    for (const [label, bodyInner] of [
      [
        'w:del inside m:ctrlPr',
        '<w:p><m:oMath><m:r><m:rPr><m:ctrlPr><w:del w:id="1"/></m:ctrlPr></m:rPr><m:t>x</m:t></m:r></m:oMath></w:p>',
      ],
      [
        'w:ins inside m:oMath',
        '<w:p><m:oMath><m:r><w:ins w:id="1"><w:r><w:t>x</w:t></w:r></w:ins></m:r></m:oMath></w:p>',
      ],
    ] as const) {
      const buf = makeRichDocx({ bodyInner });
      await assert.rejects(
        () => acceptWordTrackedChanges(buf),
        (err: unknown) => err instanceof SafetyError && /Office Math/.test(err.message),
        label,
      );
    }

    const cleanMath = makeRichDocx({
      bodyInner:
        '<w:p><w:ins w:id="1"><w:r><w:t xml:space="preserve">Value: </w:t></w:r></w:ins>' +
        '<m:oMath><m:r><m:t>x+1</m:t></m:r></m:oMath></w:p>',
    });
    const { buffer: out } = await acceptWordTrackedChanges(cleanMath);
    const outMembers = await readAllMembers(out);
    assert.match(
      (outMembers.get('word/document.xml') ?? Buffer.alloc(0)).toString('utf8'),
      /<m:oMath><m:r><m:t>x\+1<\/m:t><\/m:r><\/m:oMath>/,
    );
  });

  it('hoists namespace declarations when unwrapping w:ins or deleted w:p and rejects unbound prefixes', async () => {
    // w:ins carrying custom xmlns used by child element
    const insCustomNs = makeRichDocx({
      bodyInner:
        '<w:p><w:ins w:id="1" xmlns:custom="urn:example:custom">' +
        '<w:r custom:tag="yes"><w:t>Hoisted</w:t></w:r>' +
        '</w:ins></w:p>',
    });
    const { buffer: cleanCustom } = await acceptWordTrackedChanges(insCustomNs);
    assert.deepEqual(await extractWordBodyParagraphs(cleanCustom), ['Hoisted']);
    const customXml = (
      (await readAllMembers(cleanCustom)).get('word/document.xml') ?? Buffer.alloc(0)
    ).toString('utf8');
    assert.match(customXml, /xmlns:custom="urn:example:custom"/);

    // w:ins carrying default WordprocessingML xmlns
    const insDefaultNs = makeRichDocx({
      bodyInner: `<w:p><w:ins w:id="1" xmlns="${W_NS}"><r><t>DefaultNS</t></r></w:ins></w:p>`,
    });
    const { buffer: cleanDefault } = await acceptWordTrackedChanges(insDefaultNs);
    assert.deepEqual(await extractWordBodyParagraphs(cleanDefault), ['DefaultNS']);

    // Deleted w:p carrying xmlns:custom whose surviving inline run merges into the next paragraph
    const delParaCustomNs = makeRichDocx({
      bodyInner:
        '<w:p xmlns:custom="urn:example:custom"><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr>' +
        '<w:r custom:tag="kept"><w:t xml:space="preserve">First </w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>Second</w:t></w:r></w:p>',
    });
    const { buffer: cleanDelPara } = await acceptWordTrackedChanges(delParaCustomNs);
    assert.deepEqual(await extractWordBodyParagraphs(cleanDelPara), ['First Second']);
    const delParaXml = (
      (await readAllMembers(cleanDelPara)).get('word/document.xml') ?? Buffer.alloc(0)
    ).toString('utf8');
    assert.match(delParaXml, /xmlns:custom="urn:example:custom"/);

    // Unbound XML prefix fails closed
    const unbound = makeRichDocx({
      bodyInner: '<w:p><w:r ghost:attr="1"><w:t>Bad</w:t></w:r></w:p>',
    });
    await assert.rejects(
      () => acceptWordTrackedChanges(unbound),
      (err: unknown) =>
        err instanceof SafetyError && /unbound XML namespace prefix 'ghost'/.test(err.message),
    );
  });

  it('rejects Word 2010 conflict revisions and active conflictMode', async () => {
    const cases: { label: string; buf: Buffer; re: RegExp }[] = [
      {
        label: 'w14:conflictIns',
        buf: makeRichDocx({
          bodyInner:
            '<w:p><w14:conflictIns w:id="1"><w:r><w:t>A</w:t></w:r></w14:conflictIns></w:p>',
        }),
        re: /w14:conflictIns/,
      },
      {
        label: 'w14:conflictDel',
        buf: makeRichDocx({
          bodyInner:
            '<w:p><w14:conflictDel w:id="1"><w:r><w:delText>A</w:delText></w:r></w14:conflictDel></w:p>',
        }),
        re: /w14:conflictDel/,
      },
      {
        label: 'w14:customXmlConflictInsRangeStart',
        buf: makeRichDocx({
          bodyInner: '<w:p><w14:customXmlConflictInsRangeStart w:id="1"/></w:p>',
        }),
        re: /w14:customXmlConflictInsRangeStart/,
      },
      {
        label: 'active w14:conflictMode in settings.xml',
        buf: makeRichDocx({
          bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
          settingsInner: '<w14:conflictMode w:val="1"/>',
        }),
        re: /conflictMode/,
      },
    ];

    for (const c of cases) {
      await assert.rejects(
        () => acceptWordTrackedChanges(c.buf),
        (err: unknown) => err instanceof SafetyError && c.re.test(err.message),
        c.label,
      );
    }
  });

  it('writes valid 1980-01-01 DOS timestamps in rebuilt ZIP and enforces entry count cap', async () => {
    const source = makeRichDocx({
      bodyInner: '<w:p><w:ins w:id="1"><w:r><w:t>Stamped</w:t></w:r></w:ins></w:p>',
    });
    const { buffer: clean } = await acceptWordTrackedChanges(source);
    const reader = async (start: number, end: number) => clean.subarray(start, end);
    const entries = await listZipEntries(reader, clean.length);
    assert.ok(entries.length > 0);
    for (const entry of entries) {
      assert.equal(entry.modified, '1980-01-01T00:00:00Z', `bad date for ${entry.name}`);
    }

    await assert.rejects(
      () => acceptWordTrackedChanges(source, { maxEntries: 2 }),
      (err: unknown) => err instanceof SafetyError && /entry count/.test(err.message),
    );
  });
});

describe('deriveCleanDocxName and resolveBesideParentId', () => {
  it('derives a safe sibling .docx name and refuses overwrite/traversal/non-docx', () => {
    assert.equal(deriveCleanDocxName('Contract.docx'), 'Contract - clean.docx');
    assert.equal(
      deriveCleanDocxName('Contract.docx', 'Contract Accepted.docx'),
      'Contract Accepted.docx',
    );
    for (const [src, req] of [
      ['Contract.docm', undefined],
      ['Contract.txt', undefined],
      ['Contract.docx', 'Contract.docx'],
      ['Contract.docx', 'contract.DOCX'],
      ['Contract.docx', '../escape.docx'],
      ['Contract.docx', 'dir/file.docx'],
      ['Contract.docx', 'file.docm'],
      ['Contract.docx', 'file.txt'],
      ['Contract.docx', 'a..b.docx'],
    ] as const) {
      assert.throws(() => deriveCleanDocxName(src, req), SafetyError, `${src} -> ${req}`);
    }
  });

  it('resolves parent folder id and fails closed if subfolder path lacks id', () => {
    assert.equal(resolveBesideParentId({ parentReference: { id: 'folder-1' } }), 'folder-1');
    assert.equal(resolveBesideParentId({ parentReference: { path: '/drive/root:' } }), undefined);
    assert.equal(resolveBesideParentId({}), undefined);
    assert.throws(
      () => resolveBesideParentId({ parentReference: { path: '/drive/root:/Matters/A' } }),
      SafetyError,
    );
  });
});

describe('sharepoint_word_accept_tracked_changes MCP tool', () => {
  function setupServer(
    opts: {
      writes?: boolean;
      allowlist?: string;
      actor?: string | null;
      acl?: ReturnType<typeof parseActorAcl>;
      maxDownloadBytes?: number;
      maxUploadBytes?: number;
    } = {},
  ) {
    const env: Record<string, string> = {
      SHAREPOINT_WRITES_ENABLED: opts.writes === false ? 'false' : 'true',
      INT_SP_TENANT_ID: 't',
      INT_SP_CLIENT_ID: 'c',
      INT_SP_CLIENT_SECRET: 's',
    };
    const creds = new EnvCredSource({
      MSFT__ALPHA__TENANT_ID: 't',
      MSFT__ALPHA__CLIENT_ID: 'c',
      MSFT__ALPHA__CLIENT_SECRET: 's',
      ...(opts.allowlist ? { MSFT__ALPHA__SITE_ALLOWLIST: opts.allowlist } : {}),
    });
    const resolver = new TenantResolver(creds);
    const mcp = buildMcpServer(
      'alpha',
      {
        resolver,
        sitePolicy: loadSharePointSitePolicy(env),
        quotas: new DailyQuotaTracker(),
        maxDownloadBytes: opts.maxDownloadBytes ?? 5 * 1024 * 1024,
        maxUploadBytes: opts.maxUploadBytes ?? 5 * 1024 * 1024,
      },
      { actor: opts.actor ?? null, acl: opts.acl ?? ACL_OFF },
      // biome-ignore lint/suspicious/noExplicitAny: server internal registration access in tests
    ) as any;
    return (args: Record<string, unknown>) =>
      mcp._registeredTools.sharepoint_word_accept_tracked_changes.handler(args, {});
  }

  function installGraphStub(opts: {
    sourceName: string;
    sourceBytes: Buffer;
    parentReference?: { id?: string; path?: string };
    uploadStatus?: number;
    siteId?: string;
    driveSiteId?: string;
    folder?: boolean;
  }) {
    const requests: { method: string; path: string; contentType: string; body: Buffer | null }[] =
      [];
    let uploaded: Buffer | null = null;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.href.includes('/oauth2/')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      let body: Buffer | null = null;
      if (init?.body instanceof Uint8Array) body = Buffer.from(init.body);
      else if (typeof init?.body === 'string') body = Buffer.from(init.body);
      requests.push({
        method,
        path: `${u.pathname}${u.search}`,
        contentType: headers.get('content-type') ?? '',
        body,
      });

      if (method === 'GET' && u.pathname.includes('/sites/')) {
        return new Response(
          JSON.stringify({
            id: opts.siteId ?? 'site-1',
            webUrl: 'https://contoso.sharepoint.com/sites/Allowed',
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.pathname.endsWith('/drives/drive-1')) {
        return new Response(
          JSON.stringify({
            id: 'drive-1',
            sharePointIds: { siteId: opts.driveSiteId ?? opts.siteId ?? 'site-1' },
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.pathname.endsWith('/items/src-item')) {
        return new Response(
          JSON.stringify({
            id: 'src-item',
            name: opts.sourceName,
            size: opts.sourceBytes.length,
            ...(opts.folder ? { folder: { childCount: 0 } } : { file: { mimeType: DOCX_MIME } }),
            ...(opts.parentReference ? { parentReference: opts.parentReference } : {}),
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.pathname.endsWith('/items/src-item/content')) {
        return new Response(new Uint8Array(opts.sourceBytes), {
          status: 200,
          headers: { 'content-type': DOCX_MIME },
        });
      }
      if (method === 'PUT' && u.pathname.endsWith(':/content')) {
        if ((opts.uploadStatus ?? 200) >= 400) {
          return new Response(JSON.stringify({ error: { code: 'nameAlreadyExists' } }), {
            status: opts.uploadStatus,
          });
        }
        uploaded = body;
        const m = /:\/([^:/]+):\/content/.exec(u.pathname);
        const name = m?.[1] ? decodeURIComponent(m[1]) : 'clean.docx';
        return new Response(
          JSON.stringify({
            id: 'new-item',
            name,
            size: body?.length ?? 0,
            webUrl: `https://contoso.sharepoint.com/sites/Allowed/${encodeURIComponent(name)}`,
          }),
          { status: 200 },
        );
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;
    return { requests, getUploaded: () => uploaded };
  }

  it('writes a clean sibling copy with conflict=fail, leaves source untouched, and audits without body text', async () => {
    const source = makeRichDocx({
      bodyInner:
        '<w:p><w:r><w:t xml:space="preserve">Secret-Free </w:t></w:r>' +
        '<w:del w:id="1"><w:r><w:delText>DraftWord</w:delText></w:r></w:del>' +
        '<w:ins w:id="2"><w:r><w:t>FinalWord</w:t></w:r></w:ins></w:p>',
    });
    const stub = installGraphStub({
      sourceName: 'Memo.docx',
      sourceBytes: source,
      parentReference: { id: 'folder-parent' },
    });

    const logged: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logged.push(args.join(' '));
    try {
      const call = setupServer();
      const res = await call({ site_id: 'site-1', drive_id: 'drive-1', item_id: 'src-item' });
      assert.notEqual(res.isError, true, JSON.stringify(res));
      const text = res.content[0].text as string;
      assert.match(
        text,
        /url=https:\/\/contoso\.sharepoint\.com\/sites\/Allowed\/Memo%20-%20clean\.docx/,
      );
      assert.match(text, /source unchanged id=src-item/);
      assert.match(text, /"remainingRevisions":0/);
      assert.match(text, /"textVerified":true/);
    } finally {
      console.log = origLog;
    }

    const puts = stub.requests.filter((r) => r.method === 'PUT');
    assert.equal(puts.length, 1);
    assert.match(
      puts[0]?.path ?? '',
      /\/items\/folder-parent:\/Memo%20-%20clean\.docx:\/content\?@microsoft\.graph\.conflictBehavior=fail/,
    );
    assert.equal(puts[0]?.contentType, DOCX_MIME);
    // Zero mutations on source item.
    assert.equal(
      stub.requests.some(
        (r) =>
          r.method !== 'GET' &&
          (r.path.includes('/items/src-item') ||
            r.path.includes('/checkout') ||
            r.path.includes('/checkin')),
      ),
      false,
    );
    const uploaded = stub.getUploaded();
    assert.ok(uploaded);
    assert.deepEqual(await extractWordBodyParagraphs(uploaded), ['Secret-Free FinalWord']);

    const auditLine = logged.find((l) => l.includes('sharepoint_word_accept_tracked_changes'));
    assert.ok(auditLine);
    assert.doesNotMatch(auditLine, /FinalWord|DraftWord|Secret-Free/);
  });

  it('supports explicit name and drive root source', async () => {
    const source = makeRichDocx({
      bodyInner: '<w:p><w:ins w:id="1"><w:r><w:t>Root copy</w:t></w:r></w:ins></w:p>',
    });
    const stub = installGraphStub({
      sourceName: 'Draft.docx',
      sourceBytes: source,
      parentReference: { path: '/drive/root:' },
    });
    const call = setupServer();
    const res = await call({
      site_id: 'site-1',
      drive_id: 'drive-1',
      item_id: 'src-item',
      name: 'Accepted.docx',
    });
    assert.notEqual(res.isError, true, JSON.stringify(res));
    const put = stub.requests.find((r) => r.method === 'PUT');
    assert.match(
      put?.path ?? '',
      /\/root:\/Accepted\.docx:\/content\?@microsoft\.graph\.conflictBehavior=fail/,
    );
  });

  it('refuses overwrite, conflict 409 (no replace retry), folders, bad names, and missing parent id', async () => {
    const source = makeRichDocx({ bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>' });

    // Same name as source (case-insensitive)
    const s1 = installGraphStub({ sourceName: 'Memo.docx', sourceBytes: source });
    const call = setupServer();
    const rSame = await call({
      site_id: 'site-1',
      drive_id: 'drive-1',
      item_id: 'src-item',
      name: 'memo.DOCX',
    });
    assert.equal(rSame.isError, true);
    assert.equal(s1.requests.filter((r) => r.method === 'PUT').length, 0);

    // HTTP 409 conflict: must NOT retry with conflictBehavior=replace
    const s2 = installGraphStub({
      sourceName: 'Memo.docx',
      sourceBytes: source,
      parentReference: { id: 'folder-parent' },
      uploadStatus: 409,
    });
    const r409 = await call({ site_id: 'site-1', drive_id: 'drive-1', item_id: 'src-item' });
    assert.equal(r409.isError, true);
    assert.equal(s2.requests.filter((r) => r.method === 'PUT').length, 1);

    // Folder
    const s3 = installGraphStub({ sourceName: 'Docs', sourceBytes: Buffer.alloc(0), folder: true });
    const rFolder = await call({ site_id: 'site-1', drive_id: 'drive-1', item_id: 'src-item' });
    assert.equal(rFolder.isError, true);
    assert.equal(s3.requests.filter((r) => r.method === 'PUT').length, 0);

    // Missing parent id on subfolder path
    const s4 = installGraphStub({
      sourceName: 'Memo.docx',
      sourceBytes: source,
      parentReference: { path: '/drive/root:/Matters/Alpha' },
    });
    const rNoParent = await call({ site_id: 'site-1', drive_id: 'drive-1', item_id: 'src-item' });
    assert.equal(rNoParent.isError, true);
    assert.equal(s4.requests.filter((r) => r.method === 'PUT').length, 0);
  });

  it('refuses protected, unsupported, and deleted-image DOCX with zero upload calls', async () => {
    const protectedDoc = makeRichDocx({
      bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>',
      settingsInner: '<w:documentProtection w:enforcement="1"/>',
    });
    const stub = installGraphStub({
      sourceName: 'Protected.docx',
      sourceBytes: protectedDoc,
      parentReference: { id: 'folder-parent' },
    });
    const call = setupServer();
    const res = await call({ site_id: 'site-1', drive_id: 'drive-1', item_id: 'src-item' });
    assert.equal(res.isError, true);
    assert.equal(stub.requests.filter((r) => r.method === 'PUT').length, 0);

    const deletedImageDoc = makeRichDocx({
      bodyInner:
        '<w:p><w:del w:id="1"><w:r><w:drawing><a:blip r:embed="rIdL"/></w:drawing></w:r></w:del></w:p>',
    });
    const stubImg = installGraphStub({
      sourceName: 'DeletedImage.docx',
      sourceBytes: deletedImageDoc,
      parentReference: { id: 'folder-parent' },
    });
    const resImg = await call({ site_id: 'site-1', drive_id: 'drive-1', item_id: 'src-item' });
    assert.equal(resImg.isError, true);
    assert.equal(stubImg.requests.filter((r) => r.method === 'PUT').length, 0);
  });

  it('enforces writes gate, actor gate, site allowlist, drive binding, hubAgent refusal, and size caps', async () => {
    const source = makeRichDocx({ bodyInner: '<w:p><w:r><w:t>Hi</w:t></w:r></w:p>' });

    // Writes disabled
    const stubOff = installGraphStub({ sourceName: 'Memo.docx', sourceBytes: source });
    const callOff = setupServer({ writes: false });
    const rOff = await callOff({ site_id: 'site-1', drive_id: 'drive-1', item_id: 'src-item' });
    assert.equal(rOff.isError, true);
    assert.match(rOff.content[0].text, /SHAREPOINT_WRITES_ENABLED/);
    assert.equal(stubOff.requests.length, 0);

    // No actor with actorAcl enabled
    const callNoActor = setupServer({
      actor: null,
      acl: parseActorAcl({
        actorAcl: true,
        openSites: ['https://contoso.sharepoint.com/sites/Allowed'],
      }),
    });
    const rNoActor = await callNoActor({
      site_id: 'site-1',
      drive_id: 'drive-1',
      item_id: 'src-item',
    });
    assert.equal(rNoActor.isError, true);
    assert.match(rNoActor.content[0].text, /no Microsoft user/);

    // Site allowlist mismatch (drive belongs to foreign site)
    const stubForeign = installGraphStub({
      sourceName: 'Memo.docx',
      sourceBytes: source,
      siteId: 'site-1',
      driveSiteId: 'site-foreign',
    });
    const callAllow = setupServer({ allowlist: 'site-1' });
    const rForeign = await callAllow({
      site_id: 'site-1',
      drive_id: 'drive-1',
      item_id: 'src-item',
    });
    assert.equal(rForeign.isError, true);
    assert.equal(stubForeign.requests.filter((r) => r.method === 'PUT').length, 0);

    // hub-agent allowlist stays unchanged (refused even with private office scope)
    const refusal = hubAgentToolRefusal(
      'sharepoint_word_accept_tracked_changes',
      { site_id: 'site-1', drive_id: 'drive-1', item_id: 'src-item' },
      'alpha',
      parseActorAcl({ hubAgent: true }),
      {
        audit: 'Hub agent (Bot) for User',
        grants: [],
        fetchMalformed: false,
        office: {
          tenant: 'alpha',
          turn: '11111111-1111-4111-8111-111111111111',
          expires: Date.now() + 60_000,
        },
      },
    );
    assert.match(refusal ?? '', /allowlist/);

    // MAX_DOWNLOAD_BYTES refusal
    const stubBig = installGraphStub({ sourceName: 'Memo.docx', sourceBytes: source });
    const callSmallDl = setupServer({ maxDownloadBytes: 10 });
    const rSmallDl = await callSmallDl({
      site_id: 'site-1',
      drive_id: 'drive-1',
      item_id: 'src-item',
    });
    assert.equal(rSmallDl.isError, true);
    assert.match(rSmallDl.content[0].text, /MAX_DOWNLOAD_BYTES/);
    assert.equal(stubBig.requests.filter((r) => r.method === 'PUT').length, 0);

    // MAX_UPLOAD_BYTES refusal
    const stubBigUp = installGraphStub({
      sourceName: 'Memo.docx',
      sourceBytes: source,
      parentReference: { id: 'folder-parent' },
    });
    const callSmallUp = setupServer({ maxUploadBytes: 10 });
    const rSmallUp = await callSmallUp({
      site_id: 'site-1',
      drive_id: 'drive-1',
      item_id: 'src-item',
    });
    assert.equal(rSmallUp.isError, true);
    assert.match(rSmallUp.content[0].text, /exceeds size cap/);
    assert.equal(stubBigUp.requests.filter((r) => r.method === 'PUT').length, 0);
  });
});

describe('unscanned preview and embedded content', () => {
  it('refuses a package that carries a thumbnail preview', async () => {
    const buf = makeRichDocx({
      bodyInner: '<w:p><w:r><w:t>Hello</w:t></w:r></w:p>',
      extraMembers: [{ name: 'docProps/thumbnail.jpeg', data: TINY_PNG }],
    });
    await assert.rejects(() => acceptWordTrackedChanges(buf), /thumbnail preview/);
  });

  it('refuses a package that carries an embedded package', async () => {
    const buf = makeRichDocx({
      bodyInner: '<w:p><w:r><w:t>Hello</w:t></w:r></w:p>',
      extraMembers: [{ name: 'word/embeddings/oleObject1.bin', data: Buffer.from('embedded') }],
    });
    await assert.rejects(() => acceptWordTrackedChanges(buf), /embedded package/);
  });

  it('refuses a package that contains altChunk', async () => {
    const buf = makeRichDocx({
      bodyInner: '<w:altChunk r:id="rId9"/><w:p><w:r><w:t>Hello</w:t></w:r></w:p>',
    });
    await assert.rejects(() => acceptWordTrackedChanges(buf), /altChunk/);
  });
});

describe('spoke-path redline then accept reachability', () => {
  function installGraphPassthroughStub(sourceName: string, sourceBytes: Buffer) {
    const uploads = new Map<string, Buffer>();
    const mutatingPaths: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const u = new URL(urlStr);
      if (u.hostname === '127.0.0.1') {
        return origFetch(input, init);
      }
      if (u.href.includes('/oauth2/')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      const method = init?.method ?? 'GET';
      if (method !== 'GET') mutatingPaths.push(`${method} ${u.pathname}${u.search}`);
      if (method === 'GET' && u.pathname.includes('/sites/')) {
        return new Response(
          JSON.stringify({
            id: 'site-1',
            webUrl: 'https://contoso.sharepoint.com/sites/Allowed',
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.pathname.endsWith('/drives/drive-1')) {
        return new Response(
          JSON.stringify({ id: 'drive-1', sharePointIds: { siteId: 'site-1' } }),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.pathname.endsWith('/items/redlined-item')) {
        return new Response(
          JSON.stringify({
            id: 'redlined-item',
            name: sourceName,
            size: sourceBytes.length,
            file: { mimeType: DOCX_MIME },
            parentReference: { id: 'folder-parent' },
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.pathname.endsWith('/items/redlined-item/content')) {
        return new Response(new Uint8Array(sourceBytes), {
          status: 200,
          headers: { 'content-type': DOCX_MIME },
        });
      }
      if (method === 'PUT' && u.pathname.endsWith(':/content')) {
        const body =
          init?.body instanceof Uint8Array
            ? Buffer.from(init.body)
            : typeof init?.body === 'string'
              ? Buffer.from(init.body)
              : Buffer.alloc(0);
        const m = /:\/([^:/]+):\/content/.exec(u.pathname);
        const name = m?.[1] ? decodeURIComponent(m[1]) : 'clean.docx';
        if (uploads.has(name)) {
          return new Response(JSON.stringify({ error: { code: 'nameAlreadyExists' } }), {
            status: 409,
          });
        }
        uploads.set(name, body);
        return new Response(
          JSON.stringify({
            id: `clean-${uploads.size}`,
            name,
            size: body.length,
            webUrl: `https://contoso.sharepoint.com/sites/Allowed/${encodeURIComponent(name)}`,
          }),
          { status: 200 },
        );
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;
    return { uploads, mutatingPaths };
  }

  it('serves sharepoint_word_accept_tracked_changes over HTTP for both loopback and sharepoint-main persona calls', async () => {
    const source = makeRichDocx({
      bodyInner:
        '<w:p><w:r><w:t xml:space="preserve">Payment is due within </w:t></w:r>' +
        '<w:del w:id="1"><w:r><w:delText>thirty days</w:delText></w:r></w:del>' +
        '<w:ins w:id="2"><w:r><w:t>fifteen days</w:t></w:r></w:ins>' +
        '<w:r><w:t>.</w:t></w:r></w:p>',
    });
    const stub = installGraphPassthroughStub('Agreement.docx', source);
    const { app } = createApp({
      SHAREPOINT_WRITES_ENABLED: 'true',
      MSFT__ALPHA__TENANT_ID: 't',
      MSFT__ALPHA__CLIENT_ID: 'c',
      MSFT__ALPHA__CLIENT_SECRET: 's',
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;

    try {
      const postMcp = async (
        rpcId: string,
        args: Record<string, unknown>,
        extraHeaders: Record<string, string> = {},
      ) => {
        const res = await origFetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'x-axle-tenant': 'alpha',
            ...extraHeaders,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            method: 'tools/call',
            params: { name: 'sharepoint_word_accept_tracked_changes', arguments: args },
          }),
        });
        assert.equal(res.status, 200);
        return res.text();
      };

      const loopbackBody = await postMcp('office-accept', {
        site_id: 'site-1',
        drive_id: 'drive-1',
        item_id: 'redlined-item',
      });
      assert.match(loopbackBody, /"remainingRevisions":0|\\"remainingRevisions\\":0/);
      assert.match(loopbackBody, /"textVerified":true|\\"textVerified\\":true/);
      assert.ok(stub.uploads.has('Agreement - clean.docx'));
      assert.deepEqual(
        await extractWordBodyParagraphs(
          stub.uploads.get('Agreement - clean.docx') ?? Buffer.alloc(0),
        ),
        ['Payment is due within fifteen days.'],
      );

      const personaBody = await postMcp(
        'persona-accept',
        {
          site_id: 'site-1',
          drive_id: 'drive-1',
          item_id: 'redlined-item',
          name: 'Agreement - accepted.docx',
        },
        { 'x-axle-persona': 'main' },
      );
      assert.match(personaBody, /"remainingRevisions":0|\\"remainingRevisions\\":0/);
      assert.ok(stub.uploads.has('Agreement - accepted.docx'));
      assert.equal(
        stub.mutatingPaths.some((p) => p.includes('/items/redlined-item')),
        false,
      );
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('proves a default spoke seat limited to office tools can redline and accept via loopback plugin and sharepoint-main', async (t) => {
    const writer = join(WORD_SCRIPTS_DIR, 'write_docx.py');
    const redliner = join(WORD_SCRIPTS_DIR, 'redline_docx.py');
    const pluginPath = join(REPO_ROOT, 'plugins/office-document-accept/dist/index.js');
    const agentsPath = join(REPO_ROOT, 'packs/spoke-base/defaults/agents.local.json5');
    const json5Path = join(REPO_ROOT, 'services/sidecar/src/json5.js');
    const globsPath = join(REPO_ROOT, 'services/control-api/src/globs.js');

    if (
      !existsSync(writer) ||
      !existsSync(redliner) ||
      !existsSync(pluginPath) ||
      !existsSync(agentsPath) ||
      !existsSync(json5Path) ||
      !existsSync(globsPath)
    ) {
      t.skip('monorepo spoke-base/plugin files are not present in this isolated build context');
      return;
    }

    // 1. Verify default spoke seat tool policy allows BOTH plugin loopback and sharepoint-main paths.
    const { parseJson5 } = (await import(pathToFileURL(json5Path).href)) as {
      parseJson5: (text: string) => {
        entries: Record<string, { tools?: { allow?: string[]; deny?: string[] } }>;
      };
    };
    const { matchesAny } = (await import(pathToFileURL(globsPath).href)) as {
      matchesAny: (tool: string, patterns: string[]) => boolean;
    };
    const agents = parseJson5(readFileSync(agentsPath, 'utf8'));
    const mainTools = agents.entries.main?.tools;
    assert.ok(mainTools?.allow);
    const mainAllows = (tool: string) =>
      matchesAny(tool, mainTools.allow ?? []) && !matchesAny(tool, mainTools.deny ?? []);
    assert.equal(mainAllows('office_document_redline'), true);
    assert.equal(mainAllows('office_document_accept'), true);
    assert.equal(mainAllows('sharepoint-main__sharepoint_word_accept_tracked_changes'), true);
    assert.equal(mainAllows('sharepoint__sharepoint_word_accept_tracked_changes'), true);
    assert.equal(mainAllows('sharepoint-main__sharepoint_delete_item'), false);
    assert.equal(mainAllows('sharepoint__sharepoint_delete_item'), false);

    // 2. Produce a real redlined .docx using write_docx.py + redline_docx.py.
    const work = mkdtempSync(join(tmpdir(), 'spoke-redline-accept-'));
    let mcpSrv: ReturnType<ReturnType<typeof createApp>['app']['listen']> | null = null;
    let proxySrv: ReturnType<typeof createServer> | null = null;
    try {
      const mdPath = join(work, 'engagement.md');
      const srcPath = join(work, 'engagement.docx');
      const editsPath = join(work, 'edits.json');
      const redlinedPath = join(work, 'engagement-redline.docx');
      writeFileSync(mdPath, '# Engagement\nPayment is due within thirty days.\n');
      execFileSync('python3', [writer, srcPath, mdPath]);
      writeFileSync(
        editsPath,
        JSON.stringify({
          author: 'Counsel',
          date: '2026-12-30T12:00:00Z',
          edits: [{ op: 'replace', find: 'thirty days', text: 'fifteen days' }],
        }),
      );
      const redlineReport = JSON.parse(
        execFileSync('python3', [redliner, srcPath, editsPath, redlinedPath]).toString('utf8'),
      ) as { ok: boolean; verification: { acceptMatchesEdits: boolean } };
      assert.equal(redlineReport.ok, true);
      assert.equal(redlineReport.verification.acceptMatchesEdits, true);
      const redlinedBytes = readFileSync(redlinedPath);

      // 3. Start real mcp-sharepoint server + sidecar-style loopback /mcp/sharepoint proxy.
      const stub = installGraphPassthroughStub('Engagement redline.docx', redlinedBytes);
      const { app } = createApp({
        SHAREPOINT_WRITES_ENABLED: 'true',
        MSFT__ALPHA__TENANT_ID: 't',
        MSFT__ALPHA__CLIENT_ID: 'c',
        MSFT__ALPHA__CLIENT_SECRET: 's',
      } as NodeJS.ProcessEnv);
      mcpSrv = app.listen(0, '127.0.0.1');
      await new Promise((r) => mcpSrv?.once('listening', r));
      const mcpPort = (mcpSrv.address() as { port: number }).port;

      const seenProxyPaths: string[] = [];
      proxySrv = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', async () => {
          seenProxyPaths.push(req.url ?? '');
          if (req.url !== '/mcp/sharepoint') {
            res.writeHead(404).end();
            return;
          }
          const upstreamHeaders: Record<string, string> = {
            'content-type': String(req.headers['content-type'] ?? 'application/json'),
            accept: String(req.headers.accept ?? 'application/json, text/event-stream'),
            'x-axle-tenant': 'alpha',
          };
          if (typeof req.headers['x-axle-persona'] === 'string') {
            upstreamHeaders['x-axle-persona'] = req.headers['x-axle-persona'];
          }
          const upstream = await origFetch(`http://127.0.0.1:${mcpPort}/mcp`, {
            method: 'POST',
            headers: upstreamHeaders,
            body: Buffer.concat(chunks),
          });
          const body = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(upstream.status, {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
          });
          res.end(body);
        });
      });
      await new Promise<void>((r) => proxySrv?.listen(0, '127.0.0.1', () => r()));
      const proxyPort = (proxySrv.address() as { port: number }).port;

      // 4. Exercise office_document_accept plugin tool on a seat limited ONLY to office tools.
      const req = createRequire(import.meta.url);
      const acceptPlugin = req(pluginPath) as {
        createAcceptTool: (
          ctx: { agentId?: string },
          allowedAgents: string[],
          opts?: Record<string, unknown>,
        ) => {
          name: string;
          execute: (
            id: string,
            params: Record<string, unknown>,
          ) => Promise<{ isError?: boolean; content: { type: string; text: string }[] }>;
        } | null;
      };
      assert.equal(acceptPlugin.createAcceptTool({ agentId: 'reviewer' }, ['main']), null);
      const acceptTool = acceptPlugin.createAcceptTool({ agentId: 'main' }, ['main'], {
        mcpUrl: `http://127.0.0.1:${proxyPort}/mcp/sharepoint`,
        loadSdk: async () => null,
        managedProxyActive: () => false,
      });
      assert.ok(acceptTool);
      assert.equal(acceptTool.name, 'office_document_accept');

      const pluginRes = await acceptTool.execute('call-accept-1', {
        site_id: 'site-1',
        drive_id: 'drive-1',
        item_id: 'redlined-item',
      });
      assert.notEqual(pluginRes.isError, true, JSON.stringify(pluginRes));
      const pluginText = pluginRes.content.map((c) => c.text).join('\n');
      assert.match(pluginText, /"remainingRevisions":0/);
      assert.match(pluginText, /"textVerified":true/);
      assert.match(pluginText, /source unchanged id=redlined-item/);
      assert.deepEqual(seenProxyPaths, ['/mcp/sharepoint']);

      const cleanBuf = stub.uploads.get('Engagement redline - clean.docx');
      assert.ok(cleanBuf, 'expected clean sibling copy uploaded via loopback plugin');
      assert.deepEqual(await extractWordBodyParagraphs(cleanBuf), [
        'Engagement',
        'Payment is due within fifteen days.',
      ]);
      const cleanMembers = await readAllMembers(cleanBuf);
      const cleanDocXml = (cleanMembers.get('word/document.xml') ?? Buffer.alloc(0)).toString(
        'utf8',
      );
      assertNoRevisionTags(cleanDocXml, 'word/document.xml');

      // 5. Exercise sharepoint-main persona client path through the same loopback proxy.
      const personaRes = await origFetch(`http://127.0.0.1:${proxyPort}/mcp/sharepoint`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-axle-persona': 'main',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'sharepoint-main-accept',
          method: 'tools/call',
          params: {
            name: 'sharepoint_word_accept_tracked_changes',
            arguments: {
              site_id: 'site-1',
              drive_id: 'drive-1',
              item_id: 'redlined-item',
              name: 'Engagement - accepted.docx',
            },
          },
        }),
      });
      assert.equal(personaRes.status, 200);
      const personaText = await personaRes.text();
      assert.match(personaText, /"remainingRevisions":0|\\"remainingRevisions\\":0/);
      const personaBuf = stub.uploads.get('Engagement - accepted.docx');
      assert.ok(personaBuf, 'expected clean sibling copy uploaded via sharepoint-main');
      assert.deepEqual(await extractWordBodyParagraphs(personaBuf), [
        'Engagement',
        'Payment is due within fifteen days.',
      ]);
      // Redlined source item was never mutated on either path.
      assert.equal(
        stub.mutatingPaths.some((p) => p.includes('/items/redlined-item')),
        false,
      );
    } finally {
      if (proxySrv) await new Promise((r) => proxySrv?.close(r));
      if (mcpSrv) await new Promise((r) => mcpSrv?.close(r));
      rmSync(work, { recursive: true, force: true });
    }
  });
});
