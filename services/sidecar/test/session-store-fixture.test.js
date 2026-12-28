// Session-store schema fixture at the pinned OpenClaw 2026.10.35 versions: seat store 27,
// gateway-wide store 22. The fixture holds the table definitions the pinned package creates and
// synthetic rows only. fixtures/README.md records how it is generated.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'session-store-2026.10.35.json'), 'utf8'),
);

const SEAT_MAIN = 'runtime/agents/main/agent/openclaw-agent.sqlite';
const SEAT_SPECIALIST = 'runtime/agents/specialist/agent/openclaw-agent.sqlite';
const GATEWAY = 'runtime/state/openclaw.sqlite';

// sha256 of schemaDigest() for each committed store schema. A regeneration or a hand edit that
// changes a stored definition fails here; update a value only with a reviewed schema change.
const SCHEMA_SHA256 = {
  seat: '50ef6761b6d0c0813fb3a5b4e938bf065943560c0692f4dd77e4b6f113656e5f',
  gateway: 'afca392c02995532fd918975bf910bd641cc05bd9e5d5afb5ddeb1ce3c563660',
};

// The older fixture lives outside services/sidecar. The image test mounts only this package, so
// the file is out of reach there. A repository checkout is recognized by its own layout: this
// directory is <root>/services/sidecar/test and <root> holds the Makefile.
const repoRoot = resolve(here, '..', '..', '..');
const inRepository =
  resolve(repoRoot, 'services', 'sidecar', 'test') === here &&
  existsSync(join(repoRoot, 'Makefile'));

const { seat, gateway } = fixture.stores;
const runs = Object.fromEntries(fixture.coverage.runs.map((run) => [run.name, run]));
const runsOfKind = (kind) => fixture.coverage.runs.filter((run) => run.kind === kind);

function masterEntry(schema, type, name) {
  return schema.master.find((entry) => entry.type === type && entry.name === name);
}

