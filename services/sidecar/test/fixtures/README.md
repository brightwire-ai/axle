# Sidecar test fixtures

## session-store-2026.10.35.json

This fixture describes the two SQLite stores of the pinned OpenClaw 2026.10.35 package. `test/session-store-fixture.test.js` reads it.

| Store | Path | `PRAGMA user_version` |
| --- | --- | --- |
| Seat store | `runtime/agents/<seat>/agent/openclaw-agent.sqlite` | 27 |
| Gateway-wide store | `runtime/state/openclaw.sqlite` | 22 |

It is not `tools/migrate/tests/fixtures/live-schema-ddl.json`. That file is the older schema, at 21 and 17.

The test asserts that the older file is still at 21 and 17 when it runs in a repository checkout. A missing older file fails the test there. The image test mounts only `services/sidecar`, so that one test is skipped there.

### Schema hash

The test pins a sha256 for each store schema in `SCHEMA_SHA256`. The hashed text is the JSON of `userVersion`, every `sqlite_master` entry in creation order as `[type, name, tbl_name, sql]`, and `shadowTables`. An edit to a stored definition fails the test, and so does a regeneration that produces a different schema.

The hash covers the committed schema. It is not a hash of the OpenClaw package, which is not in this repository. The generation command checks only `package.json.version`. After a regeneration, a hash mismatch means the package directory is not the one this fixture came from, or the pin moved. Change a pinned hash only together with a reviewed schema change.

### What it holds

- `stores.seat.schema` and `stores.gateway.schema` are a dump of `sqlite_master` from a fresh database of each store: every table, index, and trigger, in creation order. Neither schema defines a view. Nothing is edited by hand.
- `schema.shadowTables` lists the tables an FTS5 virtual table creates for itself. To rebuild a store, run each `sql` in order and skip a null `sql`, a name that starts with `sqlite_`, and a shadow table.
- Both seats share one schema. It is stored once. `stores.seat.databases` keys each seat's rows by store path.
- `coverage` names the synthetic runs and the numbers a reader sums for each run.

### Rows are synthetic

Every row is invented. No row comes from a deployment. Text inside a stored event is a placeholder such as `synthetic user turn`.

| Run | Seat | Stored id |
| --- | --- | --- |
| `direct` | main | `<runId>:user` |
| `handoff-main` | main | `<runId>:user`, and the tool call id in its assistant message |
| `handoff-specialist` | specialist | `delegate-<toolCallId>:user` |
| `unjoined` | specialist | none |

- The stored id is `transcript_event_identities.message_idempotency_key` on the user turn.
- The hand-off pair joins on `delegate-<toolCallId>`. The tool call id is in the main run's stored assistant message.
- The `unjoined` run has timestamps inside the `handoff-main` run. It stores no id, and its `message.provenance` has no `runId`. A reader reports it unjoined and does not join it by timestamp.
- No row stores `message.provenance.runId`. A reader test for that join adds its own row.

### Encoding

- A BLOB is the JSON object `{"$base64": "<bytes>"}`.
- One row stores its event in `transcript_events.event_zstd`: the assistant turn of `handoff-specialist`. The blob is zstd of the UTF-8 event JSON at level 1 with the checksum on, which is how the package writes it. `event_utf8_bytes` is the decoded length.
- `navigation_json` on that row is the smallest object the table `CHECK` accepts. It is not the projection the package computes.
- `schema_meta` holds the row the package writes after it creates a store, with a fixed timestamp. `session_key_contract` and `memory_index_state` hold the rows the schema SQL inserts.

### Generation

The command runs offline on Node 24 or later. `OPENCLAW_PACKAGE_DIR` is the directory of the extracted pinned OpenClaw 2026.10.35 package, the one that holds `package.json` and `dist/`. Run it from the repository root. It reads the package and writes only the fixture.

How each store is created follows the package:

