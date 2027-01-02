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
    () => plugin.validateArgs({ inbound_name: 'deck.pptx', slide: 2 }),
    /argument|artifact|inbound/i,
  );
  assert.equal(tool.parameters.properties.inbound_name, undefined);
  assert.ok(tool.parameters.properties.artifact);
});

async function writeArtifact(outDir, id, record, bytes) {
  await fsp.writeFile(path.join(outDir, `${id}.pptx`), bytes);
  await fsp.writeFile(path.join(outDir, `${id}.json`), JSON.stringify(record));
}

test('stages an artifact handle for this conversation and returns a new artifact handle', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-'));
  const inboundName = 'deck.pptx---aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pptx';
  await fsp.mkdir(path.join(root, 'media', 'inbound'), { recursive: true });
  await fsp.writeFile(path.join(root, 'media', 'inbound', inboundName), syntheticDeck());
  const outDir = path.join(root, 'media', 'outbound', 'axle-artifacts');
  await fsp.mkdir(outDir, { recursive: true });
  const sourceId = '11111111111111111111111111111111';
  const deck = syntheticDeck();
  await writeArtifact(
    outDir,
    sourceId,
    {
      id: sourceId,
      ext: '.pptx',
      name: 'deck.pptx',
      sha256: crypto.createHash('sha256').update(deck).digest('hex'),
      agentId: 'main',
      conversationId: 'conv-a',
      createdAt: Date.now(),
    },
    deck,
  );
  try {
    const staged = await plugin.stageSource(
      { artifact: `axle-artifact:${sourceId}` },
      { stateDir: root, agentId: 'main', conversationId: 'conv-a' },
    );
    assert.equal(staged.kind, 'artifact');
    const tool = plugin.createTool({ agentId: 'main', conversationId: 'conv-a' }, ['main'], {
      stateDir: root,
    });
    const result = await tool.execute('call-1', {
      artifact: `axle-artifact:${sourceId}`,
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

test('runtime inbound layout is a flat media store and inbound_name is refused', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-flat-'));
  const stored = 'deck.pptx---aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pptx';
  await fsp.mkdir(path.join(root, 'media', 'inbound'), { recursive: true });
  await fsp.writeFile(path.join(root, 'media', 'inbound', stored), syntheticDeck());
  try {
    await assert.rejects(
      () =>
        plugin.stageSource(
          { inbound_name: stored },
          { stateDir: root, conversationId: 'agent:main:mattermost:channel:town-square' },
        ),
      /argument|artifact|inbound/i,
    );
    await assert.rejects(
      () =>
        plugin.stageSource(
          { inbound_name: 'deck.pptx' },
          { stateDir: root, conversationId: 'agent:main:msteams:19:meeting_synth@thread.v2' },
        ),
      /argument|artifact|inbound/i,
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
  const ownId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const otherId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const expiredId = 'cccccccccccccccccccccccccccccccc';
  const sha = crypto.createHash('sha256').update(deck).digest('hex');
  await writeArtifact(
    outDir,
    ownId,
    {
      id: ownId,
      ext: '.pptx',
      name: 'own.pptx',
      sha256: sha,
      agentId: 'main',
      conversationId: 'agent:main:mattermost:channel:town-square',
      createdAt: Date.now(),
    },
    deck,
  );
  await writeArtifact(
    outDir,
    otherId,
    {
      id: otherId,
      ext: '.pptx',
      name: 'other.pptx',
      sha256: sha,
      agentId: 'reviewer',
      conversationId: 'agent:reviewer:mattermost:channel:other',
      createdAt: Date.now(),
    },
    deck,
  );
  await writeArtifact(
    outDir,
    expiredId,
    {
      id: expiredId,
      ext: '.pptx',
      name: 'expired.pptx',
      sha256: sha,
      agentId: 'main',
      conversationId: 'agent:main:mattermost:channel:town-square',
      createdAt: Date.now() - 25 * 60 * 60 * 1000,
    },
    deck,
  );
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

test('same persona cannot reuse an artifact handle from another conversation', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-xconv-'));
  const outDir = path.join(root, 'media', 'outbound', 'axle-artifacts');
  await fsp.mkdir(outDir, { recursive: true });
  const deck = syntheticDeck();
  const id = 'dddddddddddddddddddddddddddddddd';
  await writeArtifact(
    outDir,
    id,
    {
      id,
      ext: '.pptx',
      name: 'cross.pptx',
      sha256: crypto.createHash('sha256').update(deck).digest('hex'),
      agentId: 'main',
      conversationId: 'agent:main:mattermost:channel:other-room',
      createdAt: Date.now(),
    },
    deck,
  );
  try {
    await assert.rejects(
      () =>
        plugin.stageSource(
          { artifact: `axle-artifact:${id}` },
          {
            stateDir: root,
            agentId: 'main',
            conversationId: 'agent:main:mattermost:channel:town-square',
          },
        ),
      /persona|conversation|belong/i,
    );
    const same = await plugin.stageSource(
      { artifact: `axle-artifact:${id}` },
      {
        stateDir: root,
        agentId: 'main',
        conversationId: 'agent:main:mattermost:channel:other-room',
      },
    );
    assert.equal(same.kind, 'artifact');
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('artifact without a conversation id is refused', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-legacy-'));
  const outDir = path.join(root, 'media', 'outbound', 'axle-artifacts');
  await fsp.mkdir(outDir, { recursive: true });
  const deck = syntheticDeck();
  const id = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  await writeArtifact(
    outDir,
    id,
    {
      id,
      ext: '.pptx',
      name: 'legacy.pptx',
      sha256: crypto.createHash('sha256').update(deck).digest('hex'),
      agentId: 'main',
      createdAt: Date.now(),
    },
    deck,
  );
  try {
    await assert.rejects(
      () =>
        plugin.stageSource(
          { artifact: `axle-artifact:${id}` },
          {
            stateDir: root,
            agentId: 'main',
            conversationId: 'agent:main:mattermost:channel:town-square',
          },
        ),
      /conversation|belong|available/i,
    );
    const tool = plugin.createTool(
      { agentId: 'main', sessionKey: 'agent:main:mattermost:channel:town-square' },
      ['main'],
      { stateDir: root },
    );
    const result = await tool.execute('call-legacy', {
      artifact: `axle-artifact:${id}`,
      slide: 2,
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /conversation|available/i);
    assert.equal(result.content[0].text.includes(root), false);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('arbitrary filesystem path is refused', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-deny-'));
  const stored = 'other.pptx---aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.pptx';
  await fsp.mkdir(path.join(root, 'media', 'inbound'), { recursive: true });
  await fsp.writeFile(path.join(root, 'media', 'inbound', stored), syntheticDeck());
  const outside = path.join(root, 'outside.pptx');
  await fsp.writeFile(outside, syntheticDeck());
  try {
    await assert.rejects(
      () => plugin.stageSource({ path: outside }, { stateDir: root, conversationId: 'conv-a' }),
      /path|argument|inbound|artifact/i,
    );
    await assert.rejects(
      () =>
        plugin.stageSource({ inbound_name: stored }, { stateDir: root, conversationId: 'conv-a' }),
      /argument|artifact|inbound/i,
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('unknown filesystem errors return a generic message without a local path', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-err-'));
  const outDir = path.join(root, 'media', 'outbound', 'axle-artifacts');
  await fsp.mkdir(outDir, { recursive: true });
  const deck = syntheticDeck();
  const id = 'ffffffffffffffffffffffffffffffff';
  await fsp.writeFile(
    path.join(outDir, `${id}.json`),
    JSON.stringify({
      id,
      ext: '.pptx',
      name: 'missing.pptx',
      sha256: crypto.createHash('sha256').update(deck).digest('hex'),
      agentId: 'main',
      conversationId: 'conv-a',
      createdAt: Date.now(),
    }),
  );
  try {
    const tool = plugin.createTool({ agentId: 'main', conversationId: 'conv-a' }, ['main'], {
      stateDir: root,
    });
    const result = await tool.execute('call-err', {
      artifact: `axle-artifact:${id}`,
      slide: 2,
    });
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.equal(text.includes(root), false);
    assert.equal(text.includes(id), false);
    assert.doesNotMatch(text, /ENOENT|realpath|no such file/i);
    assert.match(text, /could not be completed|not available|unknown/i);
    const known = await tool.execute('call-known', {
      artifact: 'not-a-handle',
      slide: 2,
    });
    assert.equal(known.isError, true);
    assert.match(known.content[0].text, /artifact must be an axle-artifact handle/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('artifact-outbox handle is scoped to the publishing conversation', async () => {
  const outbox = require('../../artifact-outbox/dist/index.js');
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pptx-dup-e2e-'));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'workspace', 'main');
  await fsp.mkdir(path.join(state, 'media', 'outbound'), { recursive: true });
  await fsp.mkdir(workspace, { recursive: true });
  const deckPath = path.join(workspace, 'deck.pptx');
  await fsp.writeFile(deckPath, syntheticDeck());
  const overlay = path.join(root, 'agents.local.json5');
  await fsp.writeFile(
    overlay,
    `{ entries: { main: { workspace: ${JSON.stringify(workspace)} } } }\n`,
  );
  outbox._setOverlayForTests(overlay);
  const prev = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = state;
  const tools = {};
  const hooks = [];
  outbox.register({
    pluginConfig: { enabled: true },
    registerTool(tool) {
      tools[tool.name] = tool;
    },
    on(event, fn) {
      hooks.push({ event, fn });
    },
  });
  const convA = 'agent:main:mattermost:channel:town-square';
  const convB = 'agent:main:mattermost:channel:other-room';
  try {
    const hook = hooks.find((item) => item.event === 'before_tool_call');
    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'pub-a', params: { path: deckPath } },
      { agentId: 'main', workspaceDir: workspace, sessionKey: convA },
    );
    const published = JSON.parse(
      (await tools.artifact_publish.execute('pub-a', { path: deckPath, name: 'deck.pptx' }))
        .content[0].text,
    );
    const id = published.handle.slice('axle-artifact:'.length);
    const record = JSON.parse(
      await fsp.readFile(
        path.join(state, 'media', 'outbound', 'axle-artifacts', `${id}.json`),
        'utf8',
      ),
    );
    assert.equal(record.conversationId, convA);

    const same = plugin.createTool({ agentId: 'main', sessionKey: convA }, ['main'], {
      stateDir: state,
    });
    const accepted = await same.execute('dup-a', {
      artifact: published.handle,
      slide: 2,
      copies: 1,
    });
    assert.equal(accepted.isError, undefined);

    const other = plugin.createTool({ agentId: 'main', sessionKey: convB }, ['main'], {
      stateDir: state,
    });
    const refused = await other.execute('dup-b', {
      artifact: published.handle,
      slide: 2,
      copies: 1,
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /conversation|available/i);
    assert.equal(refused.content[0].text.includes(state), false);
  } finally {
    outbox._setOverlayForTests(null);
    if (prev === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prev;
    await fsp.rm(root, { recursive: true, force: true });
  }
});
