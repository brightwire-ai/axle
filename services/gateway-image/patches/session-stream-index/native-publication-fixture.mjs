/**
 * Isolated OpenClaw dist and synthetic session store for the native
 * publication test. Does not write the pristine dist or HOME.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const DIST_CANDIDATES = [
  process.env.OPENCLAW_DIST_PRISTINE,
  '/tmp/openclaw-2026.10.35/dist',
  process.env.OPENCLAW_DIST,
].filter(Boolean);
const PATCH = path.join(path.dirname(new URL(import.meta.url).pathname), 'patch.py');

export function existingDist(file) {
  return DIST_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, file)));
}

export function findDistChunkExport(dist, prefix, symbolName) {
  const candidates = fs
    .readdirSync(dist)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.mjs'))
    .sort();
  for (const file of candidates) {
    const src = fs.readFileSync(path.join(dist, file), 'utf8');
    for (const match of src.matchAll(/export\s*\{([^}]+)\}/g)) {
      for (const part of match[1].split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const asMatch = trimmed.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
        if (asMatch) {
          if (asMatch[1] === symbolName || asMatch[2] === symbolName) {
            return { file, exportName: asMatch[2] };
          }
        } else if (trimmed === symbolName) {
          return { file, exportName: symbolName };
        }
      }
    }
  }
  throw new Error(`Could not find export ${symbolName} in ${prefix}*.mjs under ${dist}`);
}

export async function importDistExport(dist, prefix, symbolName) {
  const { file, exportName } = findDistChunkExport(dist, prefix, symbolName);
  const mod = await import(pathToFileURL(path.join(dist, file)).href);
  if (!(exportName in mod)) {
    throw new Error(`Export ${exportName} (${symbolName}) missing from ${file}`);
  }
  return mod[exportName];
}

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

export function applyPatch(dist) {
  const root = path.dirname(dist);
  const result = spawnSync('python3', [PATCH, '--dist', dist, '--root', root, '--mode', 'apply'], {
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'patch apply failed');
}

export function packageManifest(dist = existingDist('extensions/memory-core/manager-runtime.js')) {
  if (!dist)
    throw new Error('OpenClaw dist not found. Set OPENCLAW_DIST_PRISTINE to the pinned dist.');
  return JSON.parse(fs.readFileSync(path.join(path.dirname(dist), 'package.json'), 'utf8'));
}

export function openClawDepsDir(dist) {
  const manifest = packageManifest(dist);
  return path.join(os.tmpdir(), `axle-openclaw-deps-${manifest.version || 'current'}`);
}

function dependencyInstalled(dep) {
  const parts = dep.split('/');
  const dir = parts[0].startsWith('@')
    ? path.join(process.env.AXLE_OPENCLAW_DEPS, 'node_modules', parts[0], parts[1])
    : path.join(process.env.AXLE_OPENCLAW_DEPS, 'node_modules', dep);
  return fs.existsSync(dir);
}

export function ensureOpenClawDeps(dist) {
  const manifest = packageManifest(dist);
  const packages = Object.keys(manifest.dependencies ?? {});
  if (packages.every(dependencyInstalled)) return;
  const specs = packages.map((dep) => {
    const version = manifest.dependencies?.[dep];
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
    { encoding: 'utf8' },
  );
  if (result.status !== 0)
    throw new Error(
      result.stderr || result.stdout || 'npm install of OpenClaw test dependencies failed',
    );
}

export function preparePrivateDist() {
  const pristine = existingDist('extensions/memory-core/manager-runtime.js');
  if (!pristine)
    throw new Error('OpenClaw dist not found. Set OPENCLAW_DIST_PRISTINE to the pinned dist.');
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-native-pub-dist-'));
  linkDist(pristine, dest);
  const managerRuntime = path.join(dest, 'extensions/memory-core/manager-runtime.js');
  if (fs.lstatSync(managerRuntime).isSymbolicLink())
    throw new Error(`refusing to patch symlinked manager-runtime.js at ${managerRuntime}`);
  if (
    fs.realpathSync(managerRuntime) ===
    fs.realpathSync(path.join(pristine, 'extensions/memory-core/manager-runtime.js'))
  )
    throw new Error('private manager-runtime.js resolves to the pristine dist');
  applyPatch(dest);
  return dest;
}

export function message(id, role, content, extra = {}) {
  const timestamp = extra.timestamp ?? 1700000000000;
  return {
    type: 'message',
    id,
    timestamp,
    message: {
      role,
      content,
      timestamp,
      ...(extra.message ?? {}),
    },
  };
}

export const SESSION_UPDATED_AT = 1700000000000;

export function withWritableDb(dbOrPath, fn) {
  if (typeof dbOrPath !== 'string') return fn(dbOrPath);
  const db = new DatabaseSync(dbOrPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return fn(db);
  } finally {
    db.close();
  }
}

export function isEmptyEmbedding(value) {
  return value === '[]' || (value instanceof Uint8Array && value.byteLength === 0);
}

export async function recordSessionTombstones(dist, params) {
  const openOpenClawAgentSqliteWorkerStoreV2 = await importDistExport(
    dist,
    'openclaw-agent-worker-store-',
    'openOpenClawAgentSqliteWorkerStoreV2',
  );
  const captureMemoryAgentDatabaseOptions = await importDistExport(
    dist,
    'memory-agent-database-',
    'captureMemoryAgentDatabaseOptions',
  );
  const resolveRuntimeWorkerUrl = await importDistExport(
    dist,
    'runtime-worker-url-',
    'resolveRuntimeWorkerUrl',
  );
  const { memoryCpuProcessEntrypoints } = await import(
    pathToFileURL(path.join(dist, 'extensions/memory-core/manager-cpu-entrypoints.js')).href
  );
  const worker = await openOpenClawAgentSqliteWorkerStoreV2(
    captureMemoryAgentDatabaseOptions(params.agentId),
    { version: 2, assertCurrent: () => {} },
    {
      moduleUrl: resolveRuntimeWorkerUrl(memoryCpuProcessEntrypoints.entryOrigins),
      input: { kind: 'forget', prepareTombstones: true },
    },
  );
  try {
    await worker.prepare();
    const marked = await worker.run(
      (scope) =>
        scope.execute({
          type: 'forget.mark',
          input: {
            agentId: params.agentId,
            sessionIds: params.sessionIds,
            reason: params.reason,
            entryKeys: [],
            identity: '[]',
          },
        }),
      () => {},
    );
    if (!marked?.current)
      throw new Error('Memory forget lineage mismatch while recording tombstones');
    return params.sessionIds.length;
  } finally {
    await worker.close();
  }
}

export function insertSession(dbOrPath, sessionId, sessionKey, records) {
  return withWritableDb(dbOrPath, (db) => {
    const now = SESSION_UPDATED_AT;
    const entry = JSON.stringify({ sessionId, updatedAt: now });
    db.prepare(
      'INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)',
    ).run(sessionKey, sessionId, entry, now);
    db.prepare('UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ?').run(sessionKey);
    db.prepare(
      'INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(sessionId, sessionKey, now, now, now);
    const insert = db.prepare(
      'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
    );
    db.exec('BEGIN');
    try {
      // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
      records.forEach((record, seq) => insert.run(sessionId, seq, JSON.stringify(record), now));
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  });
}

export function insertRetainedSibling(dbOrPath, sessionId, sessionKey, records) {
  return withWritableDb(dbOrPath, (db) => {
    const now = SESSION_UPDATED_AT;
    const current = db
      .prepare('SELECT current_session_id FROM session_nodes WHERE session_key = ?')
      .get(sessionKey);
    if (current?.current_session_id === sessionId)
      throw new Error(`retained sibling ${sessionId} is the active window`);
    const foreignKeys = db.prepare('PRAGMA foreign_keys').get();
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.prepare(
        'INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at, session_entry_provenance, acp_owned) VALUES (?, ?, ?, ?, ?, 1, 0)',
      ).run(sessionId, sessionKey, now, now, now);
      const insert = db.prepare(
        'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
      );
      // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
      records.forEach((record, seq) => insert.run(sessionId, seq, JSON.stringify(record), now));
    } finally {
      db.exec(`PRAGMA foreign_keys = ${foreignKeys?.foreign_keys ? 'ON' : 'OFF'}`);
    }
  });
}

export function insertRetainedSession(dbOrPath, sessionId, sessionKey, records) {
  return withWritableDb(dbOrPath, (db) => {
    const now = SESSION_UPDATED_AT;
    const bound = db
      .prepare(
        'SELECT COUNT(*) AS n FROM session_nodes WHERE session_key = ? OR current_session_id = ?',
      )
      .get(sessionKey, sessionId);
    if (bound.n !== 0)
      throw new Error(`retained fixture ${sessionKey} already has a session_nodes row`);
    const foreignKeys = db.prepare('PRAGMA foreign_keys').get();
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.prepare(
        'INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at, session_entry_provenance, acp_owned) VALUES (?, ?, ?, ?, ?, 1, 0)',
      ).run(sessionId, sessionKey, now, now, now);
      const insert = db.prepare(
        'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
      );
      // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
      records.forEach((record, seq) => insert.run(sessionId, seq, JSON.stringify(record), now));
    } finally {
      db.exec(`PRAGMA foreign_keys = ${foreignKeys?.foreign_keys ? 'ON' : 'OFF'}`);
    }
    const stillUnbound = db
      .prepare(
        'SELECT COUNT(*) AS n FROM session_nodes WHERE session_key = ? OR current_session_id = ?',
      )
      .get(sessionKey, sessionId);
    if (stillUnbound.n !== 0)
      throw new Error(`retained fixture ${sessionKey} gained a session_nodes row`);
  });
}

export function memoryOnlySearchConfig(workspaceDir) {
  return {
    agents: {
      defaults: { workspace: workspaceDir },
      list: [{ id: 'pub', workspace: workspaceDir }],
    },
    session: { dmScope: 'per-channel-peer' },
    memory: {
      search: {
        enabled: true,
        provider: 'none',
        rememberAcrossConversations: false,
        sources: ['memory'],
        experimental: { sessionMemory: false },
        store: { vector: { enabled: false } },
      },
    },
  };
}

export function searchConfig(workspaceDir) {
  return {
    agents: {
      defaults: { workspace: workspaceDir },
      list: [{ id: 'pub', workspace: workspaceDir }],
    },
    session: { dmScope: 'per-channel-peer' },
    memory: {
      search: {
        enabled: true,
        provider: 'none',
        rememberAcrossConversations: false,
        sources: ['sessions'],
        experimental: { sessionMemory: true },
        store: { vector: { enabled: false } },
      },
    },
  };
}