- Seat store: run `OPENCLAW_AGENT_SCHEMA_SQL`, then `PRAGMA user_version = 27`. This is the empty-database branch of `ensureAgentSchema`.
- Gateway-wide store: create `config_machine_state`, run `OPENCLAW_STATE_SCHEMA_SQL` without the first-use tables and indexes, then `PRAGMA user_version = 22`. The package creates a first-use table when a feature first needs it, so a fresh store does not have it. The package's dependencies are not installed, so the script reads this SQL from the module text and does not run the module.

The zstd bytes can differ between Node builds. The decoded event does not.

```sh
node --input-type=module - "$OPENCLAW_PACKAGE_DIR" > services/sidecar/test/fixtures/session-store-2026.10.35.json <<'EOF'
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';

const PIN = '2026.10.35';
const AGENT_VERSION = 27;
const STATE_VERSION = 22;
const pkg = process.argv[2];
if (!pkg) throw new Error('usage: <package dir>');
const dist = join(pkg, 'dist');
const text = (name) => readFileSync(join(dist, name), 'utf8');
const need = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

need(JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version === PIN, 'package is not the pin');

// Seat store. A fresh database gets OPENCLAW_AGENT_SCHEMA_SQL, then PRAGMA user_version (ensureAgentSchema).
const agentSql = (await import(pathToFileURL(join(dist, 'openclaw-agent-schema-BKBD8edk.mjs')).href)).t;
need(
  text('openclaw-agent-db-schema-DvaD8uhm.mjs').includes(
    `function ensureAgentSchema(db, agentId, pathname, targetVersion = ${AGENT_VERSION},`,
  ),
  'agent schema version is not 27',
);

// Gateway-wide store. The modules that hold the SQL import packages that are not installed, so the
// string literals are read from the module text and never executed. A fresh database gets
// config_machine_state, then OPENCLAW_STATE_SCHEMA_SQL without the first-use tables and indexes
// (getOpenClawStateRuntimeSchema with includeVersionLazyAdditiveTables), then PRAGMA user_version
// (writeCurrentStateSchemaMetadata).
const contract = await import(pathToFileURL(join(dist, 'openclaw-state-db-contract-QlwTsE6j.mjs')).href);
need(contract.c === STATE_VERSION, 'state schema version is not 22');
const literal = text('sqlite-database-admission-BT6N1maH.mjs').match(/^const OPENCLAW_STATE_SCHEMA_SQL = (".*");$/m);
need(literal, 'OPENCLAW_STATE_SCHEMA_SQL not found');
let stateSql = JSON.parse(literal[1]);
const machine = text('openclaw-state-db-fast-path-BKNwArIp.mjs').match(
  /function createStateConfigMachineTable\(db\) \{\n\tdb\.exec\(`([^`]+)`\);\n\}/,
);
need(machine, 'createStateConfigMachineTable not found');
for (const table of contract.r) {
  const start = stateSql.indexOf(`CREATE TABLE IF NOT EXISTS ${table} (`);
  const end = stateSql.indexOf('\n) STRICT;', start);
  need(start >= 0 && end >= start, `first-use table ${table} not found`);
  stateSql = stateSql.slice(0, start) + stateSql.slice(end + '\n) STRICT;'.length);
}
for (const index of contract.n) {
  const plain = stateSql.indexOf(`CREATE INDEX IF NOT EXISTS ${index}`);
  const start = plain >= 0 ? plain : stateSql.indexOf(`CREATE UNIQUE INDEX IF NOT EXISTS ${index}`);
  const end = start >= 0 ? stateSql.indexOf(';', start) : -1;
  need(start >= 0 && end >= 0, `first-use index ${index} not found`);
  stateSql = stateSql.slice(0, start) + stateSql.slice(end + 1);
}

