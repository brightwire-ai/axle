/**
 * Native MemoryIndexManager publication for the opt-in session stream path.
 *
 * This is an FTS-only proof. provider is none and vector.enabled is false.
 * It exercises the real publication worker (stage.start, stage.append,
 * source.replace) and owner/tombstone checks. It does not prove semantic
 * embeddings or vector search.
 *
 * Run:
 *   node --test --test-concurrency=1 services/gateway-image/patches/session-stream-index/native-publication.test.mjs
 *
 * The test sets AXLE_MEMORY_SESSION_STREAM_INDEX=1, OPENCLAW_STATE_DIR,
 * OPENCLAW_HOME, and OPENCLAW_CONFIG_PATH to task-only directories.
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
  insertSession,
  isEmptyEmbedding,
  message,
  openClawDepsDir,
  preparePrivateDist,
  recordSessionTombstones,
  SESSION_UPDATED_AT,
  searchConfig,
  withWritableDb,
} from './native-publication-fixture.mjs';

const ENV_KEYS = [
  'AXLE_MEMORY_SESSION_STREAM_INDEX',
  'AXLE_MEMORY_SESSION_STREAM_DIR',
  'OPENCLAW_STATE_DIR',
  'OPENCLAW_HOME',
  'OPENCLAW_CONFIG_PATH',
  'NODE_PATH',
  'AXLE_OPENCLAW_DEPS',
  'NODE_OPTIONS',
];

function snapshotEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function publishedRows(db, sourcePath) {
  const source =
    db
      .prepare(
        "SELECT path, source, hash, size FROM memory_index_sources WHERE path = ? AND source = 'sessions'",
      )
      .get(sourcePath) ?? null;
  const chunks = db
    .prepare(
      "SELECT start_line, end_line, hash, model, text, embedding FROM memory_index_chunks WHERE path = ? AND source = 'sessions' ORDER BY start_line, end_line, hash",
    )
    .all(sourcePath);
  return { source, chunks };
}

test('native FTS-only session publication', { timeout: 180000 }, async (t) => {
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
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-native-pub-state-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-native-pub-home-'));
  const workspaceDir = path.join(stateDir, 'workspace-pub');
  const spoolRoot = path.join(stateDir, 'spool');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(spoolRoot, { recursive: true });
  const configPath = path.join(stateDir, 'openclaw.json');
  fs.writeFileSync(configPath, '{}\n');
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_HOME = homeDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.AXLE_MEMORY_SESSION_STREAM_DIR = spoolRoot;
  let manager;
  try {
    const stream = await import(
      pathToFileURL(path.join(dist, 'axle-session-stream-index.mjs')).href
    );
    const buildSessionEntry = await importDistExport(dist, 'session-files-', 'buildSessionEntry');
    const readSessionEntryResetRecallCutoff = await importDistExport(
      dist,
      'session-entry-render-',
      'readSessionEntryResetRecallCutoff',
    );
    const sessionPathForSessionIdentity = await importDistExport(
      dist,
      'session-entry-render-',
      'sessionPathForSessionIdentity',
    );
    const prepareMemoryIndexChunks = await importDistExport(
      dist,
      'manager-session-index-preparation-',
      'prepareMemoryIndexChunks',
    );
    const openOpenClawAgentDatabase = await importDistExport(
      dist,
      'openclaw-agent-db-',
      'openOpenClawAgentDatabase',
    );
    const closeOpenClawAgentDatabasesForTest = await importDistExport(
      dist,
      'openclaw-agent-db-',
      'closeOpenClawAgentDatabasesForTest',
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
    const patched = fs.readFileSync(
      path.join(dist, 'extensions/memory-core/manager-runtime.js'),
      'utf8',
    );
    assert.match(patched, /axleIndexSqliteSession/);
    assert.match(patched, /axleStreamPublication/);
    const previousFlag = process.env.AXLE_MEMORY_SESSION_STREAM_INDEX;
    delete process.env.AXLE_MEMORY_SESSION_STREAM_INDEX;
    const inactive = await stream.indexSqliteSession(
      {
        beginSyncProviderGeneration() {
          throw new Error('stream path ran with the flag unset');
        },
      },
      {
        corpusEntry: {
          transcriptSource: 'sqlite',
          storePath: path.join(stateDir, 'unused.sqlite'),
          sessionId: 'inactive',
        },
      },
    );
    assert.equal(inactive.handled, false);
    if (previousFlag === undefined) delete process.env.AXLE_MEMORY_SESSION_STREAM_INDEX;
    else process.env.AXLE_MEMORY_SESSION_STREAM_INDEX = previousFlag;
    process.env.AXLE_MEMORY_SESSION_STREAM_INDEX = '1';
    const database = openOpenClawAgentDatabase({ agentId: 'pub' });
    const storePath = database.path;
    database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    closeOpenClawAgentDatabasesForTest();
    manager = await MemoryIndexManager.get({
      cfg: searchConfig(workspaceDir),
      agentId: 'pub',
      purpose: 'maintenance',
    });
    assert.ok(manager, 'MemoryIndexManager.get returned null');
    assert.equal(manager.settings.provider, 'none');
    assert.equal(manager.settings.rememberAcrossConversations, false);
    assert.equal(manager.settings.experimental.sessionMemory, true);
    assert.equal(manager.settings.store.vector.enabled, false);
    assert.equal(manager.sources.has('sessions'), true);
    assert.equal(manager.providerRequirement.mode, 'fts-only');
    assert.equal(path.resolve(manager.settings.store.databasePath), path.resolve(storePath));
    const span = Math.max(manager.settings.chunking.tokens * 4, 400);
    const filler = (word) => `${word} ${word.toLowerCase()} `.repeat(Math.ceil(span / 8));
    const sessionA = randomUUID();
    const sessionB = randomUUID();
    const keyA = 'agent:pub:alpha';
    const keyB = 'agent:pub:owner';
    const recordsA = [
      message('alpha', 'user', `NATIVE_PUB_ALPHA ${filler('North')}`, {
        message: { __openclaw: { senderIsOwner: true } },
      }),
      message('beta', 'assistant', `NATIVE_PUB_BETA ${filler('South')}`, {
        timestamp: 1700000001000,
      }),
      message('heart', 'user', 'HEARTBEAT_SHOULD_SKIP', {
        timestamp: 1700000002000,
        message: { provenance: { kind: 'internal_system', sourceTool: 'heartbeat' } },
      }),
      message('heart-reply', 'assistant', 'HEARTBEAT_REPLY_SHOULD_SKIP', {
        timestamp: 1700000003000,
      }),
      message('gamma', 'user', `NATIVE_PUB_GAMMA ${filler('East')}`, {
        timestamp: 1700000004000,
        message: { __openclaw: { senderIsOwner: true } },
      }),
    ];
    const recordsB = [
      message('owner-fact', 'user', `NATIVE_PUB_OWNER ${filler('West')}`, {
        message: { __openclaw: { senderIsOwner: true } },
      }),
    ];
    insertSession(storePath, sessionA, keyA, recordsA);
    insertSession(storePath, sessionB, keyB, recordsB);
    const pathA = sessionPathForSessionIdentity('pub', sessionA);
    const pathB = sessionPathForSessionIdentity('pub', sessionB);
    assert.equal(publishedRows(manager.db, pathA).source, null);
    assert.equal(publishedRows(manager.db, pathB).source, null);
    const openPublicationWorker = manager.database.getPublicationWorker.bind(manager.database);
    let publicationWorkerOpened = false;
    manager.database.getPublicationWorker = () => {
      publicationWorkerOpened = true;
      return openPublicationWorker();
    };

    await t.test('real worker publishes sources and continuous chunks', async () => {
      const corpus = await manager.listSessionCorpusEntries();
      const visible = corpus.filter(
        (entry) => entry.sessionId === sessionA || entry.sessionId === sessionB,
      );
      assert.equal(
        visible.length,
        2,
        `corpus missed synthetic sessions: ${JSON.stringify(corpus.map((entry) => ({ sessionId: entry.sessionId, transcriptSource: entry.transcriptSource, sessionKey: entry.sessionKey, sessionKind: entry.sessionKind })))}`,
      );
      await manager.sync({
        reason: 'test',
        sessions: [
          { agentId: 'pub', sessionId: sessionA },
          { agentId: 'pub', sessionId: sessionB },
        ],
      });
      assert.equal(publicationWorkerOpened, true);
      const publishedA = publishedRows(manager.db, pathA);
      const publishedB = publishedRows(manager.db, pathB);
      assert.ok(publishedA.source);
      assert.ok(publishedB.source);
      assert.equal(publishedA.source.source, 'sessions');
      assert.match(publishedA.source.hash, /^sqlite:/);
      assert.ok(publishedA.chunks.length > 1);
      for (const chunk of [...publishedA.chunks, ...publishedB.chunks]) {
        assert.equal(chunk.model, 'fts-only');
        assert.equal(isEmptyEmbedding(chunk.embedding), true);
      }
      const entry = await buildSessionEntry(storePath, {
        agentId: 'pub',
        sessionId: sessionA,
        sessionKey: keyA,
        storePath,
        sessionKind: 'interactive',
      });
      const cutoff = readSessionEntryResetRecallCutoff(entry);
      const prepared = prepareMemoryIndexChunks({
        entry: {
          path: entry.path,
          mtimeMs: entry.mtimeMs,
          lineMap: entry.lineMap,
          lineProvenance: entry.lineProvenance,
        },
        source: 'sessions',
        content: entry.content,
        pathClassification: { curatedRoot: false, originClass: 'untrusted' },
        chunking: manager.settings.chunking,
        cutoffLine: cutoff.state === 'valid' ? cutoff.cutoffLine : undefined,
      });
      assert.equal(entry.path, pathA);
      assert.equal(entry.content.includes('NATIVE_PUB_ALPHA'), true);
      assert.equal(entry.content.includes('NATIVE_PUB_BETA'), true);
      assert.equal(entry.content.includes('NATIVE_PUB_GAMMA'), true);
      assert.equal(entry.content.includes('HEARTBEAT_SHOULD_SKIP'), false);
      assert.equal(entry.content.includes('HEARTBEAT_REPLY_SHOULD_SKIP'), false);
      const publishedChunks = publishedA.chunks.map((chunk) => ({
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
      const byLine = (left, right) =>
        left.startLine - right.startLine ||
        left.endLine - right.endLine ||
        left.hash.localeCompare(right.hash);
      assert.deepEqual(publishedChunks.sort(byLine), nativeChunks.sort(byLine));
      const joined = publishedA.chunks.map((chunk) => chunk.text).join('\n');
      assert.equal(joined.includes('NATIVE_PUB_ALPHA'), true);
      assert.equal(joined.includes('NATIVE_PUB_BETA'), true);
      assert.equal(joined.includes('NATIVE_PUB_GAMMA'), true);
      assert.equal(joined.includes('HEARTBEAT_SHOULD_SKIP'), false);
      assert.equal(
        publishedB.chunks.some((chunk) => chunk.text.includes('NATIVE_PUB_OWNER')),
        true,
      );
    });

    const afterPublishA = publishedRows(manager.db, pathA);
    const afterPublishB = publishedRows(manager.db, pathB);
    assert.ok(afterPublishA.source);
    assert.ok(afterPublishB.source);
    assert.equal(publicationWorkerOpened, true);

    await t.test('replay of unchanged bytes keeps the native source', async () => {
      await manager.sync({ reason: 'test', sessions: [{ agentId: 'pub', sessionId: sessionA }] });
      assert.deepEqual(publishedRows(manager.db, pathA), afterPublishA);
      assert.deepEqual(publishedRows(manager.db, pathB), afterPublishB);
    });

    await t.test('cancellation removes the private spool and leaves the source', async () => {
      const controller = new AbortController();
      controller.abort();
      const corpusEntry = (await manager.listSessionCorpusEntries()).find(
        (entry) => entry.sessionId === sessionA,
      );
      assert.ok(corpusEntry);
      await assert.rejects(
        () =>
          stream.indexSqliteSession(manager, {
            absPath: corpusEntry.sessionFile,
            corpusEntry,
            needsFullReindex: true,
            signal: controller.signal,
          }),
        /Memory session stream index cancelled/,
      );
      assert.deepEqual(fs.readdirSync(spoolRoot), []);
      assert.deepEqual(publishedRows(manager.db, pathA), afterPublishA);
    });

    await t.test('prepublication transcript failure leaves the previous source', async () => {
      withWritableDb(storePath, (db) =>
        db
          .prepare(
            'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(sessionA, 9000, '{', SESSION_UPDATED_AT),
      );
      try {
        const corpusEntry = (await manager.listSessionCorpusEntries()).find(
          (entry) => entry.sessionId === sessionA,
        );
        await assert.rejects(() =>
          stream.indexSqliteSession(manager, {
            absPath: corpusEntry.sessionFile,
            corpusEntry,
            needsFullReindex: true,
          }),
        );
        assert.deepEqual(publishedRows(manager.db, pathA), afterPublishA);
      } finally {
        withWritableDb(storePath, (db) =>
          db
            .prepare('DELETE FROM transcript_events WHERE session_id = ? AND seq = 9000')
            .run(sessionA),
        );
      }
    });

    await t.test('owner change rejects replacement and leaves the previous source', async () => {
      manager.closed = true;
      try {
        const corpusEntry = (await manager.listSessionCorpusEntries()).find(
          (entry) => entry.sessionId === sessionB,
        );
        assert.ok(corpusEntry);
        await assert.rejects(
          () =>
            stream.indexSqliteSession(manager, {
              absPath: corpusEntry.sessionFile,
              corpusEntry,
              needsFullReindex: true,
            }),
          /Memory source owner changed before replacement/,
        );
      } finally {
        manager.closed = false;
      }
      assert.deepEqual(publishedRows(manager.db, pathB), afterPublishB);
      assert.deepEqual(publishedRows(manager.db, pathA), afterPublishA);
    });

    await t.test(
      'forgotten-session tombstone rejects replacement and leaves the previous source',
      async () => {
        const recorded = await recordMemorySessionTombstones({
          agentId: 'pub',
          sessionIds: [sessionA],
          reason: 'forgotten',
        });
        assert.equal(recorded, 1);
        const corpusEntry = {
          transcriptSource: 'sqlite',
          storePath,
          sessionId: sessionA,
          sessionKey: keyA,
          agentId: 'pub',
          sessionFile: keyA,
          sessionKind: 'interactive',
        };
        await assert.rejects(
          () =>
            stream.indexSqliteSession(manager, {
              absPath: keyA,
              corpusEntry,
              needsFullReindex: true,
            }),
          /A session was forgotten while memory indexing was running/,
        );
        assert.deepEqual(publishedRows(manager.db, pathA), afterPublishA);
        assert.equal(
          (await manager.listSessionCorpusEntries()).some((entry) => entry.sessionId === sessionA),
          false,
        );
      },
    );

    await t.test('retained sqlite window is indexed only while the flag is on', async () => {
      const retainedId = randomUUID();
      const dreamingId = randomUUID();
      const retainedKey = 'agent:pub:retained';
      const dreamingKey = 'agent:pub:dreaming-narrative-kept';
      insertRetainedSession(storePath, retainedId, retainedKey, [
        message('retained-fact', 'user', 'RETAINED_PUB_FACT the earlier window still counts', {
          message: { __openclaw: { senderIsOwner: true } },
        }),
      ]);
      insertRetainedSession(storePath, dreamingId, dreamingKey, [
        message('dream-fact', 'user', 'DREAMING_RETAINED_SHOULD_SKIP', {
          message: { __openclaw: { senderIsOwner: true } },
        }),
      ]);
      const retainedPath = sessionPathForSessionIdentity('pub', retainedId);
      const dreamingPath = sessionPathForSessionIdentity('pub', dreamingId);
      assert.equal(
        manager.db
          .prepare(
            'SELECT COUNT(*) AS n FROM session_nodes WHERE session_key IN (?, ?) OR current_session_id IN (?, ?)',
          )
          .get(retainedKey, dreamingKey, retainedId, dreamingId).n,
        0,
      );
      const describe = (entry) => ({
        sessionId: entry.sessionId,
        artifactKind: entry.artifactKind,
        transcriptSource: entry.transcriptSource,
        sessionKind: entry.sessionKind,
        sessionKey: entry.sessionKey,
      });
      delete process.env.AXLE_MEMORY_SESSION_STREAM_INDEX;
      const flaggedOff = await manager.listSessionCorpusEntries();
      assert.equal(
        flaggedOff.some((entry) => entry.sessionId === retainedId),
        false,
      );
      assert.equal(
        flaggedOff.some((entry) => entry.sessionId === dreamingId),
        false,
      );
      assert.equal(
        flaggedOff.some((entry) => entry.sessionId === sessionB),
        true,
      );
      await manager.sync({ reason: 'test', sessions: [{ agentId: 'pub', sessionId: retainedId }] });
      assert.equal(publishedRows(manager.db, retainedPath).source, null);
      assert.equal(publishedRows(manager.db, dreamingPath).source, null);
      process.env.AXLE_MEMORY_SESSION_STREAM_INDEX = '1';
      const flaggedOn = await manager.listSessionCorpusEntries();
      const retained = flaggedOn.find((entry) => entry.sessionId === retainedId);
      assert.ok(
        retained,
        `flag on missed retained window: ${JSON.stringify(flaggedOn.map(describe))}`,
      );
      assert.equal(retained.artifactKind, 'retained-session');
      assert.equal(retained.transcriptSource, 'sqlite');
      assert.equal(retained.sessionKind, 'interactive');
      assert.equal(typeof retained.storePath, 'string');
      assert.equal(
        flaggedOn.some((entry) => entry.sessionId === dreamingId),
        false,
      );
      assert.equal(
        flaggedOn.some((entry) => entry.sessionId === sessionA),
        false,
      );
      await manager.sync({ reason: 'test', sessions: [{ agentId: 'pub', sessionId: retainedId }] });
      const published = publishedRows(manager.db, retainedPath);
      assert.ok(published.source);
      assert.match(published.source.hash, /^sqlite:/);
      assert.equal(
        published.chunks.some((chunk) => chunk.text.includes('RETAINED_PUB_FACT')),
        true,
      );
      assert.equal(
        published.chunks.every(
          (chunk) => chunk.model === 'fts-only' && isEmptyEmbedding(chunk.embedding),
        ),
        true,
      );
      assert.equal(publishedRows(manager.db, dreamingPath).source, null);
      await manager.sync({ reason: 'test', sessions: [{ agentId: 'pub', sessionId: retainedId }] });
      assert.deepEqual(publishedRows(manager.db, retainedPath), published);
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
      await manager.sync({ reason: 'test', sessions: [{ agentId: 'pub', sessionId: retainedId }] });
      assert.deepEqual(publishedRows(manager.db, retainedPath), published);
      assert.equal(publishedRows(manager.db, dreamingPath).source, null);
    });

    await closeAllMemoryIndexManagers();
    manager = undefined;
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