// Canonical form of one store schema: the user_version, every sqlite_master entry in creation
// order as [type, name, tbl_name, sql], and the shadow table names.
function schemaDigest(store) {
  const canonical = JSON.stringify({
    userVersion: store.userVersion,
    master: store.schema.master.map((entry) => [entry.type, entry.name, entry.tbl_name, entry.sql]),
    shadowTables: store.schema.shadowTables,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function decodeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  assert.equal(typeof value.$base64, 'string', 'a stored object value is a {"$base64"} BLOB');
  return Buffer.from(value.$base64, 'base64');
}

// Builds one store from the fixture: stored DDL, then user_version, then stored rows.
function materialize(dir, name, store, rows) {
  const path = join(dir, name);
  const db = new DatabaseSync(path);
  try {
    // Outside the transaction: the pragma is a no-op inside one.
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('BEGIN;');
    for (const entry of store.schema.master) {
      // SQLite creates these itself: an autoindex has no SQL, sqlite_sequence follows AUTOINCREMENT,
      // and CREATE VIRTUAL TABLE creates its own shadow tables.
      if (
        entry.sql === null ||
        entry.name.startsWith('sqlite_') ||
        store.schema.shadowTables.includes(entry.name)
      ) {
        continue;
      }
      db.exec(entry.sql);
    }
    db.exec(`PRAGMA user_version = ${Number(store.userVersion)};`);
    for (const [table, tableRows] of Object.entries(rows)) {
      for (const row of tableRows) {
        const columns = Object.keys(row);
        db.prepare(
          `INSERT INTO "${table}" (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        ).run(...columns.map((column) => decodeValue(row[column])));
      }
    }
    db.exec('COMMIT;');
  } finally {
    db.close();
  }
  // Read back the way the later reader opens a store.
  const readOnly = new DatabaseSync(path, { readOnly: true });
  readOnly.exec('PRAGMA query_only = ON;');
  return readOnly;
}

function readMaster(db) {
  return db
    .prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid')
    .all()
    .map((row) => ({ ...row }));
}

function readEvents(db, sessionId) {
  return db
    .prepare(
      'SELECT seq, event_json, event_zstd, event_utf8_bytes, created_at FROM transcript_events WHERE session_id = ? ORDER BY seq',
    )
    .all(sessionId)
    .map((row) => {
      const compressed = row.event_json === null;
      const text = compressed
        ? zlib
            .zstdDecompressSync(row.event_zstd, { maxOutputLength: row.event_utf8_bytes })
            .toString('utf8')
        : row.event_json;
      assert.equal(Buffer.byteLength(text, 'utf8'), row.event_utf8_bytes);
      return { seq: row.seq, compressed, createdAt: row.created_at, event: JSON.parse(text) };
    });
}

function readIdempotencyKeys(db, sessionId) {
  return db
    .prepare(
      'SELECT message_idempotency_key AS key FROM transcript_event_identities WHERE session_id = ? AND message_idempotency_key IS NOT NULL ORDER BY seq',
    )
    .all(sessionId)
    .map((row) => row.key);
}

// The numbers a later reader returns for one session, summed from stored events only.
function summarize(events) {
  const summary = {
    modelCalls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costTotal: 0,
    firstCallInputTokens: null,
    stopReasons: {},
    tools: {},
    startedAt: events[0].createdAt,
    endedAt: events.at(-1).createdAt,
    compressedRows: events.filter((entry) => entry.compressed).length,
  };
  for (const { event } of events) {
    const { message } = event;
    if (message.role === 'assistant') {
      summary.modelCalls += 1;
      summary.inputTokens += message.usage.input;
      summary.cacheReadTokens += message.usage.cacheRead;
      summary.cacheWriteTokens += message.usage.cacheWrite;
      summary.outputTokens += message.usage.output;
      summary.costTotal = Math.round((summary.costTotal + message.usage.cost.total) * 1e6) / 1e6;
      summary.firstCallInputTokens ??= message.usage.input;
      summary.stopReasons[message.stopReason] = (summary.stopReasons[message.stopReason] ?? 0) + 1;
      for (const part of message.content) {
        if (part.type !== 'toolCall') continue;
        summary.tools[part.name] ??= { calls: 0, errors: 0 };
        summary.tools[part.name].calls += 1;
      }
    }
    if (message.role === 'toolResult' && message.isError)
      summary.tools[message.toolName].errors += 1;
  }
  return summary;
}

function openStores(t) {
  const dir = mkdtempSync(join(tmpdir(), 'session-store-fixture-'));
  const open = [];
  t.after(() => {
    for (const db of open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const build = (name, store, path) => {
    const db = materialize(dir, name, store, store.databases[path].rows);
    open.push(db);
    return db;
  };
  return {
    [SEAT_MAIN]: build('main.sqlite', seat, SEAT_MAIN),
    [SEAT_SPECIALIST]: build('specialist.sqlite', seat, SEAT_SPECIALIST),
    [GATEWAY]: build('state.sqlite', gateway, GATEWAY),
  };
}

test('fixture pins OpenClaw 2026.10.35 at seat store 27 and gateway-wide store 22', () => {
  assert.equal(fixture.openclawVersion, '2026.10.35');
  assert.equal(fixture.synthetic, true);
  assert.equal(seat.userVersion, 27);
  assert.equal(gateway.userVersion, 22);
  assert.equal(seat.pathPattern, 'runtime/agents/<seat>/agent/openclaw-agent.sqlite');
  assert.deepEqual(Object.keys(seat.databases), [SEAT_MAIN, SEAT_SPECIALIST]);
  assert.deepEqual(Object.keys(gateway.databases), [GATEWAY]);
});

test('committed store schemas match their pinned sha256', () => {
  assert.equal(schemaDigest(seat), SCHEMA_SHA256.seat, 'seat store schema changed');
  assert.equal(schemaDigest(gateway), SCHEMA_SHA256.gateway, 'gateway-wide store schema changed');
});

test('seat store defines transcript_events.event_zstd and session_entry_snapshots', () => {
  const transcriptEvents = masterEntry(seat.schema, 'table', 'transcript_events');
  assert.ok(transcriptEvents, 'transcript_events is defined');
  assert.match(transcriptEvents.sql, /^\s*event_zstd BLOB,$/m);
  const snapshots = masterEntry(seat.schema, 'table', 'session_entry_snapshots');
  assert.ok(snapshots, 'session_entry_snapshots is defined');
  assert.match(snapshots.sql, /^CREATE TABLE session_entry_snapshots \(/);
  // The gateway-wide store is a different schema, not a copy of the seat store.
  assert.equal(masterEntry(gateway.schema, 'table', 'transcript_events'), undefined);
  assert.ok(masterEntry(gateway.schema, 'table', 'config_machine_state'));
});

test('synthetic coverage: one direct run, one hand-off pair, one compressed row, one run with no id', () => {
  assert.equal(fixture.coverage.runs.length, 4);
  assert.equal(runsOfKind('direct').length, 1);
  assert.equal(runsOfKind('handoff-main').length, 1);
  assert.equal(runsOfKind('handoff-specialist').length, 1);
  assert.equal(runsOfKind('unjoined').length, 1);

  const { handoff, unjoined } = fixture.coverage;
  assert.equal(runs[handoff.main].seat, 'main');
  assert.equal(runs[handoff.specialist].seat, 'specialist');
  assert.equal(runs[handoff.specialist].runId, `delegate-${handoff.toolCallId}`);
  assert.equal(handoff.joinKey.value, `${runs[handoff.specialist].runId}:user`);
  assert.equal(runs[unjoined.run].runId, null);
  assert.equal(unjoined.joinKey, null);

  const stored = Object.values(seat.databases).flatMap(
    (database) => database.rows.transcript_events,
  );
  const compressed = stored.filter((row) => row.event_zstd !== null);
  // Every stored row's session is named by a run in the same store, so no row escapes the
  // per-run checks. A run may store no rows, and two runs may share a session id.
  for (const [path, database] of Object.entries(seat.databases)) {
    for (const row of database.rows.transcript_events) {
      assert.ok(
        fixture.coverage.runs.some((run) => run.store === path && run.sessionId === row.session_id),
        `${path} stores session ${row.session_id}, which no coverage run in that store names`,
      );
    }
  }
  assert.equal(compressed.length, 1);
  assert.equal(compressed[0].event_json, null);
  assert.equal(typeof compressed[0].event_zstd.$base64, 'string');
  assert.equal(
    fixture.coverage.runs.reduce((sum, run) => sum + run.expected.compressedRows, 0),
    1,
  );
});

test('fixture materializes into SQLite at user_version 27 and 22 with the stored definitions', (t) => {
  const stores = openStores(t);
  for (const [path, store] of [
    [SEAT_MAIN, seat],
    [SEAT_SPECIALIST, seat],
    [GATEWAY, gateway],
  ]) {
    const db = stores[path];
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, store.userVersion, path);
    // Replaying the stored DDL reproduces the stored sqlite_master, shadow tables and autoindexes included.
    assert.deepEqual(readMaster(db), store.schema.master, path);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [], path);
    for (const [table, rows] of Object.entries(store.databases[path].rows)) {
      assert.equal(
        db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n,
        rows.length,
        `${path} ${table}`,
      );
    }
  }
  const columns = stores[SEAT_MAIN]
    .prepare("SELECT name FROM pragma_table_info('transcript_events')")
    .all();
  assert.ok(columns.some((column) => column.name === 'event_zstd'));
  assert.equal(
    stores[SEAT_MAIN].prepare('SELECT count(*) AS n FROM session_entry_snapshots').get().n,
    0,
  );
  assert.equal(
    stores[SEAT_MAIN].prepare('SELECT schema_version FROM schema_meta').get().schema_version,
    27,
  );
  assert.equal(
    stores[GATEWAY].prepare('SELECT schema_version FROM schema_meta').get().schema_version,
    22,
  );
});

test('compressed row round-trips through zstd and every run sums to its recorded numbers', (t) => {
  const stores = openStores(t);
  let compressedRows = 0;
  for (const run of fixture.coverage.runs) {
    const events = readEvents(stores[run.store], run.sessionId);
    assert.deepEqual(summarize(events), run.expected, run.name);
    for (const { compressed, event } of events) {
      if (compressed) compressedRows += 1;
      // Stored text is placeholder text only.
      for (const part of event.message.content) {
        if (part.type === 'text') assert.match(part.text, /^synthetic /);
      }
    }
  }
  assert.equal(compressedRows, 1);

  const specialist = runs[fixture.coverage.handoff.specialist];
  const compressed = readEvents(stores[specialist.store], specialist.sessionId).find(
    (entry) => entry.compressed,
  );
  assert.equal(compressed.event.message.role, 'assistant');
  assert.equal(compressed.event.message.usage.input, specialist.expected.inputTokens);
  assert.equal(compressed.event.message.usage.cost.total, specialist.expected.costTotal);
  // The same bytes compress back to a blob the stored row decodes to.
  const row = stores[specialist.store]
    .prepare(
      'SELECT event_zstd, event_utf8_bytes FROM transcript_events WHERE session_id = ? AND seq = ?',
    )
    .get(specialist.sessionId, compressed.seq);
  const raw = zlib.zstdDecompressSync(row.event_zstd);
  assert.equal(raw.byteLength, row.event_utf8_bytes);
  assert.ok(row.event_zstd.byteLength < raw.byteLength);
  assert.deepEqual(zlib.zstdDecompressSync(zlib.zstdCompressSync(raw)), raw);
});

test('hand-off pair joins on a stored id and the unjoined run stores none', (t) => {
  const stores = openStores(t);
  const { handoff, unjoined } = fixture.coverage;
  const main = runs[handoff.main];
  const specialist = runs[handoff.specialist];
  const orphan = runs[unjoined.run];

  // Every run with an id stores it as "<runId>:user" on its user turn.
  for (const run of fixture.coverage.runs) {
    assert.deepEqual(
      readIdempotencyKeys(stores[run.store], run.sessionId),
      run.runId === null ? [] : [`${run.runId}:user`],
      run.name,
    );
  }

  // Main side: the tool call id in the main run's stored assistant message.
  const mainEvents = readEvents(stores[main.store], main.sessionId);
  const calls = mainEvents
    .flatMap(({ event }) => (event.message.role === 'assistant' ? event.message.content : []))
    .filter((part) => part.type === 'toolCall');
  assert.deepEqual(
    calls.map((call) => call.id),
    [handoff.toolCallId],
  );
  // Specialist side: the user turn keyed "delegate-<toolCallId>:user" in the specialist seat store.
  const joined = stores[specialist.store]
    .prepare(`SELECT session_id FROM ${handoff.joinKey.table} WHERE ${handoff.joinKey.column} = ?`)
    .all(`delegate-${calls[0].id}:user`);
  assert.deepEqual(
    joined.map((row) => row.session_id),
    [specialist.sessionId],
  );

  // The unjoined run stores no idempotency key and no provenance run id.
  const orphanEvents = readEvents(stores[orphan.store], orphan.sessionId);
  const orphanUser = orphanEvents.find(({ event }) => event.message.role === 'user').event.message;
  assert.equal(orphanUser.provenance.kind, 'inter_session');
  assert.equal('runId' in orphanUser.provenance, false);
  assert.equal(
    stores[orphan.store]
      .prepare(
        `SELECT count(*) AS n FROM ${handoff.joinKey.table} WHERE ${handoff.joinKey.column} LIKE 'delegate-%'`,
      )
      .get().n,
    1,
  );
  // Its timestamps sit inside the hand-off main run, so a join by time would be wrong and tempting.
  assert.ok(orphan.expected.startedAt > main.expected.startedAt);
  assert.ok(orphan.expected.endedAt < main.expected.endedAt);
  assert.ok(orphan.expected.modelCalls > 0, 'an unjoined run still carries its own numbers');
});

// Skipped only when this package stands alone. In a repository checkout a missing file fails.
const olderFixtureSkip = inRepository
  ? false
  : 'services/sidecar is not inside a repository checkout';

test('the older migrate fixture is still the 21/17 schema', { skip: olderFixtureSkip }, () => {
  const older = JSON.parse(
    readFileSync(
      join(repoRoot, 'tools', 'migrate', 'tests', 'fixtures', 'live-schema-ddl.json'),
      'utf8',
    ),
  );
  assert.equal(older[SEAT_MAIN].user_version.user_version, 21);
  assert.equal(older[GATEWAY].user_version.user_version, 17);
});
