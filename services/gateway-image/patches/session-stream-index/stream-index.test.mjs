/**
 * Streamed session indexing against the pinned OpenClaw renderer.
 *
 * Run: node --test --test-concurrency=1 services/gateway-image/patches/session-stream-index/stream-index.test.mjs
 * Cloud Build sets OPENCLAW_DIST to the dist apply.sh already patched.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { Module, register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { importDistExport, openClawDepsDir } from './native-publication-fixture.mjs';

const DIST_CANDIDATES = [
  process.env.OPENCLAW_DIST,
  process.env.OPENCLAW_DIST_PRISTINE,
  '/tmp/openclaw-2026.10.35/dist',
].filter(Boolean);
const PATCH = path.join(path.dirname(new URL(import.meta.url).pathname), 'patch.py');
const TARGET_BYTES = 400 * 1024 * 1024;

function linkDist(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory() && entry.name === 'extensions') {
      fs.mkdirSync(to);
      for (const ext of fs.readdirSync(from, { withFileTypes: true })) {
        const extFrom = path.join(from, ext.name);
        const extTo = path.join(to, ext.name);
        if (ext.name === 'memory-core') {
          fs.mkdirSync(extTo);
          for (const file of fs.readdirSync(extFrom)) {
            const fileFrom = path.join(extFrom, file);
            const fileTo = path.join(extTo, file);
            if (file === 'manager-runtime.js') {
              fs.copyFileSync(fileFrom, fileTo);
              fs.chmodSync(fileTo, 0o644);
            } else fs.symlinkSync(fileFrom, fileTo);
          }
        } else fs.symlinkSync(extFrom, extTo);
      }
    } else fs.symlinkSync(from, to);
  }
}

function applyPatch(dist) {
  const root = path.dirname(dist);
  const result = spawnSync('python3', [PATCH, '--dist', dist, '--root', root, '--mode', 'apply'], {
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'patch apply failed');
}

function existingDist(file) {
  return DIST_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, file)));
}
function packageVersion(dep) {
  const root = existingDist('extensions/memory-core/manager-runtime.js');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(path.dirname(root), 'package.json'), 'utf8'),
  );
  return manifest.dependencies?.[dep] ?? manifest.optionalDependencies?.[dep];
}
function openClawPackages() {
  const root = existingDist('extensions/memory-core/manager-runtime.js');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(path.dirname(root), 'package.json'), 'utf8'),
  );
  return Object.keys(manifest.dependencies ?? {});
}
function dependencyInstalled(dep) {
  const parts = dep.split('/');
  const dir = parts[0].startsWith('@')
    ? path.join(process.env.AXLE_OPENCLAW_DEPS, 'node_modules', parts[0], parts[1])
    : path.join(process.env.AXLE_OPENCLAW_DEPS, 'node_modules', dep);
  return fs.existsSync(dir);
}
function ensureOpenClawDeps() {
  const packages = openClawPackages();
  if (packages.every(dependencyInstalled)) return;
  const specs = packages.map((dep) => {
    const version = packageVersion(dep);
    return version ? `${dep}@${version}` : dep;
  });
  const result = spawnSync(
    'npm',
    [
      'install',
      '--prefix',
      process.env.AXLE_OPENCLAW_DEPS,
      '--ignore-scripts',
      '--no-save',
      '--no-audit',
      '--no-fund',
      ...specs,
    ],
    {
      encoding: 'utf8',
    },
  );
  if (result.status !== 0)
    throw new Error(
      result.stderr || result.stdout || 'npm install of OpenClaw test dependencies failed',
    );
  const stillMissing = packages.filter((dep) => !dependencyInstalled(dep));
  if (stillMissing.length > 0)
    throw new Error(`OpenClaw test dependencies were not installed: ${stillMissing.join(', ')}`);
}
async function importFromDist(href) {
  return import(href);
}
async function loadDist() {
  const patched = existingDist('axle-session-stream-index.mjs');
  if (patched) return { dist: patched, cleanup: () => {} };
  const pristine = existingDist('extensions/memory-core/manager-runtime.js');
  if (!pristine) throw new Error('OpenClaw dist not found. Set OPENCLAW_DIST to the pinned dist.');
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-stream-dist-'));
  linkDist(pristine, dest);
  applyPatch(dest);
  return {
    dist: dest,
    cleanup: () => fs.rmSync(dest, { recursive: true, force: true }),
  };
}

function message(id, role, content, extra = {}) {
  return {
    type: 'message',
    id,
    timestamp: extra.timestamp ?? 1700000000000,
    message: {
      role,
      content,
      timestamp: extra.timestamp ?? 1700000000000,
      ...(extra.message ?? {}),
    },
  };
}

const parityRecords = [
  message('owner', 'user', 'OWNER_MARKER please remember the launch date', {
    message: { __openclaw: { senderIsOwner: true } },
  }),
  message('agent', 'assistant', 'AGENT_REPLY the launch date is Tuesday', {
    timestamp: 1700000001000,
  }),
  message('heart', 'user', 'HEARTBEAT_TURN_MARKER', {
    timestamp: 1700000002000,
    message: { provenance: { kind: 'internal_system', sourceTool: 'heartbeat' } },
  }),
  message('heart-reply', 'assistant', 'HEARTBEAT_REPLY_MARKER', { timestamp: 1700000003000 }),
  message('recall', 'user', 'RECALLED_MARKER', {
    timestamp: 1700000004000,
    message: { provenance: { kind: 'internal_system', sourceTool: 'memory_search' } },
  }),
  message('recall-reply', 'assistant', 'RECALLED_REPLY_MARKER', { timestamp: 1700000005000 }),
  message('inter', 'user', 'INTER_SESSION_MARKER', {
    timestamp: 1700000006000,
    message: { provenance: { kind: 'inter_session', sourceSessionKey: 'agent:other:main' } },
  }),
  message('after-inter', 'assistant', 'AFTER_INTER_SESSION', { timestamp: 1700000007000 }),
  message('system', 'user', 'SYSTEM_NOTE from the operator', {
    timestamp: 1700000008000,
    message: { provenance: { kind: 'internal_system', sourceTool: 'operator' } },
  }),
  message('long', 'user', `LONG_MARKER ${'alpha '.repeat(300)}`, { timestamp: 1700000009000 }),
  { type: 'custom', customType: 'note', data: { ignored: true } },
  message('tool', 'toolResult', 'TOOL_RESULT_MARKER', { timestamp: 1700000010000 }),
];

const resetRecords = [
  message('kept', 'user', 'BEFORE_RESET keep this fact', { timestamp: 1700000000000 }),
  message('drop', 'user', 'STILL_BEFORE second fact', { timestamp: 1700000001000 }),
  {
    type: 'reset',
    id: 'reset-1',
    firstKeptEntryId: 'drop',
  },
  message('after', 'assistant', 'AFTER_RESET the kept fact still matters', {
    timestamp: 1700000002000,
  }),
];

const dreamingRecords = [
  message('before-dream', 'user', 'DREAM_SHOULD_CLEAR', { timestamp: 1700000000000 }),
  {
    type: 'custom',
    customType: 'openclaw:bootstrap-context:full',
    data: { runId: 'dreaming-narrative-test' },
  },
  message('after-dream', 'assistant', 'DREAM_SHOULD_SKIP', { timestamp: 1700000001000 }),
];

function comparableChunk(chunk) {
  return {
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    text: chunk.text,
    hash: chunk.hash,
    importance: chunk.importance ?? null,
    triggers: chunk.triggers ?? null,
    projectKey: chunk.projectKey ?? null,
    originClass: chunk.provenance?.originClass,
    sessionKind: chunk.provenance?.sessionKind,
    observedAt: chunk.provenance?.observedAt,
  };
}

test('session stream index', { timeout: 600000 }, async (t) => {
  const savedNodeOptions = process.env.NODE_OPTIONS;
  const savedNodePath = process.env.NODE_PATH;
  const savedOpenClawDeps = process.env.AXLE_OPENCLAW_DEPS;
  const deps = openClawDepsDir(existingDist('extensions/memory-core/manager-runtime.js'));
  fs.mkdirSync(deps, { recursive: true });
  if (!fs.existsSync(path.join(deps, 'package.json')))
    fs.writeFileSync(
      path.join(deps, 'package.json'),
      '{"name":"axle-openclaw-deps","private":true}\n',
    );
  process.env.AXLE_OPENCLAW_DEPS = deps;
  ensureOpenClawDeps();
  process.env.NODE_PATH = [path.join(deps, 'node_modules'), savedNodePath]
    .filter(Boolean)
    .join(path.delimiter);
  const hookImport = `--import ${pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname), 'register-openclaw-hook.mjs')).href}`;
  process.env.NODE_OPTIONS = [hookImport, savedNodeOptions].filter(Boolean).join(' ');
  Module._initPaths();
  register(
    pathToFileURL(
      path.join(path.dirname(new URL(import.meta.url).pathname), 'resolve-openclaw.mjs'),
    ).href,
    import.meta.url,
  );
  const loaded = await loadDist();
  const dist = loaded.dist;
  const stream = await importFromDist(
    pathToFileURL(path.join(dist, 'axle-session-stream-index.mjs')).href,
  );
  const buildSessionEntry = await importDistExport(dist, 'session-files-', 'buildSessionEntry');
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
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-stream-state-'));
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, 'openclaw.json'),
  };
  fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, '{}\n');
  const database = openOpenClawAgentDatabase({
    agentId: 'stream',
    env,
  });
  database.db.exec('PRAGMA cache_size = -2048');
  database.db.exec('PRAGMA mmap_size = 0');
  const storePath = database.path;
  const chunking = { tokens: 400, overlap: 80 };

  function addSession(sessionId, sessionKey, records) {
    const now = 1_700_000_000_000;
    database.db
      .prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', ?)",
      )
      .run(sessionKey, sessionId, now);
    database.db
      .prepare(
        'INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(sessionId, sessionKey, now, now, now);
    const insert = database.db.prepare(
      'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
    );
    database.db.exec('BEGIN');
    try {
      // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
      records.forEach((record, seq) => insert.run(sessionId, seq, JSON.stringify(record), now));
      database.db.exec('COMMIT');
    } catch (error) {
      try {
        database.db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  }

  async function nativeEntry(sessionId, sessionKey) {
    return buildSessionEntry(storePath, {
      agentId: 'stream',
      sessionId,
      sessionKey,
      storePath,
      sessionKind: 'interactive',
    });
  }

  async function projected(sessionId, sessionKey, options = {}) {
    return stream.projectAgentSession(
      {
        agentId: 'stream',
        sessionId,
        sessionKey,
        storePath,
      },
      {
        sessionKey,
        sessionKind: 'interactive',
        absPath: storePath,
        chunking,
        returnChunks: true,
        ...options,
      },
    );
  }

  try {
    await t.test('default flag does not enter the stream path', async () => {
      const previous = process.env.AXLE_MEMORY_SESSION_STREAM_INDEX;
      delete process.env.AXLE_MEMORY_SESSION_STREAM_INDEX;
      try {
        const inactive = await stream.indexSqliteSession(
          {
            beginSyncProviderGeneration() {
              throw new Error('stream path ran with the flag unset');
            },
          },
          {
            corpusEntry: {
              transcriptSource: 'sqlite',
              storePath: '/tmp/openclaw-agent.sqlite',
              sessionId: 'inactive',
            },
          },
        );
        assert.equal(inactive.handled, false);
        process.env.AXLE_MEMORY_SESSION_STREAM_INDEX = '1';
        const jsonl = await stream.indexSqliteSession(
          {
            beginSyncProviderGeneration() {
              throw new Error('stream path ran for a jsonl session');
            },
          },
          {
            corpusEntry: {
              transcriptSource: 'jsonl',
              storePath,
              sessionId: 'file',
            },
          },
        );
        assert.equal(jsonl.handled, false);
      } finally {
        if (previous === void 0) delete process.env.AXLE_MEMORY_SESSION_STREAM_INDEX;
        else process.env.AXLE_MEMORY_SESSION_STREAM_INDEX = previous;
      }
      const manager = fs.readFileSync(
        path.join(dist, 'extensions/memory-core/manager-runtime.js'),
        'utf8',
      );
      assert.match(manager, /AXLE_MEMORY_SESSION_STREAM_INDEX === "1"/);
      assert.match(manager, /axleSessionIndexOnlySync/);
      assert.match(manager, /const entries = await streamSessionEntries\(axleRemaining\.map\(/);
      assert.match(manager, /axleStreamPublication/);
    });

    await t.test('rendered lines and chunks match the native sqlite projection', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:parity';
      addSession(sessionId, sessionKey, parityRecords);
      const entry = await nativeEntry(sessionId, sessionKey);
      const ours = await projected(sessionId, sessionKey);
      assert.ok(entry);
      assert.equal(ours.hash, entry.hash);
      assert.equal(ours.lineCount, entry.lineMap.length);
      assert.equal(ours.messageCount, new Set(entry.lineMap).size);
      assert.equal(entry.content.includes('OWNER_MARKER'), true);
      assert.equal(entry.content.includes('AGENT_REPLY'), true);
      assert.equal(entry.content.includes('AFTER_INTER_SESSION'), true);
      assert.equal(entry.content.includes('SYSTEM_NOTE'), true);
      assert.equal(entry.content.includes('LONG_MARKER'), true);
      for (const hidden of [
        'HEARTBEAT_TURN_MARKER',
        'HEARTBEAT_REPLY_MARKER',
        'RECALLED_MARKER',
        'RECALLED_REPLY_MARKER',
        'INTER_SESSION_MARKER',
        'TOOL_RESULT_MARKER',
      ]) {
        assert.equal(entry.content.includes(hidden), false, hidden);
        assert.equal(
          ours.chunks.some((chunk) => chunk.text.includes(hidden)),
          false,
          hidden,
        );
      }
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
        pathClassification: {
          curatedRoot: false,
          originClass: 'untrusted',
        },
        chunking,
        cutoffLine: cutoff.state === 'valid' ? cutoff.cutoffLine : void 0,
      });
      assert.deepEqual(ours.chunks.map(comparableChunk), prepared.chunks.map(comparableChunk));
    });

    await t.test('reset cutoff and line map match the native projection', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:reset';
      addSession(sessionId, sessionKey, resetRecords);
      const entry = await nativeEntry(sessionId, sessionKey);
      const ours = await projected(sessionId, sessionKey);
      assert.equal(ours.hash, entry.hash);
      assert.equal(ours.lineCount, entry.lineMap.length);
      assert.equal(ours.resetRecallCutoff.state, 'valid');
      const cutoff = readSessionEntryResetRecallCutoff(entry);
      assert.deepEqual(ours.resetRecallCutoff, {
        state: cutoff.state,
        cutoffLine: cutoff.cutoffLine,
      });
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
        chunking,
        cutoffLine: cutoff.cutoffLine,
      });
      assert.deepEqual(ours.chunks.map(comparableChunk), prepared.chunks.map(comparableChunk));
      assert.equal(
        ours.chunks.some(
          (chunk) => chunk.text.includes('BEFORE_RESET') && chunk.text.includes('AFTER_RESET'),
        ),
        false,
      );
      assert.equal(entry.content.includes('BEFORE_RESET'), true);
      assert.equal(entry.content.includes('AFTER_RESET'), true);
    });

    await t.test('dreaming clears eligible text and is not published', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:dream';
      addSession(sessionId, sessionKey, dreamingRecords);
      const entry = await nativeEntry(sessionId, sessionKey);
      const ours = await projected(sessionId, sessionKey);
      assert.equal(entry.content, '');
      assert.equal(ours.hash, entry.hash);
      assert.equal(ours.lineCount, 0);
      assert.equal(ours.generatedByDreamingNarrative, true);
      let deleted = null;
      let published = false;
      const result = await stream.runStreamIndex({
        scope: {
          agentId: 'stream',
          sessionId,
          sessionKey,
          storePath,
          absPath: storePath,
        },
        sessionKey,
        sessionKind: 'interactive',
        absPath: storePath,
        chunking,
        deleteIndexed: async (pathname) => {
          deleted = pathname;
        },
        publish: async () => {
          published = true;
        },
      });
      assert.equal(result.action, 'skipped');
      assert.equal(published, false);
      assert.equal(deleted, `sessions/stream/${sessionId}.jsonl`);
    });

    await t.test('heartbeat session kind is not published', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:heartbeat-kind';
      addSession(sessionId, sessionKey, [
        message('beat', 'user', 'USER_FACT_ON_HEARTBEAT_SESSION', { timestamp: 1700000000000 }),
      ]);
      let published = false;
      const result = await stream.runStreamIndex({
        scope: { agentId: 'stream', sessionId, sessionKey, storePath, absPath: storePath },
        sessionKey,
        sessionKind: 'heartbeat',
        absPath: storePath,
        chunking,
        deleteIndexed: async () => {},
        publish: async () => {
          published = true;
        },
      });
      assert.equal(result.action, 'skipped');
      assert.equal(published, false);
    });

    await t.test('all-system provenance is not published', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:system';
      addSession(sessionId, sessionKey, [
        message('sys', 'user', 'SYSTEM_ONLY_NOTE', {
          message: { provenance: { kind: 'internal_system', sourceTool: 'operator' } },
        }),
      ]);
      let published = false;
      const result = await stream.runStreamIndex({
        scope: { agentId: 'stream', sessionId, sessionKey, storePath, absPath: storePath },
        sessionKey,
        sessionKind: 'interactive',
        absPath: storePath,
        chunking,
        deleteIndexed: async () => {},
        publish: async () => {
          published = true;
        },
      });
      assert.equal(result.action, 'skipped');
      assert.equal(result.allSystem, true);
      assert.equal(published, false);
    });

    await t.test('invalid transcript json fails and removes the spool', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:badjson';
      database.db
        .prepare(
          "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', 1)",
        )
        .run(sessionKey, sessionId);
      database.db
        .prepare(
          'INSERT INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, 1, 1)',
        )
        .run(sessionId, sessionKey);
      database.db
        .prepare(
          "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, '{', 1)",
        )
        .run(sessionId);
      let tempDir;
      await assert.rejects(
        () =>
          stream.projectAgentSession(
            {
              agentId: 'stream',
              sessionId,
              sessionKey,
              storePath,
            },
            {
              sessionKey,
              absPath: storePath,
              onTemp: (dir) => {
                tempDir = dir;
              },
            },
          ),
        /not valid JSON/,
      );
      assert.equal(fs.existsSync(tempDir), false);
    });

    await t.test('failed embedding leaves the previous source untouched', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:embed-fail';
      addSession(sessionId, sessionKey, [
        message('keep', 'user', 'KEEP_THIS_FACT', { timestamp: 1700000000000 }),
      ]);
      const sourceFile = path.join(stateDir, 'old-source.sqlite');
      const { DatabaseSync } = await import('node:sqlite');
      const source = new DatabaseSync(sourceFile);
      source.exec('CREATE TABLE memory_index_sources (path TEXT, source TEXT, hash TEXT)');
      source
        .prepare("INSERT INTO memory_index_sources (path, source, hash) VALUES (?, 'sessions', ?)")
        .run(`sessions/stream/${sessionId}.jsonl`, 'old-hash');
      const before = fs.readFileSync(sourceFile);
      let published = false;
      await assert.rejects(
        () =>
          stream.runStreamIndex({
            scope: { agentId: 'stream', sessionId, sessionKey, storePath, absPath: storePath },
            sessionKey,
            sessionKind: 'interactive',
            absPath: storePath,
            chunking,
            embedPage: async () => {
              throw new Error('embed failed');
            },
            publish: async () => {
              published = true;
              source.prepare("UPDATE memory_index_sources SET hash = 'new-hash'").run();
            },
          }),
        /embed failed/,
      );
      assert.equal(published, false);
      assert.deepEqual(fs.readFileSync(sourceFile), before);
      assert.equal(source.prepare('SELECT hash FROM memory_index_sources').get().hash, 'old-hash');
      source.close();
    });

    await t.test('page budget does not drop eligible text', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:pages';
      addSession(sessionId, sessionKey, [
        message('p1', 'user', `PAGE_ONE ${'north '.repeat(400)}`, { timestamp: 1700000000000 }),
        message('p2', 'user', `PAGE_TWO ${'south '.repeat(400)}`, { timestamp: 1700000001000 }),
        message('p3', 'user', `PAGE_THREE ${'east '.repeat(400)}`, { timestamp: 1700000002000 }),
      ]);
      const native = await projected(sessionId, sessionKey);
      let pages = 0;
      let publishedRows = 0;
      const result = await stream.runStreamIndex({
        scope: { agentId: 'stream', sessionId, sessionKey, storePath, absPath: storePath },
        sessionKey,
        sessionKind: 'interactive',
        absPath: storePath,
        chunking,
        pageBytes: 400,
        embedPage: async (page) => {
          pages += 1;
          let bytes = 0;
          for (const chunk of page) bytes += Buffer.byteLength(chunk.text);
          if (page.length > 1) assert.ok(bytes <= 400);
          return page.map(() => [pages]);
        },
        publish: async (replacement) => {
          publishedRows = replacement.rows;
          let seen = 0;
          // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
          for (const fragments of await batches(replacement)) seen += 1;
          assert.equal(seen, replacement.rows);
          return { beforeRevision: 1, databaseRevision: 2 };
        },
      });
      assert.equal(result.action, 'indexed');
      assert.equal(result.hash, native.hash);
      assert.equal(result.messageCount, native.messageCount);
      assert.ok(pages > 1);
      assert.equal(publishedRows, result.chunkCount);
      assert.equal(result.messageCount, 3);
    });

    await t.test('replace failure discards the stage and keeps the old source', async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const file = path.join(stateDir, 'chunks.sqlite');
      const chunks = new DatabaseSync(file);
      chunks.exec(`CREATE TABLE chunks (
        row INTEGER PRIMARY KEY,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        text TEXT NOT NULL,
        hash TEXT NOT NULL,
        origin_class TEXT NOT NULL,
        session_kind TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        embedding TEXT
      )`);
      const text = `KEEP ${'q'.repeat(20000)}`;
      chunks
        .prepare(
          "INSERT INTO chunks (row, start_line, end_line, text, hash, origin_class, session_kind, observed_at, embedding) VALUES (0, 1, 1, ?, ?, 'owner', 'interactive', 5, '[1,2]')",
        )
        .run(text, createHash('sha256').update(text).digest('hex'));
      const calls = [];
      let replaced = false;
      const publication = {
        isShadow: false,
        publicationState: () => ({
          fts: { enabled: false, available: false },
          vector: { enabled: false },
        }),
        async runPublication(operation) {
          return operation({
            async execute(command) {
              calls.push(command.type);
              if (command.type === 'stage.append') {
                const joined = new Map();
                for (const fragment of command.input.fragments) {
                  const current = joined.get(fragment.row) ?? '';
                  joined.set(fragment.row, current + fragment.json);
                  if (fragment.last) {
                    const parsed = JSON.parse(joined.get(fragment.row));
                    assert.equal(parsed.chunk.text, text);
                    assert.deepEqual(parsed.embedding, [1, 2]);
                  }
                }
              }
              if (command.type === 'source.replace') throw new Error('replace failed');
              return { ok: true };
            },
          });
        },
        async retryPublication(run, prepare) {
          if (prepare && (await prepare()) === false) return;
          const outcome = await run();
          if (outcome?.ok) {
            replaced = true;
            return outcome.value;
          }
          return outcome;
        },
      };
      await assert.rejects(
        () =>
          stream.replaceStreamedSource(
            publication,
            {
              header: {
                entry: {
                  path: 'sessions/stream/x.jsonl',
                  hash: 'sqlite:1:abc',
                  mtimeMs: 1,
                  size: 1,
                },
                model: 'fts-only',
                now: 1,
                vectorReady: false,
                source: 'sessions',
                agentId: 'stream',
                sessionId: 'x',
              },
              rows: 1,
              database: chunks,
            },
            () => {},
            async () => true,
          ),
        /replace failed/,
      );
      assert.equal(replaced, false);
      assert.equal(calls.includes('stage.start'), true);
      assert.equal(calls.includes('stage.discard'), true);
      assert.equal(calls.includes('source.replace'), true);
      chunks.close();
    });

    await t.test(
      'redaction revision change retries once and publishes the stable pass',
      async () => {
        const sessionId = randomUUID();
        const sessionKey = 'agent:stream:redact';
        addSession(sessionId, sessionKey, [
          message('red', 'user', 'REDACT_STABLE', { timestamp: 1700000000000 }),
        ]);
        let phase = 0;
        let renders = 0;
        let publishes = 0;
        const result = await stream.runStreamIndex({
          scope: { agentId: 'stream', sessionId, sessionKey, storePath, absPath: storePath },
          sessionKey,
          sessionKind: 'interactive',
          absPath: storePath,
          chunking,
          captureRedaction: () => ({
            registryRevision: phase === 0 ? 1 : 2,
            registeredSecretValues: [],
          }),
          currentRevision: () => (phase === 0 ? 1 : 2),
          createRedactor: () => (text) => text,
          onRendered: () => {
            renders += 1;
            phase = 1;
          },
          embedPage: async (page) => page.map(() => []),
          publish: async () => {
            publishes += 1;
            return { beforeRevision: 1, databaseRevision: 2 };
          },
        });
        assert.equal(renders, 2);
        assert.equal(publishes, 1);
        assert.equal(result.action, 'indexed');
      },
    );

    await t.test('cancellation removes the private spool', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:cancel';
      addSession(sessionId, sessionKey, [
        message('c', 'user', 'CANCEL_ME', { timestamp: 1700000000000 }),
      ]);
      const controller = new AbortController();
      let tempDir;
      let published = false;
      await assert.rejects(
        () =>
          stream.runStreamIndex({
            scope: { agentId: 'stream', sessionId, sessionKey, storePath, absPath: storePath },
            sessionKey,
            sessionKind: 'interactive',
            absPath: storePath,
            chunking,
            signal: controller.signal,
            onTemp: (dir) => {
              tempDir = dir;
            },
            embedPage: async (page) => {
              controller.abort();
              return page.map(() => [1]);
            },
            publish: async () => {
              published = true;
            },
          }),
        /cancelled/,
      );
      assert.equal(published, false);
      assert.equal(fs.existsSync(tempDir), false);
    });

    await t.test('400MiB transcript keeps every sentinel inside a bounded rss', async () => {
      const sessionId = randomUUID();
      const sessionKey = 'agent:stream:large';
      const now = 1_700_000_000_000;
      database.db
        .prepare(
          "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', ?)",
        )
        .run(sessionKey, sessionId, now);
      database.db
        .prepare(
          'INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(sessionId, sessionKey, now, now, now);
      const insert = database.db.prepare(
        'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
      );
      const unit = `${'abcdefghij '.repeat(180000)}`;
      let total = 0;
      let seq = 0;
      let middle = false;
      database.db.exec('BEGIN');
      try {
        while (total < TARGET_BYTES) {
          let text = unit;
          if (seq === 0) text = `AXLE_SENTINEL_EARLY ${unit}`;
          else if (!middle && total >= TARGET_BYTES / 2) {
            text = `${unit} AXLE_SENTINEL_MIDDLE`;
            middle = true;
          }
          if (total + Buffer.byteLength(text) >= TARGET_BYTES) text = `${text} AXLE_SENTINEL_LATE`;
          const record = message(`large-${seq}`, 'user', text, { timestamp: now + seq });
          const json = JSON.stringify(record);
          insert.run(sessionId, seq, json, now);
          total += Buffer.byteLength(json);
          seq += 1;
        }
        const huge = `${'h '.repeat(4 * 1024 * 1024)} AXLE_SENTINEL_HUGE`;
        insert.run(
          sessionId,
          seq,
          JSON.stringify(message('huge', 'user', huge, { timestamp: now + seq })),
          now,
        );
        seq += 1;
        database.db.exec('COMMIT');
      } catch (error) {
        try {
          database.db.exec('ROLLBACK');
        } catch {}
        throw error;
      }
      const source = database.db
        .prepare(
          'SELECT COUNT(*) AS n, COALESCE(SUM(OCTET_LENGTH(event_json)), 0) AS bytes FROM transcript_events WHERE session_id = ?',
        )
        .get(sessionId);
      assert.ok(Number(source.bytes) >= TARGET_BYTES);
      let published = 0;
      let sawEarly = false;
      let sawLate = false;
      let sawHuge = false;
      const publishedMessageLines = new Set();
      const result = await stream.runStreamIndex({
        scope: { agentId: 'stream', sessionId, sessionKey, storePath, absPath: storePath },
        sessionKey,
        sessionKind: 'interactive',
        absPath: storePath,
        chunking,
        sentinels: [
          'AXLE_SENTINEL_EARLY',
          'AXLE_SENTINEL_MIDDLE',
          'AXLE_SENTINEL_LATE',
          'AXLE_SENTINEL_HUGE',
        ],
        embedPage: async (page) => page.map(() => [1]),
        publish: async (replacement) => {
          const read = replacement.database.prepare(
            'SELECT text, start_line, end_line FROM chunks WHERE row = ?',
          );
          for (let row = 0; row < replacement.rows; row += 1) {
            const chunk = read.get(row);
            const text = chunk.text;
            for (let line = chunk.start_line; line <= chunk.end_line; line++)
              publishedMessageLines.add(line);
            if (text.includes('AXLE_SENTINEL_EARLY')) sawEarly = true;
            if (text.includes('AXLE_SENTINEL_LATE')) sawLate = true;
            if (text.includes('AXLE_SENTINEL_HUGE')) sawHuge = true;
            published += 1;
          }
          return { beforeRevision: 4, databaseRevision: 5 };
        },
      });
      assert.equal(result.action, 'indexed');
      assert.equal(result.messageCount, Number(source.n));
      assert.equal(result.sourceEvents, Number(source.n));
      assert.equal(published, result.chunkCount);
      assert.equal(publishedMessageLines.size, Number(source.n));
      assert.ok(result.chunkCount > result.messageCount);
      assert.deepEqual(result.sentinels.toSorted(), [
        'AXLE_SENTINEL_EARLY',
        'AXLE_SENTINEL_HUGE',
        'AXLE_SENTINEL_LATE',
        'AXLE_SENTINEL_MIDDLE',
      ]);
      assert.equal(sawEarly && sawLate && sawHuge, true);
      // Native process high-water mark includes allocations before collection.
      // No explicit GC runs between pages: this models the production path.
      const peakRssBytes = process.resourceUsage().maxRSS * 1024;
      assert.ok(peakRssBytes < 10 * 1024 ** 3, `peak RSS ${peakRssBytes} exceeded 10GiB`);
      console.log(
        'STREAM_INDEX_RSS_PROOF ' +
          JSON.stringify({
            source_bytes: Number(source.bytes),
            source_events: Number(source.n),
            projected_messages: result.messageCount,
            published_message_lines: publishedMessageLines.size,
            published_chunks: published,
            peak_rss_bytes: peakRssBytes,
            explicit_gc_during_index: false,
            scope: 'synthetic streamed pipeline; native publication covered separately',
          }),
      );
    });
  } finally {
    try {
      database.db.close();
    } catch {}
    try {
      closeOpenClawAgentDatabasesForTest?.();
    } catch {}
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
    if (savedNodePath === undefined) delete process.env.NODE_PATH;
    else process.env.NODE_PATH = savedNodePath;
    if (savedOpenClawDeps === undefined) delete process.env.AXLE_OPENCLAW_DEPS;
    else process.env.AXLE_OPENCLAW_DEPS = savedOpenClawDeps;
    fs.rmSync(stateDir, { recursive: true, force: true });
    loaded.cleanup();
  }
});

async function batches(replacement) {
  const rows = [];
  const read = replacement.database.prepare(
    'SELECT start_line, end_line, text, hash, origin_class, session_kind, observed_at, embedding FROM chunks WHERE row = ?',
  );
  for (let row = 0; row < replacement.rows; row += 1) {
    const record = read.get(row);
    rows.push({ row, text: record.text });
  }
  return rows;
}