function dumpSchema(db) {
  return {
    master: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid').all().map((r) => ({ ...r })),
    shadowTables: db
      .prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow' ORDER BY name")
      .all()
      .map((r) => r.name),
  };
}
function createSeat() {
  const db = new DatabaseSync(':memory:');
  db.exec(agentSql);
  db.exec(`PRAGMA user_version = ${AGENT_VERSION};`);
  return db;
}
function createState() {
  const db = new DatabaseSync(':memory:');
  db.exec(machine[1]);
  db.exec(stateSql);
  db.exec(`PRAGMA user_version = ${STATE_VERSION};`);
  return db;
}
function insert(db, table, row) {
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
    ...cols.map((c) => row[c]),
  );
}
// Every non-empty ordinary table, in schema order. A BLOB is written as {"$base64": "..."}.
function dumpRows(db, schema) {
  const rows = {};
  for (const { type, name, sql } of schema.master) {
    if (type !== 'table' || schema.shadowTables.includes(name) || sql.startsWith('CREATE VIRTUAL TABLE')) continue;
    const order = / WITHOUT ROWID$/.test(sql) ? '' : ' ORDER BY rowid';
    const all = db.prepare(`SELECT * FROM "${name}"${order}`).all();
    if (all.length === 0) continue;
    rows[name] = all.map((r) =>
      Object.fromEntries(
        Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? { $base64: Buffer.from(v).toString('base64') } : v]),
      ),
    );
  }
  return rows;
}

// Synthetic rows. Every id, key, name, number, and text below is invented.
const T0 = Date.UTC(2026, 0, 1);
const PROVIDER = 'synthetic-provider';
const MODEL = 'synthetic-model';
const usage = (input, cacheRead, cacheWrite, output, total) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
});
const userMsg = (extra = {}) => ({ role: 'user', content: [{ type: 'text', text: 'synthetic user turn' }], ...extra });
const assistantMsg = (content, stopReason, use) => ({
  role: 'assistant',
  content,
  api: 'synthetic-api',
  provider: PROVIDER,
  model: MODEL,
  usage: use,
  stopReason,
});
const textPart = (t = 'synthetic assistant turn') => ({ type: 'text', text: t });
const callPart = (id, name) => ({ type: 'toolCall', id, name, arguments: { note: 'synthetic tool arguments' } });
const resultMsg = (toolCallId, toolName, isError) => ({
  role: 'toolResult',
  toolCallId,
  toolName,
  content: [{ type: 'text', text: 'synthetic tool result' }],
  isError,
});
const HANDOFF_CALL = 'call_synthetic_handoff_0001';
const LOOKUP_CALL = 'call_synthetic_lookup_0001';
const longText = Array(64).fill('synthetic assistant turn').join(' ');

const runs = [
  {
    name: 'direct',
    kind: 'direct',
    seat: 'main',
    sessionKey: 'agent:main:synthetic-direct',
    sessionId: 'synthetic-session-direct',
    runId: 'synthetic-run-direct-0001',
    start: T0 + 60_000,
    messages: [
      userMsg(),
      assistantMsg([textPart(), callPart(LOOKUP_CALL, 'synthetic_lookup')], 'toolUse', usage(120, 0, 40, 30, 0.0021)),
      resultMsg(LOOKUP_CALL, 'synthetic_lookup', true),
      assistantMsg([textPart()], 'stop', usage(15, 160, 0, 25, 0.0009)),
    ],
  },
  {
    name: 'handoff-main',
    kind: 'handoff-main',
    seat: 'main',
    sessionKey: 'agent:main:synthetic-handoff',
    sessionId: 'synthetic-session-handoff-main',
    runId: 'synthetic-run-handoff-0001',
    start: T0 + 600_000,
    messages: [
      userMsg(),
      assistantMsg([textPart(), callPart(HANDOFF_CALL, 'delegate_to_specialist')], 'toolUse', usage(200, 0, 50, 20, 0.0032)),
      resultMsg(HANDOFF_CALL, 'delegate_to_specialist', false),
      assistantMsg([textPart()], 'stop', usage(10, 250, 0, 35, 0.0011)),
    ],
  },
  {
    name: 'handoff-specialist',
    kind: 'handoff-specialist',
    seat: 'specialist',
    sessionKey: 'agent:specialist:synthetic-handoff',
    sessionId: 'synthetic-session-handoff-specialist',
    runId: `delegate-${HANDOFF_CALL}`,
    start: T0 + 601_100,
    step: 400,
    messages: [userMsg(), assistantMsg([textPart(longText)], 'stop', usage(300, 0, 60, 45, 0.0043))],
    compress: [1],
  },
  {
    // Starts inside the hand-off main run's window and stores no id. A reader that joined by time
    // would attach it to that run. sessions_send provenance without runId is the unpatched shape.
    name: 'unjoined',
    kind: 'unjoined',
    seat: 'specialist',
    sessionKey: 'agent:specialist:synthetic-unjoined',
    sessionId: 'synthetic-session-unjoined',
    runId: null,
    start: T0 + 601_200,
    step: 400,
    messages: [
      userMsg({
        provenance: { kind: 'inter_session', sourceSessionKey: 'agent:main:synthetic-handoff', sourceTool: 'sessions_send' },
      }),
      assistantMsg([textPart()], 'length', usage(80, 0, 0, 64, 0.0015)),
    ],
  },
];

