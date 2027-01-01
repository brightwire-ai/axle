'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readZip } = require('../dist/zip.js');
const { pngDimensions, solidPng } = require('../dist/png.js');
const store = require('../dist/store.js');
const plugin = require('../dist/index.js');

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-artifact-'));
  const state = path.join(root, 'state');
  const main = path.join(root, 'workspace');
  const marketing = path.join(main, 'marketing');
  fs.mkdirSync(path.join(marketing, 'site-renders'), { recursive: true });
  fs.mkdirSync(path.join(main, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(state, 'media', 'browser'), { recursive: true });
  fs.mkdirSync(path.join(state, 'media', 'outbound'), { recursive: true });
  const png = solidPng(1200, 1200);
  const tile = path.join(marketing, 'site-renders', 'tile.png');
  fs.writeFileSync(tile, png);
  fs.writeFileSync(path.join(main, 'notes', 'own.png'), png);
  const shot = path.join(state, 'media', 'browser', 'shot.png');
  fs.writeFileSync(shot, png);
  const outside = path.join(root, 'outside.png');
  fs.writeFileSync(outside, png);
  return {
    root,
    state,
    main,
    marketing,
    tile,
    shot,
    outside,
    png,
    workspaces: { main, marketing },
  };
}

function publish(env, agentId, sourcePath) {
  return store.publishFile({
    sourcePath,
    agentId,
    workspaceDir: env.workspaces[agentId],
    workspaces: env.workspaces,
    stateDir: env.state,
    now: 1_700_000_000_000,
  });
}

test('a specialist publishes its own render and the handle hides the work area', async () => {
  const env = tree();
  const published = await publish(env, 'marketing', env.tile);
  const body = JSON.stringify(published);
  assert.equal(published.width, 1200);
  assert.equal(published.height, 1200);
  assert.equal(published.mime, 'image/png');
  assert.match(published.handle, /^axle-artifact:[0-9a-f]{32}$/);
  assert.equal(body.includes(env.marketing), false);
  assert.equal(body.includes('site-renders'), false);
  assert.equal(body.includes(env.state), false);
  const resolved = await store.resolveHandle(
    env.state,
    published.handle,
    1_700_000_000_000,
    'marketing',
  );
  assert.ok(resolved.bytes.equals(env.png));
  assert.equal(store.isInside(path.join(env.state, 'media', 'outbound'), resolved.filePath), true);
});

test('main cannot publish a file in the marketing work area, and arbitrary paths stay blocked', async () => {
  const env = tree();
  await assert.rejects(() => publish(env, 'main', env.tile), /another persona/);
  await assert.rejects(
    () => publish(env, 'marketing', path.join(env.main, 'notes', 'own.png')),
    /outside this persona/,
  );
  await assert.rejects(() => publish(env, 'marketing', env.outside), /outside this persona/);
  await assert.rejects(
    () => publish(env, 'main', '/etc/passwd'),
    /not available|outside this persona/,
  );
  const own = await publish(env, 'main', path.join(env.main, 'notes', 'own.png'));
  assert.match(own.handle, /^axle-artifact:/);
});

test('a symlink that leaves the work area is refused', async () => {
  const env = tree();
  const link = path.join(env.marketing, 'escape.png');
  fs.symlinkSync(env.outside, link);
  await assert.rejects(() => publish(env, 'marketing', link), /outside this persona|not available/);
});

test('a browser screenshot in the media store can be published, an artifact path cannot', async () => {
  const env = tree();
  await store.recordMediaWriter({ stateDir: env.state, sourcePath: env.shot, agentId: 'main' });
  const shot = await publish(env, 'main', env.shot);
  assert.equal(shot.width, 1200);
  const resolved = await store.resolveHandle(env.state, shot.handle, 1_700_000_000_000, 'main');
  await assert.rejects(() => publish(env, 'marketing', resolved.filePath), /opened by handle/);
});

