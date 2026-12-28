/**
 * Memory-only manager proof for AXLE_MEMORY_SESSION_INDEX_ONLY.
 *
 * Configured sources stay memory, rememberAcrossConversations stays false,
 * and experimental.sessionMemory stays false. FTS only: provider is none
 * and vector search is disabled. This does not prove semantic embeddings.
 *
 * Run:
 *   node --test --test-concurrency=1 services/gateway-image/patches/session-stream-index/native-index-only.test.mjs
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { Module, register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  ensureOpenClawDeps,
  importDistExport,
  insertRetainedSession,
  insertRetainedSibling,
  insertSession,
  isEmptyEmbedding,
  memoryOnlySearchConfig,
  message,
  openClawDepsDir,
  preparePrivateDist,
  recordSessionTombstones,
  SESSION_UPDATED_AT,
} from './native-publication-fixture.mjs';

const ENV_KEYS = [
  'AXLE_MEMORY_SESSION_STREAM_INDEX',
  'AXLE_MEMORY_SESSION_INDEX_ONLY',
  'AXLE_MEMORY_SESSION_STREAM_DIR',
  'OPENCLAW_STATE_DIR',
  'OPENCLAW_HOME',
  'OPENCLAW_CONFIG_PATH',
  'NODE_PATH',
  'AXLE_OPENCLAW_DEPS',
  'NODE_OPTIONS',
];
const MEMORY_SENTINEL = 'zxqmemorypositive';
const RETAINED_ALPHA = 'zxqretainedalpha';
const RETAINED_BETA = 'zxqretainedbeta';
const HEARTBEAT_SKIP = 'zxqheartbeatskip';
const DREAMING_SKIP = 'zxqdreamingskip';
const RETAINED_LATER = 'zxqretainedlater';

function snapshotEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function setFlag(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function sessionRows(db, sourcePath) {
  const source =
    db
      .prepare(
        "SELECT path, source, hash FROM memory_index_sources WHERE path = ? AND source = 'sessions'",
      )
      .get(sourcePath) ?? null;
  const chunks = db
    .prepare(
      "SELECT start_line, end_line, hash, model, text, embedding, source FROM memory_index_chunks WHERE path = ? AND source = 'sessions' ORDER BY start_line, end_line, hash",
    )
    .all(sourcePath);
  return { source, chunks };
}

function joinedChunkText(chunks) {
  return chunks.map((chunk) => chunk.text).join('\n');
}

test('memory-only index-only session sync', { timeout: 180000 }, async () => {
  const saved = snapshotEnv();
  const deps = openClawDepsDir();
  fs.mkdirSync(deps, { recursive: true });
  if (!fs.existsSync(path.join(deps, 'package.json')))
    fs.writeFileSync(
      path.join(deps, 'package.json'),
      '{"name":"axle-openclaw-deps","private":true}\n',
    );
  process.env.AXLE_OPENCLAW_DEPS = deps;
  ensureOpenClawDeps();
  process.env.NODE_PATH = [path.join(deps, 'node_modules'), saved.NODE_PATH]
    .filter(Boolean)
    .join(path.delimiter);
  const hookImport = `--import ${pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname), 'register-openclaw-hook.mjs')).href}`;
  process.env.NODE_OPTIONS = [hookImport, saved.NODE_OPTIONS].filter(Boolean).join(' ');
  Module._initPaths();
  register(
    pathToFileURL(
      path.join(path.dirname(new URL(import.meta.url).pathname), 'resolve-openclaw.mjs'),
    ).href,
    import.meta.url,
  );
  const dist = preparePrivateDist();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-index-only-state-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-index-only-home-'));
  const workspaceDir = path.join(stateDir, 'workspace-index-only');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, 'MEMORY.md'),
    `# Notes\n\n${MEMORY_SENTINEL} stays in the memory file.\n`,
  );
  const configPath = path.join(stateDir, 'openclaw.json');
  fs.writeFileSync(configPath, '{}\n');
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_HOME = homeDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.AXLE_MEMORY_SESSION_STREAM_DIR = path.join(stateDir, 'spool');
  setFlag('AXLE_MEMORY_SESSION_STREAM_INDEX', undefined);
  setFlag('AXLE_MEMORY_SESSION_INDEX_ONLY', undefined);
  let manager;
  try {
    const patched = fs.readFileSync(
      path.join(dist, 'extensions/memory-core/manager-runtime.js'),
      'utf8',
    );
    assert.match(
      patched,
      /axleSessionIndexOnlySync\(this, params\?\.reason\) && !hasTargetSessionRequest/,
    );
    assert.match(
      patched,
      /!this\.sources\.has\("sessions"\) && !axleSessionIndexOnlySync\(this, "cli"\)/,
    );
    const sessionPathForSessionIdentity = await importDistExport(
      dist,
      'session-entry-render-',
      'sessionPathForSessionIdentity',
    );
    const runtime = await import(
      pathToFileURL(path.join(dist, 'extensions/memory-core/manager-runtime.js')).href
    );
    const configureMemoryCoreDreamingState = await importDistExport(
      dist,
      'dreaming-state-',
      'configureMemoryCoreDreamingState',
    );
    const createPluginStateKeyedStore = await importDistExport(
      dist,
      'plugin-state-store-',
      'createPluginStateKeyedStore',
    );
    configureMemoryCoreDreamingState((options) =>
      createPluginStateKeyedStore('memory-core', options),
    );
    const recordMemorySessionTombstones = (params) => recordSessionTombstones(dist, params);
    const { MemoryIndexManager, closeAllMemoryIndexManagers } = runtime;
    const cfg = memoryOnlySearchConfig(workspaceDir);
    manager = await MemoryIndexManager.get({ cfg, agentId: 'pub', purpose: 'maintenance' });
    assert.ok(manager);
    assert.equal(manager.settings.provider, 'none');
    assert.equal(manager.settings.rememberAcrossConversations, false);
    assert.equal(manager.settings.experimental.sessionMemory, false);
    assert.deepEqual(manager.settings.sources, ['memory']);
    assert.deepEqual(manager.settings.searchSources, ['memory']);
    assert.equal(manager.sources.has('memory'), true);
    assert.equal(manager.sources.has('sessions'), false);
    assert.equal(manager.sessionUnsubscribe, null);
    const retainedId = randomUUID();
    const dreamingId = randomUUID();
    const retainedKey = 'agent:pub:index-only-retained';
    const dreamingKey = 'agent:pub:dreaming-narrative-kept';
    insertRetainedSession(manager.settings.store.databasePath, retainedId, retainedKey, [
      message('retained-alpha', 'user', `${RETAINED_ALPHA} the earlier window still counts`, {
        message: { __openclaw: { senderIsOwner: true } },
      }),
      message('retained-beta', 'assistant', `${RETAINED_BETA} the later line is kept too`, {
        timestamp: SESSION_UPDATED_AT + 1000,
      }),
      message('retained-heart', 'user', HEARTBEAT_SKIP, {
        timestamp: SESSION_UPDATED_AT + 2000,
        message: { provenance: { kind: 'internal_system', sourceTool: 'heartbeat' } },
      }),
      message('retained-heart-reply', 'assistant', 'zxqheartbeatreply', {
        timestamp: SESSION_UPDATED_AT + 3000,
      }),
    ]);
    insertRetainedSession(manager.settings.store.databasePath, dreamingId, dreamingKey, [
      message('dream-fact', 'user', DREAMING_SKIP, {
        message: { __openclaw: { senderIsOwner: true } },
      }),
    ]);
    const retainedPath = sessionPathForSessionIdentity('pub', retainedId);
    const dreamingPath = sessionPathForSessionIdentity('pub', dreamingId);
    const assertPolicy = () => {
      assert.equal(manager.settings.provider, 'none');
      assert.equal(manager.settings.rememberAcrossConversations, false);
      assert.equal(manager.settings.experimental.sessionMemory, false);
      assert.deepEqual(manager.settings.sources, ['memory']);
      assert.deepEqual(manager.settings.searchSources, ['memory']);
      assert.equal(manager.sources.has('sessions'), false);
      assert.equal(manager.sessionUnsubscribe, null);
    };

    await manager.sync({ reason: 'cli' });
    assert.equal(sessionRows(manager.db, retainedPath).source, null);
    assert.equal(sessionRows(manager.db, dreamingPath).source, null);
    assertPolicy();

    setFlag('AXLE_MEMORY_SESSION_STREAM_INDEX', '1');
    await manager.sync({ reason: 'cli' });
    assert.equal(sessionRows(manager.db, retainedPath).source, null);
    assert.equal(
      (await manager.listSessionCorpusEntries()).some((entry) => entry.sessionId === retainedId),
      true,
    );
    assert.equal(
      (await manager.listSessionCorpusEntries()).some((entry) => entry.sessionId === dreamingId),
      false,
    );
    assertPolicy();

    setFlag('AXLE_MEMORY_SESSION_STREAM_INDEX', undefined);
    setFlag('AXLE_MEMORY_SESSION_INDEX_ONLY', '1');
    await manager.sync({ reason: 'cli' });
    assert.equal(sessionRows(manager.db, retainedPath).source, null);
    assert.equal(sessionRows(manager.db, dreamingPath).source, null);
    assert.equal(
      (await manager.listSessionCorpusEntries()).some((entry) => entry.sessionId === retainedId),
      false,
    );
    assertPolicy();

    setFlag('AXLE_MEMORY_SESSION_STREAM_INDEX', '1');
    setFlag('AXLE_MEMORY_SESSION_INDEX_ONLY', '1');
    await manager.sync({ reason: 'cli' });
    const published = sessionRows(manager.db, retainedPath);
    assert.ok(published.source);
    assert.equal(published.source.source, 'sessions');
    assert.match(published.source.hash, /^sqlite:/);
    const publishedText = joinedChunkText(published.chunks);
    assert.equal(publishedText.includes(RETAINED_ALPHA), true);
    assert.equal(publishedText.includes(RETAINED_BETA), true);
    assert.equal(publishedText.includes(HEARTBEAT_SKIP), false);
    assert.equal(publishedText.includes('zxqheartbeatreply'), false);
    assert.equal(sessionRows(manager.db, dreamingPath).source, null);
    assert.equal(
      (await manager.listSessionCorpusEntries()).some((entry) => entry.sessionId === dreamingId),
      false,
    );
    const meta = manager.readMeta();
    assert.deepEqual(meta.sources, ['memory']);
    assert.equal(meta.provider, 'none');
    assert.equal(manager.resolveCurrentIndexIdentityState({}).status, 'valid');
    assertPolicy();
    const laterId = randomUUID();
    insertRetainedSession(
      manager.settings.store.databasePath,
      laterId,
      'agent:pub:index-only-later',
      [
        message('retained-later', 'user', `${RETAINED_LATER} indexed only by a deliberate sync`, {
          message: { __openclaw: { senderIsOwner: true } },
        }),
      ],
    );
    const laterPath = sessionPathForSessionIdentity('pub', laterId);
    await manager.sync({ reason: 'search' });
    assert.equal(sessionRows(manager.db, laterPath).source, null);
    await manager.sync({ reason: 'watch' });
    assert.equal(sessionRows(manager.db, laterPath).source, null);
    await manager.sync({ reason: 'session-start' });
    assert.equal(sessionRows(manager.db, laterPath).source, null);
    await manager.sync({ reason: 'cli' });
    const laterPublished = sessionRows(manager.db, laterPath);
    assert.ok(laterPublished.source);
    assert.equal(joinedChunkText(laterPublished.chunks).includes(RETAINED_LATER), true);
    assert.deepEqual(sessionRows(manager.db, retainedPath), published);
    assert.deepEqual(manager.readMeta().sources, ['memory']);

    const sessionHits = await manager.search(RETAINED_ALPHA, { minScore: 0, maxResults: 20 });
    assert.equal(sessionHits.length, 0);
    const laterHits = await manager.search(RETAINED_LATER, { minScore: 0, maxResults: 20 });
    assert.equal(laterHits.length, 0);
    const explicitHits = await manager.search(RETAINED_ALPHA, {
      sources: ['sessions'],
      minScore: 0,
      maxResults: 20,
    });
    assert.equal(explicitHits.length, 0);
    const memoryHits = await manager.search(MEMORY_SENTINEL, { minScore: 0, maxResults: 20 });
    assert.ok(memoryHits.length > 0);
    assert.equal(
      memoryHits.every(
        (hit) =>
          hit.source === 'memory' &&
          !String(hit.snippet ?? hit.text ?? '').includes(RETAINED_ALPHA),
      ),
      true,
    );
    assert.equal(
      memoryHits.some((hit) => String(hit.snippet ?? hit.text ?? '').includes(MEMORY_SENTINEL)),
      true,
    );
    await assert.rejects(
      () => manager.readFile({ relPath: retainedPath }),
      (error) => error?.code === 'MEMORY_PATH_NOT_ALLOWED',
    );
    await assert.rejects(
      () => manager.readFile({ relPath: retainedKey }),
      (error) => error?.code === 'MEMORY_PATH_NOT_ALLOWED',
    );
    const memoryFile = await manager.readFile({ relPath: 'MEMORY.md' });
    assert.match(memoryFile.text, new RegExp(MEMORY_SENTINEL));
    assertPolicy();

    await closeAllMemoryIndexManagers();
    manager = undefined;
    const gateway = await MemoryIndexManager.get({
      cfg,
      agentId: 'pub',
      purpose: 'default',
      runInBackgroundContext: (run) => run(),
    });
    try {
      assert.equal(gateway.purpose, 'default');
      assert.equal(gateway.sessionUnsubscribe, null);
      assert.equal(gateway.sources.has('sessions'), false);
      assert.deepEqual(gateway.settings.sources, ['memory']);
      assert.deepEqual(gateway.settings.searchSources, ['memory']);
      assert.equal(gateway.settings.rememberAcrossConversations, false);
      assert.equal(gateway.settings.experimental.sessionMemory, false);
      assert.equal(gateway.settings.provider, 'none');
      assert.deepEqual(gateway.readMeta().sources, ['memory']);
      assert.equal(gateway.resolveCurrentIndexIdentityState({}).status, 'valid');
      await gateway.sync({ reason: 'cli' });
      assert.equal(gateway.sessionUnsubscribe, null);
      assert.equal(gateway.sources.has('sessions'), false);
      assert.deepEqual(sessionRows(gateway.db, retainedPath), published);
      assert.equal(sessionRows(gateway.db, dreamingPath).source, null);
      const gatewaySessionHits = await gateway.search(RETAINED_ALPHA, {
        minScore: 0,
        maxResults: 20,
      });
      assert.equal(gatewaySessionHits.length, 0);
      const gatewayMemoryHits = await gateway.search(MEMORY_SENTINEL, {
        minScore: 0,
        maxResults: 20,
      });
      assert.ok(gatewayMemoryHits.some((hit) => hit.source === 'memory'));
    } finally {
      await closeAllMemoryIndexManagers();
    }

    manager = await MemoryIndexManager.get({ cfg, agentId: 'pub', purpose: 'maintenance' });
    const recorded = await recordMemorySessionTombstones({
      agentId: 'pub',
      sessionIds: [retainedId],
      reason: 'forgotten',
    });
    assert.equal(recorded, 1);
    assert.equal(
      (await manager.listSessionCorpusEntries()).some((entry) => entry.sessionId === retainedId),
      false,
    );
    await manager.sync({ reason: 'cli' });
    assert.equal(sessionRows(manager.db, retainedPath).source, null);
    assert.equal(sessionRows(manager.db, dreamingPath).source, null);
    const forgottenHits = await manager.search(RETAINED_ALPHA, { minScore: 0, maxResults: 20 });
    assert.equal(forgottenHits.length, 0);
    await manager.sync({ reason: 'cli' });
    assert.equal(sessionRows(manager.db, retainedPath).source, null);
    assert.deepEqual(manager.readMeta().sources, ['memory']);
    assert.equal(manager.settings.provider, 'none');
    assert.equal(manager.settings.rememberAcrossConversations, false);
    assert.equal(manager.settings.experimental.sessionMemory, false);
    assert.deepEqual(manager.settings.searchSources, ['memory']);
  } finally {
    try {
      await manager?.close();
    } catch {}
    restoreEnv(saved);
    fs.rmSync(dist, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('same session key retained windows publish through sessions.json', {
  timeout: 180000,
}, async () => {
  const saved = snapshotEnv();
  const deps = openClawDepsDir();
  fs.mkdirSync(deps, { recursive: true });
  if (!fs.existsSync(path.join(deps, 'package.json')))
    fs.writeFileSync(
      path.join(deps, 'package.json'),
      '{"name":"axle-openclaw-deps","private":true}\n',
    );
  process.env.AXLE_OPENCLAW_DEPS = deps;
  ensureOpenClawDeps();
  process.env.NODE_PATH = [path.join(deps, 'node_modules'), saved.NODE_PATH]
    .filter(Boolean)
    .join(path.delimiter);
  const hookImport = `--import ${pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname), 'register-openclaw-hook.mjs')).href}`;
  process.env.NODE_OPTIONS = [hookImport, saved.NODE_OPTIONS].filter(Boolean).join(' ');
  Module._initPaths();
  register(
    pathToFileURL(
      path.join(path.dirname(new URL(import.meta.url).pathname), 'resolve-openclaw.mjs'),
    ).href,
    import.meta.url,
  );
  const dist = preparePrivateDist();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-index-alias-state-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-index-alias-home-'));
  const workspaceDir = path.join(stateDir, 'workspace-alias');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, 'MEMORY.md'),
    `# Notes\n\n${MEMORY_SENTINEL} stays in the memory file.\n`,
  );
  const configPath = path.join(stateDir, 'openclaw.json');
  fs.writeFileSync(configPath, '{}\n');
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_HOME = homeDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.AXLE_MEMORY_SESSION_STREAM_DIR = path.join(stateDir, 'spool');
  setFlag('AXLE_MEMORY_SESSION_STREAM_INDEX', '1');
  setFlag('AXLE_MEMORY_SESSION_INDEX_ONLY', '1');
  let manager;
  try {
    const buildSessionEntry = await importDistExport(dist, 'session-files-', 'buildSessionEntry');
    const sessionPathForSessionIdentity = await importDistExport(
      dist,
      'session-entry-render-',
      'sessionPathForSessionIdentity',
    );
    const readSessionEntryResetRecallCutoff = await importDistExport(
      dist,
      'session-entry-render-',
      'readSessionEntryResetRecallCutoff',
    );
    const prepareMemoryIndexChunks = await importDistExport(
      dist,
      'manager-session-index-preparation-',
      'prepareMemoryIndexChunks',
    );
    const runtime = await import(
      pathToFileURL(path.join(dist, 'extensions/memory-core/manager-runtime.js')).href
    );
    const configureMemoryCoreDreamingState = await importDistExport(
      dist,
      'dreaming-state-',
      'configureMemoryCoreDreamingState',
    );
    const createPluginStateKeyedStore = await importDistExport(
      dist,
      'plugin-state-store-',
      'createPluginStateKeyedStore',
    );
    configureMemoryCoreDreamingState((options) =>
      createPluginStateKeyedStore('memory-core', options),
    );
    const { MemoryIndexManager, closeAllMemoryIndexManagers } = runtime;
    const cfg = memoryOnlySearchConfig(workspaceDir);
    manager = await MemoryIndexManager.get({ cfg, agentId: 'pub', purpose: 'maintenance' });
    const span = Math.max(manager.settings.chunking.tokens * 4, 400);
    const filler = (word) => `${word} ${word.toLowerCase()} `.repeat(Math.ceil(span / 8));
    const sharedKey = 'agent:pub:main';
    const activeId = randomUUID();
    const olderId = randomUUID();
    const middleId = randomUUID();
    const dreamingId = randomUUID();
    const dbPath = manager.settings.store.databasePath;
    insertSession(dbPath, activeId, sharedKey, [
      message('active-user', 'user', `zxqactivelast ${filler('North')}`, {
        message: { __openclaw: { senderIsOwner: true } },
      }),
      message('active-agent', 'assistant', `zxqactivelastreply ${filler('South')}`, {
        timestamp: SESSION_UPDATED_AT + 1000,
      }),
      message('active-heart', 'user', 'zxqaliasheartbeat', {
        timestamp: SESSION_UPDATED_AT + 2000,
        message: { provenance: { kind: 'internal_system', sourceTool: 'heartbeat' } },
      }),
      message('active-heart-reply', 'assistant', 'zxqaliasheartreply', {
        timestamp: SESSION_UPDATED_AT + 3000,
      }),
      message('active-tail', 'user', `zxqactivetail ${filler('East')}`, {
        timestamp: SESSION_UPDATED_AT + 4000,
        message: { __openclaw: { senderIsOwner: true } },
      }),
    ]);
    insertRetainedSibling(dbPath, olderId, sharedKey, [
      message('older-user', 'user', `zxqretainedolder ${filler('North')}`, {
        message: { __openclaw: { senderIsOwner: true } },
      }),
      message('older-agent', 'assistant', `zxqretainedolderreply ${filler('South')}`, {
        timestamp: SESSION_UPDATED_AT + 1000,
      }),
      message('older-tail', 'user', `zxqretainedoldertail ${filler('East')}`, {
        timestamp: SESSION_UPDATED_AT + 2000,
        message: { __openclaw: { senderIsOwner: true } },
      }),
    ]);
    insertRetainedSibling(dbPath, middleId, sharedKey, [
      message('middle-user', 'user', `zxqretainedmiddle ${filler('North')}`, {
        message: { __openclaw: { senderIsOwner: true } },
      }),
      message('middle-agent', 'assistant', `zxqretainedmiddlereply ${filler('South')}`, {
        timestamp: SESSION_UPDATED_AT + 1000,
      }),
      message('middle-tail', 'user', `zxqretainedmiddletail ${filler('East')}`, {
        timestamp: SESSION_UPDATED_AT + 2000,
        message: { __openclaw: { senderIsOwner: true } },
      }),
    ]);
    insertRetainedSession(dbPath, dreamingId, 'agent:pub:dreaming-narrative-kept', [
      message('dream', 'user', 'zxqaliasdream', {
        message: { __openclaw: { senderIsOwner: true } },
      }),
    ]);
    const current = manager.db
      .prepare('SELECT current_session_id FROM session_nodes WHERE session_key = ?')
      .get(sharedKey);
    assert.equal(current.current_session_id, activeId);
    const corpus = await manager.listSessionCorpusEntries();
    const shared = corpus.filter((entry) => entry.sessionKey === sharedKey);
    assert.deepEqual(
      shared.map((entry) => entry.sessionId).sort(),
      [activeId, middleId, olderId].sort(),
    );
    assert.equal(
      shared.every((entry) => entry.storePath.endsWith(`${path.sep}sessions.json`)),
      true,
    );
    assert.equal(new Set(shared.map((entry) => entry.sessionFile)).size, 3);
    for (const entry of shared) {
      assert.equal(entry.sessionFile, sessionPathForSessionIdentity('pub', entry.sessionId));
      assert.equal(entry.sessionKey, sharedKey);
    }
    assert.equal(
      corpus.some((entry) => entry.sessionId === dreamingId),
      false,
    );
    const dirty = await manager.markSessionStartupCatchupDirtyFiles();
    assert.equal(dirty.includes(sharedKey), false);
    assert.equal(new Set(dirty).size, dirty.length);
    for (const entry of shared) assert.equal(dirty.includes(entry.sessionFile), true);
    await manager.sync({ reason: 'cli' });
    const byLine = (left, right) =>
      left.startLine - right.startLine ||
      left.endLine - right.endLine ||
      left.hash.localeCompare(right.hash);
    for (const entry of shared) {
      const published = sessionRows(manager.db, entry.sessionFile);
      assert.ok(published.source, entry.sessionId);
      assert.match(published.source.hash, /^sqlite:/);
      const native = await buildSessionEntry(
        entry.sessionFile,
        manager.buildSessionEntryOptions(entry),
      );
      assert.ok(native);
      const cutoff = readSessionEntryResetRecallCutoff(native);
      const prepared = prepareMemoryIndexChunks({
        entry: {
          path: native.path,
          mtimeMs: native.mtimeMs,
          lineMap: native.lineMap,
          lineProvenance: native.lineProvenance,
        },
        source: 'sessions',
        content: native.content,
        pathClassification: { curatedRoot: false, originClass: 'untrusted' },
        chunking: manager.settings.chunking,
        cutoffLine: cutoff.state === 'valid' ? cutoff.cutoffLine : undefined,
      });
      const publishedChunks = published.chunks.map((chunk) => ({
        startLine: chunk.start_line,
        endLine: chunk.end_line,
        text: chunk.text,
        hash: chunk.hash,
      }));
      const nativeChunks = prepared.chunks.map((chunk) => ({
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        text: chunk.text,
        hash: chunk.hash,
      }));
      assert.ok(nativeChunks.length > 1, entry.sessionId);
      assert.deepEqual(publishedChunks.sort(byLine), nativeChunks.sort(byLine));
      assert.equal(
        published.chunks.every(
          (chunk) => chunk.model === 'fts-only' && isEmptyEmbedding(chunk.embedding),
        ),
        true,
      );
    }
    const joined = (id) =>
      sessionRows(manager.db, sessionPathForSessionIdentity('pub', id))
        .chunks.map((chunk) => chunk.text)
        .join('\n');
    assert.equal(joined(activeId).includes('zxqactivelast'), true);
    assert.equal(joined(activeId).includes('zxqactivetail'), true);
    assert.equal(joined(activeId).includes('zxqaliasheartbeat'), false);
    assert.equal(joined(activeId).includes('zxqaliasheartreply'), false);
    assert.equal(joined(activeId).includes('zxqretainedolder'), false);
    assert.equal(joined(olderId).includes('zxqretainedolder'), true);
    assert.equal(joined(olderId).includes('zxqretainedoldertail'), true);
    assert.equal(joined(olderId).includes('zxqactivelast'), false);
    assert.equal(joined(middleId).includes('zxqretainedmiddle'), true);
    assert.equal(joined(middleId).includes('zxqretainedmiddletail'), true);
    assert.equal(
      sessionRows(manager.db, sessionPathForSessionIdentity('pub', dreamingId)).source,
      null,
    );
    assert.deepEqual(manager.readMeta().sources, ['memory']);
    assert.deepEqual(manager.settings.sources, ['memory']);
    assert.deepEqual(manager.settings.searchSources, ['memory']);
    assert.equal(manager.settings.rememberAcrossConversations, false);
    assert.equal(manager.settings.experimental.sessionMemory, false);
    assert.equal(manager.settings.provider, 'none');
    for (const token of ['zxqactivelast', 'zxqretainedolder', 'zxqretainedmiddle']) {
      assert.equal((await manager.search(token, { minScore: 0, maxResults: 20 })).length, 0);
      assert.equal(
        (await manager.search(token, { sources: ['sessions'], minScore: 0, maxResults: 20 }))
          .length,
        0,
      );
    }
    const memoryHits = await manager.search(MEMORY_SENTINEL, { minScore: 0, maxResults: 20 });
    assert.ok(memoryHits.some((hit) => hit.source === 'memory'));
    await closeAllMemoryIndexManagers();
    manager = undefined;
    const gateway = await MemoryIndexManager.get({
      cfg,
      agentId: 'pub',
      purpose: 'default',
      runInBackgroundContext: (run) => run(),
    });
    try {
      assert.equal(gateway.sessionUnsubscribe, null);
      assert.equal(gateway.sources.has('sessions'), false);
      assert.deepEqual(gateway.settings.searchSources, ['memory']);
      assert.equal(gateway.resolveCurrentIndexIdentityState({}).status, 'valid');
      await gateway.sync({ reason: 'cli' });
      for (const entry of shared) assert.ok(sessionRows(gateway.db, entry.sessionFile).source);
      for (const token of ['zxqactivelast', 'zxqretainedolder', 'zxqretainedmiddle']) {
        assert.equal((await gateway.search(token, { minScore: 0, maxResults: 20 })).length, 0);
      }
    } finally {
      await closeAllMemoryIndexManagers();
    }
  } finally {
    try {
      await manager?.close();
    } catch {}
    restoreEnv(saved);
    fs.rmSync(dist, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