const zstd = (bytes) =>
  zlib.zstdCompressSync(bytes, {
    params: { [zlib.constants.ZSTD_c_compressionLevel]: 1, [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });

const seats = { main: createSeat(), specialist: createSeat() };
const seatSchema = dumpSchema(seats.main);
need(JSON.stringify(seatSchema) === JSON.stringify(dumpSchema(seats.specialist)), 'seat schemas differ');
for (const [seat, db] of Object.entries(seats)) {
  db.exec('PRAGMA foreign_keys = ON;');
  insert(db, 'schema_meta', {
    meta_key: 'primary',
    role: 'agent',
    schema_version: AGENT_VERSION,
    agent_id: seat,
    app_version: PIN,
    created_at: T0,
    updated_at: T0,
  });
}

const coverage = [];
for (const run of runs) {
  const db = seats[run.seat];
  const step = run.step ?? 1000;
  const end = run.start + (run.messages.length - 1) * step;
  insert(db, 'session_nodes', {
    session_key: run.sessionKey,
    current_session_id: run.sessionId,
    entry_json: JSON.stringify({ sessionId: run.sessionId, updatedAt: end }),
    session_started_at: run.start,
    updated_at: end,
    status: 'done',
    created_at: run.start,
  });
  insert(db, 'session_windows', {
    session_id: run.sessionId,
    session_key: run.sessionKey,
    reason: 'initial',
    created_at: run.start,
    updated_at: end,
    transcript_updated_at: end,
    started_at: run.start,
    ended_at: end,
    status: 'done',
    model_provider: PROVIDER,
    model: MODEL,
  });
  const expected = {
    modelCalls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costTotal: 0,
    firstCallInputTokens: null,
    stopReasons: {},
    tools: {},
    startedAt: run.start,
    endedAt: end,
    compressedRows: 0,
  };
  let parentId = null;
  run.messages.forEach((message, i) => {
    const seq = i + 1;
    const at = run.start + i * step;
    const id = `${run.sessionId}-event-${seq}`;
    const eventJson = JSON.stringify({
      type: 'message',
      id,
      parentId,
      timestamp: new Date(at).toISOString(),
      message: { ...message, timestamp: at },
    });
    const bytes = Buffer.from(eventJson, 'utf8');
    const row = {
      session_id: run.sessionId,
      seq,
      event_json: eventJson,
      created_at: at,
      event_zstd: null,
      event_utf8_bytes: bytes.byteLength,
      navigation_json: null,
      navigation_type: 'message',
      navigation_display: 0,
      message_role: message.role,
      navigation_last_type: 'message',
      navigation_valid: 1,
    };
    if (run.compress?.includes(i)) {
      // The package compresses rows of 1024 bytes or more at level 1 with a checksum. navigation_json
      // here is the smallest object the table CHECK accepts, not the package's full projection.
      need(bytes.byteLength >= 1024, 'compressed row is under the package threshold');
      const nav = { type: 'message', id, parentId };
      row.event_json = null;
      row.event_zstd = zstd(bytes);
      row.navigation_json = JSON.stringify({
        version: 1,
        report: { kind: 'canonical' },
        navigation: { ...nav, message: { role: message.role } },
        reset: { ...nav, message: { role: message.role } },
        model: { ...nav, message: { role: message.role } },
        modelBytes: bytes.byteLength,
        modelWithoutCheckpointBytes: bytes.byteLength,
        withoutCustomDataBytes: bytes.byteLength,
      });
      expected.compressedRows += 1;
    }
    insert(db, 'transcript_events', row);
    insert(db, 'transcript_event_identities', {
      session_id: run.sessionId,
      event_id: id,
      seq,
      event_type: 'message',
      parent_id: parentId,
      message_idempotency_key: message.role === 'user' && run.runId ? `${run.runId}:user` : null,
      created_at: at,
    });
    parentId = id;
    if (message.role === 'assistant') {
      expected.modelCalls += 1;
      expected.inputTokens += message.usage.input;
      expected.cacheReadTokens += message.usage.cacheRead;
      expected.cacheWriteTokens += message.usage.cacheWrite;
      expected.outputTokens += message.usage.output;
      expected.costTotal = Math.round((expected.costTotal + message.usage.cost.total) * 1e6) / 1e6;
      expected.firstCallInputTokens ??= message.usage.input;
      expected.stopReasons[message.stopReason] = (expected.stopReasons[message.stopReason] ?? 0) + 1;
      for (const part of message.content) {
        if (part.type === 'toolCall') (expected.tools[part.name] ??= { calls: 0, errors: 0 }).calls += 1;
      }
    }
    if (message.role === 'toolResult' && message.isError) expected.tools[message.toolName].errors += 1;
  });
  coverage.push({
    name: run.name,
    kind: run.kind,
    seat: run.seat,
    store: `runtime/agents/${run.seat}/agent/openclaw-agent.sqlite`,
    sessionId: run.sessionId,
    runId: run.runId,
    expected,
  });
}

const state = createState();
const stateSchema = dumpSchema(state);
insert(state, 'schema_meta', {
  meta_key: 'primary',
  role: 'global',
  schema_version: STATE_VERSION,
  agent_id: null,
  app_version: PIN,
  created_at: T0,
  updated_at: T0,
});

const fixture = {
  description:
    'Synthetic session-store fixture. Schema from the pinned OpenClaw 2026.10.35 package; every row is invented. See README.md.',
  openclawVersion: PIN,
  synthetic: true,
  encoding: {
    blob: 'A BLOB value is the object {"$base64": "<bytes>"}.',
    eventZstd: 'zstd of the UTF-8 event JSON, level 1, checksum on; event_utf8_bytes is the decoded length.',
  },
  stores: {
    seat: {
      pathPattern: 'runtime/agents/<seat>/agent/openclaw-agent.sqlite',
      userVersion: AGENT_VERSION,
      schema: seatSchema,
      databases: Object.fromEntries(
        Object.entries(seats).map(([seat, db]) => [
          `runtime/agents/${seat}/agent/openclaw-agent.sqlite`,
          { seat, rows: dumpRows(db, seatSchema) },
        ]),
      ),
    },
    gateway: {
      userVersion: STATE_VERSION,
      schema: stateSchema,
      databases: { 'runtime/state/openclaw.sqlite': { rows: dumpRows(state, stateSchema) } },
    },
  },
  joinContract: {
    rule: 'Join only on a stored id. Never join by timestamp or proximity. A run with no stored id is unjoined.',
    runId: 'transcript_event_identities.message_idempotency_key of the user turn is "<runId>:user".',
    inProcess: 'The specialist run id is "delegate-<toolCallId>", where toolCallId is the id of the main run\'s tool call.',
    provenance: 'message.provenance.runId on the stored user message, when present. No row in this fixture stores it.',
  },
  coverage: {
    runs: coverage,
    handoff: {
      main: 'handoff-main',
      specialist: 'handoff-specialist',
      toolCallId: HANDOFF_CALL,
      joinKey: {
        table: 'transcript_event_identities',
        column: 'message_idempotency_key',
        value: `delegate-${HANDOFF_CALL}:user`,
      },
    },
    unjoined: {
      run: 'unjoined',
      joinKey: null,
      note: 'Starts inside the hand-off main run window. Stores no idempotency key and no provenance runId.',
    },
  },
};
process.stdout.write(`${JSON.stringify(fixture, null, 2)}\n`);
EOF
```