test('Teams and SharePoint resolve the handle and do not read a raw path', async () => {
  const env = tree();
  const published = await publish(env, 'marketing', env.tile);
  const message = await store.rewriteToolParams(
    'message',
    {
      action: 'send',
      mediaUrl: published.handle,
      filePath: env.tile,
    },
    { stateDir: env.state, now: 1_700_000_000_000, agentId: 'marketing' },
  );
  assert.match(message.mediaUrl, /media\/outbound\/axle-artifacts\/[0-9a-f]{32}\.png$/);
  assert.equal(message.filePath, env.tile);
  assert.equal(store.isInside(path.join(env.state, 'media', 'outbound'), message.mediaUrl), true);

  const upload = await store.rewriteToolParams(
    'sharepoint_upload_file',
    {
      name: 'tile.png',
      content_base64: published.handle,
    },
    { stateDir: env.state, now: 1_700_000_000_000, agentId: 'marketing' },
  );
  assert.equal(Buffer.from(upload.content_base64, 'base64').equals(env.png), true);
  assert.equal(upload.content_base64.includes(env.tile), false);
  assert.equal(upload.content_base64.startsWith('/'), false);

  const untouched = await store.rewriteToolParams(
    'sharepoint_upload_file',
    {
      content_base64: env.tile,
    },
    { stateDir: env.state, now: 1_700_000_000_000, agentId: 'marketing' },
  );
  assert.equal(untouched, null);

  await assert.rejects(
    () =>
      store.rewriteToolParams(
        'message',
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        { mediaUrl: 'axle-artifact:' + 'ab'.repeat(16) },
        { stateDir: env.state, now: 1_700_000_000_000, agentId: 'marketing' },
      ),
    /unknown or expired/,
  );
});

test("Word stages the PNG into the caller's diagrams directory and PowerPoint uses a package", async () => {
  const env = tree();
  const published = await publish(env, 'marketing', env.tile);
  const id = published.handle.slice('axle-artifact:'.length);
  const word = await store.rewriteToolParams(
    'office_document_save',
    {
      format: 'docx',
      name: 'Tile.docx',
      content: `# Tile\n\n!image ${published.handle}\n`,
    },
    {
      stateDir: env.state,
      now: 1_700_000_000_000,
      agentId: 'marketing',
      workspaceDir: env.marketing,
      workspaces: env.workspaces,
    },
  );
  assert.equal(word.content.includes(published.handle), false);
  assert.equal(word.content.includes(env.marketing), false);
  assert.match(word.content, new RegExp(`!image diagrams/art-${id}\\.png`));
  const staged = fs.readFileSync(path.join(env.marketing, 'diagrams', `art-${id}.png`));
  assert.ok(staged.equals(env.png));
  assert.equal(fs.existsSync(path.join(env.main, 'diagrams', `art-${id}.png`)), false);

  await assert.rejects(
    () =>
      store.rewriteToolParams(
        'office_document_save',
        {
          format: 'pptx',
          content: `!image ${published.handle}`,
        },
        {
          stateDir: env.state,
          now: 1_700_000_000_000,
          agentId: 'marketing',
          workspaceDir: env.marketing,
          workspaces: env.workspaces,
        },
      ),
    /artifact_office_package/,
  );

  for (const format of ['docx', 'pptx']) {
    const packed = await store.officeFromHandle({
      format,
      handle: published.handle,
      agentId: 'main',
      stateDir: env.state,
      now: 1_700_000_000_000,
    });
    assert.equal(packed.width, 1200);
    assert.equal(packed.height, 1200);
    const file = await store.resolveHandle(env.state, packed.handle, 1_700_000_000_000, 'main');
    const member = format === 'docx' ? 'word/media/image1.png' : 'ppt/media/image1.png';
    const image = readZip(file.bytes, member);
    assert.ok(image.equals(env.png));
    assert.deepEqual(pngDimensions(image), { width: 1200, height: 1200 });
    assert.equal(file.bytes.subarray(0, 2).toString(), 'PK');
  }
});

