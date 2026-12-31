'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const plugin = require('../dist/index.js');
const pptx = require('../dist/pptx.js');
const zip = require('../dist/zip.js');

function crc32(buf) {
  return zlib.crc32(buf) >>> 0;
}

function buildZip(members) {
  const locals = [];
  const cens = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const raw = Buffer.isBuffer(m.data) ? m.data : Buffer.from(m.data, 'utf8');
    const body = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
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
    cen.writeUInt16LE(0x800, 8);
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

function slideXml(text, opts = {}) {
  const cx = opts.cx ?? 8229600;
  const cy = opts.cy ?? 1143000;
  const sz = opts.sz ?? 1800;
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:spTree>' +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr/>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    `<p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr sz="${sz}"/><a:t>${text}</a:t></a:r></a:p></p:txBody>` +
    '</p:sp></p:spTree></p:cSld></p:sld>'
  );
}

function notesXml(text) {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    `<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`
  );
}

function relsXml(entries) {
  const body = entries
    .map((e) => `<Relationship Id="${e.id}" Type="${e.type}" Target="${e.target}"/>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    body +
    '</Relationships>'
  );
}

const SLIDE_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide';
const LAYOUT_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout';
const NOTES_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide';
const OFFICE_DOC_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';

function syntheticDeck(opts = {}) {
  const slide2 = opts.slide2Text ?? 'Timeline';
  const members = [
    {
      name: '[Content_Types].xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '<Override PartName="/ppt/slides/slide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
        '<Override PartName="/ppt/notesSlides/notesSlide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data: relsXml([{ id: 'rId1', type: OFFICE_DOC_TYPE, target: 'ppt/presentation.xml' }]),
    },
    {
      name: 'ppt/presentation.xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
        'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
        '<p:sldIdLst>' +
        '<p:sldId id="256" r:id="rId2"/>' +
        '<p:sldId id="257" r:id="rId3"/>' +
        '<p:sldId id="258" r:id="rId4"/>' +
        '</p:sldIdLst>' +
        '<p:sldSz cx="12192000" cy="6858000"/>' +
        '</p:presentation>',
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: relsXml([
        { id: 'rId2', type: SLIDE_TYPE, target: 'slides/slide1.xml' },
        { id: 'rId3', type: SLIDE_TYPE, target: 'slides/slide2.xml' },
        { id: 'rId4', type: SLIDE_TYPE, target: 'slides/slide3.xml' },
      ]),
    },
    { name: 'ppt/slides/slide1.xml', data: slideXml('Cover') },
    { name: 'ppt/slides/slide2.xml', data: slideXml(slide2, opts.slide2Box) },
    { name: 'ppt/slides/slide3.xml', data: slideXml('Close') },
    {
      name: 'ppt/slides/_rels/slide1.xml.rels',
      data: relsXml([
        { id: 'rId1', type: LAYOUT_TYPE, target: '../slideLayouts/slideLayout1.xml' },
      ]),
    },
    {
      name: 'ppt/slides/_rels/slide2.xml.rels',
      data: relsXml([
        { id: 'rId1', type: LAYOUT_TYPE, target: '../slideLayouts/slideLayout1.xml' },
        { id: 'rId2', type: NOTES_TYPE, target: '../notesSlides/notesSlide2.xml' },
      ]),
    },
    {
      name: 'ppt/slides/_rels/slide3.xml.rels',
      data: relsXml([
        { id: 'rId1', type: LAYOUT_TYPE, target: '../slideLayouts/slideLayout1.xml' },
      ]),
    },
    {
      name: 'ppt/notesSlides/notesSlide2.xml',
      data: notesXml('Speaker note'),
    },
    {
      name: 'ppt/notesSlides/_rels/notesSlide2.xml.rels',
      data: relsXml([{ id: 'rId1', type: SLIDE_TYPE, target: '../slides/slide2.xml' }]),
    },
    {
      name: 'ppt/slideLayouts/slideLayout1.xml',
      data: '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
    },
    {
      name: 'ppt/slideMasters/slideMaster1.xml',
      data: '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
    },
  ];
  if (opts.extraMembers) members.push(...opts.extraMembers);
  return buildZip(members);
}

function hashesByName(buf) {
  const members = zip.readZip(buf);
  const out = {};
  for (const m of members) {
    out[m.name] = crypto.createHash('sha256').update(m.data).digest('hex');
  }
  return out;
}

test('duplicate slide 2 twice, replace text on copies, originals stay byte-identical', () => {
  const source = syntheticDeck();
  const before = hashesByName(source);
  const result = pptx.duplicateSlides(source, {
    slide: 2,
    copies: 2,
    replacements: [{ find: 'Timeline', text: 'Updated plan' }],
  });
  const after = hashesByName(result.buffer);
  for (const name of [
    'ppt/slides/slide1.xml',
    'ppt/slides/slide2.xml',
    'ppt/slides/slide3.xml',
    'ppt/notesSlides/notesSlide2.xml',
    'ppt/slideLayouts/slideLayout1.xml',
    'ppt/slideMasters/slideMaster1.xml',
  ]) {
    assert.equal(after[name], before[name], name);
  }
  const members = zip.readZip(result.buffer);
  const names = members.map((m) => m.name);
  assert.ok(names.includes('ppt/slides/slide4.xml'));
  assert.ok(names.includes('ppt/slides/slide5.xml'));
  const copyA = members.find((m) => m.name === 'ppt/slides/slide4.xml').data.toString('utf8');
  const copyB = members.find((m) => m.name === 'ppt/slides/slide5.xml').data.toString('utf8');
  assert.match(copyA, /Updated plan/);
  assert.match(copyB, /Updated plan/);
  assert.doesNotMatch(copyA, /Timeline/);
  const original = members.find((m) => m.name === 'ppt/slides/slide2.xml').data.toString('utf8');
  assert.match(original, /Timeline/);
  const presentation = members.find((m) => m.name === 'ppt/presentation.xml').data.toString('utf8');
  const ids = [...presentation.matchAll(/<p:sldId [^/]*\/>/g)];
  assert.equal(ids.length, 5);
  assert.equal(result.fit.ok, true);
  assert.equal(result.fit.method, 'shape-geometry');
});

test('output package keeps consistent content types and relationships', () => {
  const result = pptx.duplicateSlides(syntheticDeck(), {
    slide: 2,
    copies: 2,
    replacements: [{ find: 'Timeline', text: 'Next step' }],
  });
  const members = zip.readZip(result.buffer);
  const byName = Object.fromEntries(members.map((m) => [m.name, m.data.toString('utf8')]));
  assert.match(byName['[Content_Types].xml'], /\/ppt\/slides\/slide4\.xml/);
  assert.match(byName['[Content_Types].xml'], /\/ppt\/slides\/slide5\.xml/);
  assert.match(byName['ppt/_rels/presentation.xml.rels'], /slides\/slide4\.xml/);
  assert.match(byName['ppt/_rels/presentation.xml.rels'], /slides\/slide5\.xml/);
  assert.match(byName['ppt/slides/_rels/slide4.xml.rels'], /slideLayouts\/slideLayout1\.xml/);
  assert.match(byName['ppt/slides/_rels/slide5.xml.rels'], /slideLayouts\/slideLayout1\.xml/);
  assert.ok(byName['ppt/notesSlides/notesSlide4.xml'] || byName['ppt/notesSlides/notesSlide3.xml']);
});

test('macro-enabled, malformed, and oversized input is refused', () => {
  const macro = syntheticDeck({
    extraMembers: [{ name: 'ppt/vbaProject.bin', data: Buffer.from('macro') }],
  });
  assert.throws(
    () => pptx.duplicateSlides(macro, { slide: 2, copies: 2, replacements: [] }),
    /macro/i,
  );
  assert.throws(
    () => pptx.duplicateSlides(Buffer.from('not-a-zip'), { slide: 2, copies: 2, replacements: [] }),
    /zip|malformed|package/i,
  );
  const huge = Buffer.alloc(9 * 1024 * 1024, 1);
  assert.throws(
    () => pptx.duplicateSlides(huge, { slide: 2, copies: 2, replacements: [] }),
    /large|size|MiB/i,
  );
});

test('fit check flags overflowing replacement text', () => {
  const source = syntheticDeck({
    slide2Box: { cx: 914400, cy: 228600, sz: 1800 },
  });
  assert.throws(
    () =>
      pptx.duplicateSlides(source, {
        slide: 2,
        copies: 2,
        replacements: [
          {
            find: 'Timeline',
            text: 'This replacement sentence is far too long to fit inside the narrow title box',
          },
        ],
      }),
    /fit|overflow/i,
  );
});

test('only explicitly enabled agents receive the tool and paths are refused', () => {
  assert.equal(plugin.createTool({ agentId: 'main' }, []), null);
  assert.equal(plugin.createTool({ agentId: 'reviewer' }, ['main']), null);
  const tool = plugin.createTool({ agentId: 'main' }, ['main']);
  assert.equal(tool.name, 'office_pptx_duplicate_slides');
  assert.equal(tool.parameters.additionalProperties, false);
  for (const forbidden of ['path', 'file', 'bytes', 'content_base64']) {
    assert.equal(tool.parameters.properties[forbidden], undefined);
  }
  assert.throws(() => plugin.validateArgs({ path: '/tmp/deck.pptx', slide: 2 }), /path|argument/i);
  assert.throws(
    () => plugin.validateArgs({ inbound_name: '../secret.pptx', slide: 2 }),
    /name|path/i,
  );
});

test('stages inbound pptx for this conversation and returns an artifact handle', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-'));
  const inbound = path.join(root, 'media', 'inbound', 'conv-a');
  await fsp.mkdir(inbound, { recursive: true });
  await fsp.writeFile(path.join(inbound, 'deck.pptx'), syntheticDeck());
  await fsp.mkdir(path.join(root, 'media', 'outbound'), { recursive: true });
  try {
    const staged = await plugin.stageSource(
      { inbound_name: 'deck.pptx' },
      { stateDir: root, conversationId: 'conv-a' },
    );
    assert.equal(staged.kind, 'inbound');
    const tool = plugin.createTool({ agentId: 'main', conversationId: 'conv-a' }, ['main'], {
      stateDir: root,
    });
    const result = await tool.execute('call-1', {
      inbound_name: 'deck.pptx',
      slide: 2,
      copies: 2,
      replacements: [{ find: 'Timeline', text: 'Updated plan' }],
      name: 'deck-copies.pptx',
    });
    assert.equal(result.isError, undefined);
    const payload = JSON.parse(result.content[0].text);
    assert.match(payload.handle, /^axle-artifact:[0-9a-f]{32}$/);
    assert.equal(payload.fit.ok, true);
    const id = payload.handle.slice('axle-artifact:'.length);
    const outFile = path.join(root, 'media', 'outbound', 'axle-artifacts', `${id}.pptx`);
    const outBytes = await fsp.readFile(outFile);
    const members = zip.readZip(outBytes);
    assert.ok(members.some((m) => m.name === 'ppt/slides/slide4.xml'));
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('channel session keys with @ and colon are accepted as conversation ids', async () => {
  const keys = [
    'agent:main:msteams:19:meeting_synth@thread.v2',
    'agent:main:mattermost:channel:town-square',
    'mattermost:example:main:conversation:synth-1',
  ];
  for (const key of keys) {
    assert.equal(plugin.conversationOf({ sessionKey: key }, {}), key);
  }
  for (const bad of ['../escape', 'a/b', 'a\\b', 'conv/../x', '.', '..']) {
    assert.throws(() => plugin.conversationOf({ sessionKey: bad }, {}), /conversation/i);
  }
});

test('realistic channel session key stages inbound pptx from its own folder', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-key-'));
  const key = 'agent:main:msteams:19:meeting_synth@thread.v2';
  const inbound = path.join(root, 'media', 'inbound', key);
  await fsp.mkdir(inbound, { recursive: true });
  await fsp.writeFile(path.join(inbound, 'deck.pptx'), syntheticDeck());
  try {
    const staged = await plugin.stageSource(
      { inbound_name: 'deck.pptx' },
      { stateDir: root, conversationId: key },
    );
    assert.equal(staged.kind, 'inbound');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('missing conversation inbound folder does not fall back to the shared inbound root', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-nofolder-'));
  await fsp.mkdir(path.join(root, 'media', 'inbound'), { recursive: true });
  await fsp.writeFile(path.join(root, 'media', 'inbound', 'deck.pptx'), syntheticDeck());
  try {
    await assert.rejects(
      () =>
        plugin.stageSource(
          { inbound_name: 'deck.pptx' },
          { stateDir: root, conversationId: 'agent:main:mattermost:channel:town-square' },
        ),
      /inbound folder|conversation/i,
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('artifact handle must belong to the calling persona or conversation and must not be expired', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-art-'));
  const outDir = path.join(root, 'media', 'outbound', 'axle-artifacts');
  await fsp.mkdir(outDir, { recursive: true });
  const deck = syntheticDeck();
  const writeHandle = async (id, record) => {
    await fsp.writeFile(path.join(outDir, `${id}.pptx`), deck);
    await fsp.writeFile(path.join(outDir, `${id}.json`), JSON.stringify(record));
  };
  const ownId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const otherId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const expiredId = 'cccccccccccccccccccccccccccccccc';
  const sha = crypto.createHash('sha256').update(deck).digest('hex');
  await writeHandle(ownId, {
    id: ownId,
    ext: '.pptx',
    name: 'own.pptx',
    sha256: sha,
    agentId: 'main',
    conversationId: 'agent:main:mattermost:channel:town-square',
    createdAt: Date.now(),
  });
  await writeHandle(otherId, {
    id: otherId,
    ext: '.pptx',
    name: 'other.pptx',
    sha256: sha,
    agentId: 'reviewer',
    conversationId: 'agent:reviewer:mattermost:channel:other',
    createdAt: Date.now(),
  });
  await writeHandle(expiredId, {
    id: expiredId,
    ext: '.pptx',
    name: 'expired.pptx',
    sha256: sha,
    agentId: 'main',
    conversationId: 'agent:main:mattermost:channel:town-square',
    createdAt: Date.now() - 25 * 60 * 60 * 1000,
  });
  try {
    const own = await plugin.stageSource(
      { artifact: `axle-artifact:${ownId}` },
      {
        stateDir: root,
        agentId: 'main',
        conversationId: 'agent:main:mattermost:channel:town-square',
      },
    );
    assert.equal(own.kind, 'artifact');
    await assert.rejects(
      () =>
        plugin.stageSource(
          { artifact: `axle-artifact:${otherId}` },
          {
            stateDir: root,
            agentId: 'main',
            conversationId: 'agent:main:mattermost:channel:town-square',
          },
        ),
      /persona|conversation|belong/i,
    );
    await assert.rejects(
      () =>
        plugin.stageSource(
          { artifact: `axle-artifact:${expiredId}` },
          {
            stateDir: root,
            agentId: 'main',
            conversationId: 'agent:main:mattermost:channel:town-square',
          },
        ),
      /expired|unknown/i,
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('arbitrary filesystem path and other-conversation inbound files are refused', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-deny-'));
  await fsp.mkdir(path.join(root, 'media', 'inbound', 'conv-a'), { recursive: true });
  await fsp.mkdir(path.join(root, 'media', 'inbound', 'conv-b'), { recursive: true });
  await fsp.writeFile(path.join(root, 'media', 'inbound', 'conv-b', 'other.pptx'), syntheticDeck());
  const outside = path.join(root, 'outside.pptx');
  await fsp.writeFile(outside, syntheticDeck());
  try {
    await assert.rejects(
      () => plugin.stageSource({ path: outside }, { stateDir: root, conversationId: 'conv-a' }),
      /path|argument|inbound|artifact/i,
    );
    await assert.rejects(
      () =>
        plugin.stageSource(
          { inbound_name: 'other.pptx' },
          { stateDir: root, conversationId: 'conv-a' },
        ),
      /inbound|conversation|not available/i,
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