test('the plugin hook publishes, then the message and upload tools see bytes', async () => {
  const env = tree();
  const overlay = path.join(env.root, 'agents.local.json5');
  fs.writeFileSync(
    overlay,
    `{ entries: { main: { workspace: ${JSON.stringify(env.main)} }, marketing: { workspace: ${JSON.stringify(env.marketing)} } } }\n`,
  );
  plugin._setOverlayForTests(overlay);
  const prev = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = env.state;
  const tools = {};
  const hooks = [];
  plugin.register({
    pluginConfig: { enabled: true },
    registerTool(tool) {
      tools[tool.name] = tool;
    },
    on(event, fn, opts) {
      hooks.push({ event, fn, opts });
    },
  });
  try {
    const hook = hooks.find((item) => item.event === 'before_tool_call');
    assert.equal(hook.opts.priority, 50);
    const ctx = { agentId: 'marketing', workspaceDir: env.marketing };
    const blocked = await hook.fn(
      { toolName: 'artifact_publish', params: { path: env.tile } },
      ctx,
    );
    assert.equal(blocked.block, true);
    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'call-1', params: { path: env.tile } },
      ctx,
    );
    const result = await tools.artifact_publish.execute('call-1', { path: env.tile });
    const published = JSON.parse(result.content[0].text);
    assert.equal(published.width, 1200);
    assert.equal(JSON.stringify(published).includes('site-renders'), false);

    const denied = await tools.artifact_publish.execute('missing', { path: env.tile });
    assert.equal(denied.isError, true);

    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'call-2', params: { path: env.tile } },
      { agentId: 'main', workspaceDir: env.main },
    );
    const cross = await tools.artifact_publish.execute('call-2', { path: env.tile });
    assert.equal(cross.isError, true);
    assert.match(cross.content[0].text, /another persona/);
    assert.equal(cross.content[0].text.includes(env.marketing), false);

    const message = await hook.fn(
      {
        toolName: 'message',
        params: { action: 'send', mediaUrl: published.handle },
      },
      { agentId: 'main', workspaceDir: env.main },
    );
    assert.match(message.params.mediaUrl, /axle-artifacts/);
    const upload = await hook.fn(
      {
        toolName: 'sharepoint_upload_file',
        params: { name: 'tile.png', content_base64: published.handle },
      },
      { agentId: 'main', workspaceDir: env.main },
    );
    assert.equal(Buffer.from(upload.params.content_base64, 'base64').equals(env.png), true);
    const rawPath = await hook.fn(
      {
        toolName: 'sharepoint_upload_file',
        params: { content_base64: env.tile },
      },
      { agentId: 'main', workspaceDir: env.main },
    );
    assert.equal(rawPath, undefined);

    await hook.fn(
      { toolName: 'artifact_office_package', toolCallId: 'call-3', params: {} },
      { agentId: 'main', workspaceDir: env.main },
    );
    const deck = await tools.artifact_office_package.execute('call-3', {
      format: 'pptx',
      artifact: published.handle,
      name: 'Tile.pptx',
    });
    const packed = JSON.parse(deck.content[0].text);
    const file = await store.resolveHandle(env.state, packed.handle, Date.now(), 'main');
    assert.deepEqual(pngDimensions(readZip(file.bytes, 'ppt/media/image1.png')), {
      width: 1200,
      height: 1200,
    });
  } finally {
    plugin._setOverlayForTests(null);
    if (prev === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prev;
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

// The site renderer (spoke control-api plugin) writes the PNG to the first writable
// candidate: the tool workspace, OPENCLAW_WORKSPACE, then <state>/workspace for main
// or <state>/workspace/personas/<id> for anyone else, then workspace/<id> relative to
// the process. On a spoke, OPENCLAW_STATE_DIR is <home>/runtime and the defaults
// workspace is <home>/workspace, so the live file is <workspace>/<id>/site-renders/<sha16>.png
// when the seat directory exists. Image generation writes site/media/generated-<uuid>.png
// in the roster seat.
function writeRenderedPng(dir, bytes) {
  fs.mkdirSync(dir, { recursive: true });
  const name = `${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.png`;
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes, { mode: 0o640 });
  return file;
}

function spokeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-spoke-'));
  const home = path.join(root, 'openclaw');
  const state = path.join(home, 'runtime');
  const workspace = path.join(home, 'workspace');
  fs.mkdirSync(path.join(state, 'media', 'browser'), { recursive: true });
  fs.mkdirSync(path.join(state, 'media', 'outbound'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  return { root, home, state, workspace };
}

async function handoff(env, agentId, sourcePath, extra = {}) {
  const published = await store.publishFile({
    sourcePath,
    agentId,
    workspaceDir: extra.workspaceDir,
    workspaces: extra.workspaces || {},
    rosterIds: extra.rosterIds,
    stateDir: env.state,
    now: 1_700_000_000_000,
  });
  const message = await store.rewriteToolParams(
    'message',
    {
      action: 'send',
      media: published.handle,
      filePath: published.handle,
    },
    { stateDir: env.state, now: 1_700_000_000_000, agentId },
  );
  const upload = await store.rewriteToolParams(
    'sharepoint_upload_file',
    {
      name: 'tile.png',
      content_base64: published.handle,
    },
    { stateDir: env.state, now: 1_700_000_000_000, agentId },
  );
  return { published, message, upload };
}

test('minimal spoke: a seat render becomes a Teams attachment and a SharePoint byte upload', async () => {
  const env = spokeHome();
  const png = solidPng(1200, 1200);
  const main = path.join(env.workspace, 'main');
  const marketing = path.join(env.workspace, 'marketing');
  fs.mkdirSync(path.join(main, 'notes'), { recursive: true });
  const tile = writeRenderedPng(path.join(marketing, 'site-renders'), png);
  const generated = path.join(
    marketing,
    'site',
    'media',
    'generated-11111111-1111-4111-8111-111111111111.png',
  );
  fs.mkdirSync(path.dirname(generated), { recursive: true });
  fs.writeFileSync(generated, png);
  fs.writeFileSync(path.join(main, 'notes', 'own.png'), png);
  const workspaces = { main, marketing };
  const rosterIds = ['main', 'marketing'];
  try {
    const out = await handoff(env, 'marketing', tile, {
      workspaceDir: marketing,
      workspaces,
      rosterIds,
    });
    assert.equal(out.published.width, 1200);
    assert.equal(out.published.height, 1200);
    assert.equal(JSON.stringify(out.published).includes('site-renders'), false);
    assert.match(out.message.media, /media\/outbound\/axle-artifacts\/[0-9a-f]{32}\.png$/);
    assert.match(out.message.filePath, /media\/outbound\/axle-artifacts\/[0-9a-f]{32}\.png$/);
    assert.equal(Buffer.from(out.upload.content_base64, 'base64').equals(png), true);
    assert.equal(out.upload.content_base64.includes(tile), false);
    const gen = await handoff(env, 'marketing', generated, {
      workspaceDir: marketing,
      workspaces,
      rosterIds,
    });
    assert.equal(Buffer.from(gen.upload.content_base64, 'base64').equals(png), true);
    await assert.rejects(
      () =>
        store.publishFile({
          sourcePath: tile,
          agentId: 'main',
          workspaceDir: main,
          workspaces,
          rosterIds,
          stateDir: env.state,
          now: 1_700_000_000_000,
        }),
      /another persona/,
    );
    await assert.rejects(
      () =>
        store.publishFile({
          sourcePath: path.join(main, 'notes', 'own.png'),
          agentId: 'marketing',
          workspaceDir: marketing,
          workspaces,
          rosterIds,
          stateDir: env.state,
          now: 1_700_000_000_000,
        }),
      /outside this persona/,
    );
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('migrated spoke: a specialist render inside the migrated main workspace still publishes', async () => {
  const env = spokeHome();
  const png = solidPng(1200, 1200);
  // Migrated main keeps the workspace root. Pack seats with a legacy directory live in
  // workspace/personas/<id>. A runtime specialist has no workspace key; OpenClaw's
  // explicit ownership uses <defaults workspace>/<id>, which is workspace/marketing.
  const main = env.workspace;
  const marketing = path.join(env.workspace, 'marketing');
  const engineering = path.join(env.workspace, 'personas', 'engineering');
  const reviewer = path.join(env.workspace, 'personas', 'reviewer');
  fs.mkdirSync(path.join(main, 'notes'), { recursive: true });
  fs.mkdirSync(engineering, { recursive: true });
  fs.mkdirSync(reviewer, { recursive: true });
  const tile = writeRenderedPng(path.join(marketing, 'site-renders'), png);
  const generated = path.join(
    marketing,
    'site',
    'media',
    'generated-22222222-2222-4222-8222-222222222222.png',
  );
  fs.mkdirSync(path.dirname(generated), { recursive: true });
  fs.writeFileSync(generated, png);
  fs.writeFileSync(path.join(main, 'notes', 'own.png'), png);
  const engTile = writeRenderedPng(path.join(engineering, 'site-renders'), png);
  const workspaces = { main, engineering, reviewer };
  const rosterIds = ['main', 'marketing', 'engineering', 'reviewer'];
  const outside = path.join(env.root, 'outside.png');
  fs.writeFileSync(outside, png);
  const link = path.join(marketing, 'escape.png');
  fs.mkdirSync(marketing, { recursive: true });
  fs.symlinkSync(outside, link);
  try {
    assert.equal(tile.startsWith(path.join(marketing, 'site-renders') + path.sep), true);
    const out = await handoff(env, 'marketing', tile, {
      workspaceDir: marketing,
      workspaces,
      rosterIds,
    });
    assert.equal(out.published.width, 1200);
    assert.equal(JSON.stringify(out.published).includes(env.workspace), false);
    assert.match(out.message.media, /axle-artifacts\/[0-9a-f]{32}\.png$/);
    assert.equal(Buffer.from(out.upload.content_base64, 'base64').equals(png), true);
    assert.equal(out.upload.content_base64.startsWith('/'), false);
    const gen = await handoff(env, 'marketing', generated, {
      workspaceDir: marketing,
      workspaces,
      rosterIds,
    });
    assert.equal(Buffer.from(gen.upload.content_base64, 'base64').equals(png), true);
    const eng = await handoff(env, 'engineering', engTile, {
      workspaceDir: engineering,
      workspaces,
      rosterIds,
    });
    assert.match(eng.message.filePath, /axle-artifacts/);
    const own = await store.publishFile({
      sourcePath: path.join(main, 'notes', 'own.png'),
      agentId: 'main',
      workspaceDir: main,
      workspaces,
      rosterIds,
      stateDir: env.state,
      now: 1_700_000_000_000,
    });
    assert.match(own.handle, /^axle-artifact:/);
    await assert.rejects(
      () =>
        store.publishFile({
          sourcePath: tile,
          agentId: 'main',
          workspaceDir: main,
          workspaces,
          rosterIds,
          stateDir: env.state,
          now: 1_700_000_000_000,
        }),
      /another persona/,
    );
    await assert.rejects(
      () =>
        store.publishFile({
          sourcePath: engTile,
          agentId: 'marketing',
          workspaceDir: marketing,
          workspaces,
          rosterIds,
          stateDir: env.state,
          now: 1_700_000_000_000,
        }),
      /outside this persona|another persona/,
    );
    await assert.rejects(
      () =>
        store.publishFile({
          sourcePath: path.join(main, 'notes', 'own.png'),
          agentId: 'marketing',
          workspaceDir: marketing,
          workspaces,
          rosterIds,
          stateDir: env.state,
          now: 1_700_000_000_000,
        }),
      /outside this persona|another persona/,
    );
    await assert.rejects(
      () =>
        store.publishFile({
          sourcePath: outside,
          agentId: 'marketing',
          workspaceDir: marketing,
          workspaces,
          rosterIds,
          stateDir: env.state,
          now: 1_700_000_000_000,
        }),
      /outside this persona/,
    );
    await assert.rejects(
      () =>
        store.publishFile({
          sourcePath: link,
          agentId: 'marketing',
          workspaceDir: marketing,
          workspaces,
          rosterIds,
          stateDir: env.state,
          now: 1_700_000_000_000,
        }),
      /outside this persona|not available/,
    );
    // The hook context omits workspaceDir. The roster still names the seat by id,
    // and the rendered path is the seat's own site-renders file.
    const bare = await store.publishFile({
      sourcePath: tile,
      agentId: 'marketing',
      workspaceDir: '',
      workspaces,
      rosterIds,
      stateDir: env.state,
      now: 1_700_000_000_000,
    });
    assert.match(bare.handle, /^axle-artifact:/);
    const leaked = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-leak-'));
    const linkDir = path.join(marketing, 'linked-renders');
    fs.symlinkSync(leaked, linkDir);
    const leakedFile = path.join(linkDir, 'x.png');
    fs.writeFileSync(leakedFile, png);
    await assert.rejects(
      () =>
        store.publishFile({
          sourcePath: leakedFile,
          agentId: 'marketing',
          workspaceDir: marketing,
          workspaces,
          rosterIds,
          stateDir: env.state,
          now: 1_700_000_000_000,
        }),
      /outside this persona|not available/,
    );
    fs.rmSync(leaked, { recursive: true, force: true });
    const word = await store.rewriteToolParams(
      'office_document_save',
      {
        format: 'docx',
        name: 'Tile.docx',
        content: `!image ${out.published.handle}\n`,
      },
      {
        stateDir: env.state,
        now: 1_700_000_000_000,
        agentId: 'marketing',
        workspaceDir: marketing,
        workspaces,
        rosterIds,
      },
    );
    assert.match(word.content, /!image diagrams\/art-[0-9a-f]{32}\.png/);
    assert.equal(fs.existsSync(path.join(main, 'diagrams')), false);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('the plugin reads a roster where the specialist has no workspace key', async () => {
  const env = spokeHome();
  const png = solidPng(64, 64);
  const marketing = path.join(env.workspace, 'marketing');
  const tile = writeRenderedPng(path.join(marketing, 'site-renders'), png);
  const overlay = path.join(env.root, 'agents.local.json5');
  fs.writeFileSync(
    overlay,
    `{ entries: {
    main: { workspace: ${JSON.stringify(env.workspace)} },
    marketing: { name: "Marketing" },
    engineering: { workspace: ${JSON.stringify(path.join(env.workspace, 'personas', 'engineering'))} },
    reviewer: { workspace: ${JSON.stringify(path.join(env.workspace, 'personas', 'reviewer'))} }
  } }\n`,
  );
  fs.mkdirSync(path.join(env.workspace, 'personas', 'engineering'), { recursive: true });
  fs.mkdirSync(path.join(env.workspace, 'personas', 'reviewer'), { recursive: true });
  plugin._setOverlayForTests(overlay);
  const prev = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = env.state;
  const tools = {};
  const hooks = [];
  plugin.register({
    pluginConfig: { enabled: true },
    registerTool(tool) {
      tools[tool.name] = tool;
    },
    on(event, fn) {
      hooks.push({ event, fn });
    },
  });
  try {
    const hook = hooks.find((item) => item.event === 'before_tool_call');
    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'roster-1', params: { path: tile } },
      { agentId: 'marketing', workspaceDir: marketing },
    );
    const result = await tools.artifact_publish.execute('roster-1', {
      path: tile,
      name: 'tile.png',
    });
    assert.equal(result.isError, undefined);
    const published = JSON.parse(result.content[0].text);
    assert.equal(published.width, 64);
    assert.equal(JSON.stringify(published).includes('site-renders'), false);
    const message = await hook.fn(
      {
        toolName: 'message',
        params: { action: 'send', media: published.handle, filePath: published.handle },
      },
      { agentId: 'main', workspaceDir: env.workspace },
    );
    assert.match(message.params.media, /axle-artifacts\/[0-9a-f]{32}\.png$/);
    assert.match(message.params.filePath, /axle-artifacts\/[0-9a-f]{32}\.png$/);
    const upload = await hook.fn(
      {
        toolName: 'sharepoint_upload_file',
        params: { name: 'tile.png', content_base64: published.handle },
      },
      { agentId: 'main', workspaceDir: env.workspace },
    );
    assert.equal(Buffer.from(upload.params.content_base64, 'base64').equals(png), true);
    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'roster-2', params: { path: tile } },
      { agentId: 'main', workspaceDir: env.workspace },
    );
    const cross = await tools.artifact_publish.execute('roster-2', { path: tile });
    assert.equal(cross.isError, true);
    assert.match(cross.content[0].text, /another persona/);
    assert.equal(cross.content[0].text.includes(marketing), false);
  } finally {
    plugin._setOverlayForTests(null);
    if (prev === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prev;
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("a gateway tool context without workspaceDir still publishes from the caller's own area", async () => {
  // OpenClaw 2026.9.5 gateway (server) tool contexts carry agentId but no
  // workspaceDir (rollout finding, 2026-11-10): the plugin must
  // derive the work area itself: overlay-declared workspace first, else
  // agents.defaults.workspace + "/" + agentId from the baked config.
  const env = tree();
  const config = path.join(env.root, 'openclaw.json');
  fs.writeFileSync(config, JSON.stringify({ agents: { defaults: { workspace: env.main } } }));
  const prevState = process.env.OPENCLAW_STATE_DIR;
  const prevConfig = process.env.OPENCLAW_CONFIG_PATH;
  process.env.OPENCLAW_STATE_DIR = env.state;
  process.env.OPENCLAW_CONFIG_PATH = config;
  plugin._setOverlayForTests(path.join(env.root, 'missing-overlay.json5'));
  const tools = {};
  const hooks = [];
  plugin.register({
    pluginConfig: { enabled: true },
    registerTool(tool) {
      tools[tool.name] = tool;
    },
    on(event, fn, opts) {
      hooks.push({ event, fn, opts });
    },
  });
  try {
    const hook = hooks.find((item) => item.event === 'before_tool_call');
    const bare = { agentId: 'marketing' };

    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'bare-1', params: { path: env.tile } },
      bare,
    );
    const result = await tools.artifact_publish.execute('bare-1', { path: env.tile });
    assert.equal(result.isError, undefined);
    const published = JSON.parse(result.content[0].text);
    assert.equal(published.width, 1200);
    assert.match(published.handle, /^axle-artifact:[0-9a-f]{32}$/);

    // isolation still holds without a host-provided workspaceDir
    await hook.fn(
      {
        toolName: 'artifact_publish',
        toolCallId: 'bare-2',
        params: { path: path.join(env.main, 'notes', 'own.png') },
      },
      bare,
    );
    const cross = await tools.artifact_publish.execute('bare-2', {
      path: path.join(env.main, 'notes', 'own.png'),
    });
    assert.equal(cross.isError, true);
    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'bare-3', params: { path: '/etc/passwd' } },
      bare,
    );
    const passwd = await tools.artifact_publish.execute('bare-3', { path: '/etc/passwd' });
    assert.equal(passwd.isError, true);

    // an agent id that is not a plain directory name resolves no work area
    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'bare-4', params: { path: env.tile } },
      { agentId: '../marketing' },
    );
    const traversal = await tools.artifact_publish.execute('bare-4', { path: env.tile });
    assert.equal(traversal.isError, true);

    // the overlay-declared workspace wins over the config-derived path
    const overlay = path.join(env.root, 'agents.local.json5');
    fs.writeFileSync(
      overlay,
      `{ entries: { marketing: { workspace: ${JSON.stringify(env.marketing)} } } }\n`,
    );
    plugin._setOverlayForTests(overlay);
    await hook.fn(
      { toolName: 'artifact_publish', toolCallId: 'bare-5', params: { path: env.tile } },
      bare,
    );
    const declared = await tools.artifact_publish.execute('bare-5', { path: env.tile });
    assert.equal(declared.isError, undefined);
  } finally {
    plugin._setOverlayForTests(null);
    if (prevState === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prevState;
    if (prevConfig === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
    else process.env.OPENCLAW_CONFIG_PATH = prevConfig;
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('an MCP-prefixed SharePoint tool name still gets the handle resolved', async () => {
  // OpenClaw exposes an MCP server's tools to the model as
  // <safe server name>__<tool> (agent-bundle-mcp-names buildSafeToolName), so
  // the hub's sharepoint_upload_file arrives at before_tool_call as
  // sharepoint__sharepoint_upload_file. Found live on tenant-c
  // (2026-11-10): the raw handle reached the hub and failed base64 validation.
  const env = tree();
  const prev = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = env.state;
  const hooks = [];
  plugin.register({
    pluginConfig: { enabled: true },
    registerTool() {},
    on(event, fn, opts) {
      hooks.push({ event, fn, opts });
    },
  });
  try {
    const hook = hooks.find((item) => item.event === 'before_tool_call');
    const published = await store.publishFile({
      sourcePath: env.tile,
      agentId: 'marketing',
      workspaceDir: env.marketing,
      workspaces: env.workspaces,
      stateDir: env.state,
      now: Date.now(),
    });
    const ctx = { agentId: 'main', workspaceDir: env.main };

    const upload = await hook.fn(
      {
        toolName: 'sharepoint__sharepoint_upload_file',
        params: { name: 'tile.png', content_base64: published.handle },
      },
      ctx,
    );
    assert.equal(Buffer.from(upload.params.content_base64, 'base64').equals(env.png), true);

    const replace = await hook.fn(
      {
        toolName: 'sharepoint__sharepoint_replace_file',
        params: { content_base64: published.handle },
      },
      ctx,
    );
    assert.equal(Buffer.from(replace.params.content_base64, 'base64').equals(env.png), true);

    // a raw path is still left for the hub to reject, prefixed or not
    const rawPath = await hook.fn(
      {
        toolName: 'sharepoint__sharepoint_upload_file',
        params: { content_base64: env.tile },
      },
      ctx,
    );
    assert.equal(rawPath, undefined);

    // an unrelated tool that merely ends in a known name is not rewritten
    const unrelated = await hook.fn(
      {
        toolName: 'notsharepoint_upload_file',
        params: { content_base64: published.handle },
      },
      ctx,
    );
    assert.equal(unrelated, undefined);
  } finally {
    if (prev === undefined) delete process.env.OPENCLAW_STATE_DIR;
    else process.env.OPENCLAW_STATE_DIR = prev;
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('a directory replaced during a publish is refused', async () => {
  const env = tree();
  const fsp = fs.promises;
  const originalOpen = fsp.open.bind(fsp);
  const renders = path.join(env.marketing, 'site-renders');
  const swapped = path.join(env.main, 'notes');
  let replaced = false;
  fsp.open = async (target, flags, mode) => {
    const handle = await originalOpen(target, flags, mode);
    if (!replaced && path.resolve(String(target)) === env.tile) {
      replaced = true;
      // Keep the opened inode linked, move that directory out of the work area,
      // and point the original name at another seat.
      fs.renameSync(renders, path.join(env.root, 'replaced-renders'));
      fs.writeFileSync(path.join(swapped, 'tile.png'), env.png);
      fs.symlinkSync(swapped, renders);
    }
    return handle;
  };
  try {
    await assert.rejects(
      () => publish(env, 'marketing', env.tile),
      /not available|outside this persona|another persona/,
    );
  } finally {
    fsp.open = originalOpen;
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("another seat's media file is refused, and the caller can still publish its own", async () => {
  const env = tree();
  const marketingShot = path.join(env.state, 'media', 'browser', 'marketing', 'shot.png');
  fs.mkdirSync(path.dirname(marketingShot), { recursive: true });
  fs.writeFileSync(marketingShot, env.png);
  const outboundCopy = path.join(env.state, 'media', 'outbound', 'marketing-shot.png');
  fs.writeFileSync(outboundCopy, env.png);
  fs.writeFileSync(`${outboundCopy}.seat`, 'marketing\n');
  try {
    await assert.rejects(
      () => publish(env, 'engineering', marketingShot),
      /not available|another persona|media/,
    );
    await assert.rejects(
      () => publish(env, 'engineering', outboundCopy),
      /not available|another persona|media/,
    );
    const ownMedia = await publish(env, 'marketing', marketingShot);
    assert.match(ownMedia.handle, /^axle-artifact:/);
    const ownOutbound = await publish(env, 'marketing', outboundCopy);
    assert.match(ownOutbound.handle, /^axle-artifact:/);
    const parentMedia = await publish(env, 'main', marketingShot);
    assert.match(parentMedia.handle, /^axle-artifact:/);
    await store.recordMediaWriter({ stateDir: env.state, sourcePath: env.shot, agentId: 'main' });
    const recorded = await publish(env, 'main', env.shot);
    assert.match(recorded.handle, /^axle-artifact:/);
    await assert.rejects(
      () => publish(env, 'marketing', env.shot),
      /not available|another persona|media/,
    );
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('a handle from another seat is refused, and the parent conversation can still use it', async () => {
  const env = tree();
  try {
    const published = await publish(env, 'marketing', env.tile);
    const own = await store.resolveHandle(
      env.state,
      published.handle,
      1_700_000_000_000,
      'marketing',
    );
    assert.ok(own.bytes.equals(env.png));
    const parent = await store.resolveHandle(
      env.state,
      published.handle,
      1_700_000_000_000,
      'main',
    );
    assert.ok(parent.bytes.equals(env.png));
    assert.equal(
      await store.resolveHandle(env.state, published.handle, 1_700_000_000_000, 'engineering'),
      null,
    );

    const parentMessage = await store.rewriteToolParams(
      'message',
      { action: 'send', mediaUrl: published.handle },
      { stateDir: env.state, now: 1_700_000_000_000, agentId: 'main' },
    );
    assert.match(parentMessage.mediaUrl, /axle-artifacts\/[0-9a-f]{32}\.png$/);

    await assert.rejects(
      () =>
        store.rewriteToolParams(
          'message',
          { action: 'send', mediaUrl: published.handle },
          { stateDir: env.state, now: 1_700_000_000_000, agentId: 'engineering' },
        ),
      /unknown or expired/,
    );

    const mainOwn = await publish(env, 'main', path.join(env.main, 'notes', 'own.png'));
    await assert.rejects(
      () =>
        store.rewriteToolParams(
          'sharepoint_upload_file',
          { name: 'own.png', content_base64: mainOwn.handle },
          { stateDir: env.state, now: 1_700_000_000_000, agentId: 'marketing' },
        ),
      /unknown or expired/,
    );
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test("seat A cannot publish seat B's unowned media-store file", async () => {
  const env = tree();
  const bShot = path.join(env.state, 'media', 'browser', 'from-b.png');
  fs.writeFileSync(bShot, env.png);
  try {
    await assert.rejects(
      () => publish(env, 'engineering', bShot),
      /not available|another persona|media/,
    );
    await store.recordMediaWriter({
      stateDir: env.state,
      sourcePath: bShot,
      agentId: 'marketing',
    });
    await assert.rejects(
      () => publish(env, 'engineering', bShot),
      /not available|another persona|media/,
    );
    const own = await publish(env, 'marketing', bShot);
    assert.match(own.handle, /^axle-artifact:/);
    const parent = await publish(env, 'main', bShot);
    assert.match(parent.handle, /^axle-artifact:/);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
