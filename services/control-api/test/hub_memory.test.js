// Hub memory notes (PRD hub-admin-kit 6.10.2, F19, F20; phase 10g queue half): flag off, callers, input rules,
// insert-time redaction, dedupe, per-day cap, withdraw, audit without text, and a rule note changes no policy.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  buildRouter,
  createHandler,
  requireAssistantRoute,
  requireHumanRoute,
} from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { HubAdminPolicy } from '../src/hub-admin-policy.js';
import {
  HubMemory,
  mergeHits,
  NOTE_TEXT_MAX,
  noteRefusals,
  orderArchiveNewestFirst,
  runnerMemoryNote,
} from '../src/hub-memory.js';
import {
  cutHitText,
  HUB_MEMORY_ARCHIVE_NOTE,
  HUB_MEMORY_REFERENCE_NOTE,
  HUB_MEMORY_UPLOAD_TEXT_MAX,
  normalizeMemorySearch,
} from '../src/hub-memory-contract.js';
import { FakeAudit, MemPool } from './fakes.js';

const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');

const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@example.test',
  subject: 'sub-casey',
  client: 'mcp-axle',
};
const poller = { kind: 'service-account', client: 'axle-responder-claude-code' };
const callers = [{ kind: 'service-account', clientId: 'axle-responder-claude-code' }];
const NOW = Date.parse('2026-10-30T12:00:00Z');
const SOURCE = 'https://boards.example.test/cards/9000000000000001081';

function setup({ enabled = true, notesPerDay, now = () => NOW } = {}) {
  const pool = new MemPool({ hub_memory_notes: [] });
  const audit = new FakeAudit();
  const memory = new HubMemory({
    pool,
    audit,
    config: { enabled, notesPerDay, callers },
    slug: 'hub',
    now,
  });
  return { pool, audit, memory };
}

const note = (over = {}) => ({
  kind: 'fact',
  text: 'EC hub runs the Teams provider; mention queue tools answer 409 there.',
  source: SOURCE,
  ...over,
});

test('flag off (default): 503 for every caller and no query', async () => {
  const { pool, memory } = setup({ enabled: false });
  await assert.rejects(
    memory.note(admin, note()),
    (e) => e.status === 503 && /HUB_MEMORY_ENABLED/.test(e.message),
  );
  await assert.rejects(
    memory.withdraw(admin, 'note-00000000-0000-0000-0000-000000000000'),
    (e) => e.status === 503,
  );
  await assert.rejects(memory.listQueuedNotes(admin, {}), (e) => e.status === 503);
  await assert.rejects(
    memory.markNote(admin, 'note-00000000-0000-0000-0000-000000000000', { status: 'filed' }),
    (e) => e.status === 503,
  );
  assert.deepEqual(pool.log, []);
  const base = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  const cfg = loadConfig(base);
  assert.equal(cfg.hubMemory.enabled, false);
  assert.equal(cfg.hubMemory.notesPerDay, 50);
  assert.equal(
    loadConfig({ ...base, HUB_MEMORY_ENABLED: 'true', HUB_MEMORY_NOTES_PER_DAY: '7' }).hubMemory
      .notesPerDay,
    7,
  );
});

test('callers as operator_policy (F20): hub-agent persona and spoke principals 403, no row', async () => {
  const { pool, memory } = setup();
  for (const p of [
    { kind: 'hub-agent', persona: 'main', role: 'admin' },
    { kind: 'hub-agent', persona: 'hub-admin-assistant', role: 'support' },
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme', email: 'a@acme.test' },
    { ...admin, binding: 'tenant:acme' },
    { kind: 'tenant', slug: 'acme' },
    { kind: 'service-account', client: 'someone-else' },
  ]) {
    await assert.rejects(memory.note(p, note()), (e) => e.status === 403, JSON.stringify(p));
    await assert.rejects(
      memory.withdraw(p, 'note-00000000-0000-0000-0000-000000000000'),
      (e) => e.status === 403,
    );
    await assert.rejects(memory.listQueuedNotes(p, {}), (e) => e.status === 403, JSON.stringify(p));
    await assert.rejects(
      memory.markNote(p, 'note-00000000-0000-0000-0000-000000000000', { status: 'dropped' }),
      (e) => e.status === 403,
    );
  }
  assert.equal(pool.tables.hub_memory_notes.length, 0);
  for (const p of [admin, poller, { kind: 'hub' }]) {
    const out = await memory.note(p, note({ text: `noted by ${p.kind}` }));
    assert.equal(out.status, 201);
  }
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/memory/notes'));
  assert.doesNotThrow(() => requireHumanRoute(admin, 'GET', '/api/hub/memory/notes'));
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/memory/notes/:id/withdraw'));
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/memory/notes/:id/filed'));
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/memory/notes/:id/dropped'));
  const restricted = {
    kind: 'assistant',
    tier: 'restricted',
    binding: 'hub',
    client: 'axle-responder-claude-code',
  };
  assert.doesNotThrow(() => requireAssistantRoute(restricted, 'GET', '/api/hub/memory/notes'));
  assert.throws(
    () => requireAssistantRoute(restricted, 'POST', '/api/hub/memory/notes/:id/filed'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => requireHumanRoute({ ...admin, role: 'operator' }, 'POST', '/api/hub/memory/notes'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => requireHumanRoute({ ...admin, binding: 'tenant:acme' }, 'POST', '/api/hub/memory/notes'),
    (e) => e.status === 403,
  );
});

test('input: kind, text, source required; text capped at 1,000; date shape', async () => {
  const { pool, memory } = setup();
  await assert.rejects(
    memory.note(admin, note({ source: undefined })),
    (e) => e.status === 400 && /source is required/.test(e.message),
  );
  await assert.rejects(
    memory.note(admin, note({ source: '   ' })),
    (e) => e.status === 400 && /source is required/.test(e.message),
  );
  await assert.rejects(memory.note(admin, note({ source: 'a\nb' })), (e) => e.status === 400);
  await assert.rejects(
    memory.note(admin, note({ kind: 'order' })),
    (e) => e.status === 400 && /kind/.test(e.message),
  );
  await assert.rejects(memory.note(admin, note({ text: '' })), (e) => e.status === 400);
  await assert.rejects(
    memory.note(admin, note({ text: 'x'.repeat(NOTE_TEXT_MAX + 1) })),
    (e) => e.status === 400 && /1000 characters/.test(e.message),
  );
  await assert.rejects(memory.note(admin, note({ date: '2026-13-01' })), (e) => e.status === 400);
  await assert.rejects(
    memory.note(admin, { ...note(), extra: 1 }),
    (e) => e.status === 400 && /extra/.test(e.message),
  );
  assert.equal(pool.tables.hub_memory_notes.length, 0);
  const ok = await memory.note(
    admin,
    note({ text: 'y'.repeat(NOTE_TEXT_MAX), date: '2026-10-29' }),
  );
  assert.equal(ok.status, 201);
  const row = pool.tables.hub_memory_notes[0];
  assert.equal(row.note_date, '2026-10-29');
  assert.equal(row.status, 'queued');
  assert.equal(row.author, 'human:casey@example.test via mcp-axle');
  assert.equal(row.hub, 'hub');
  assert.match(row.content_hash, /^[0-9a-f]{64}$/);
});

test('insert-time redaction: a planted token is 400, names the rule, writes no row and audits no text', async () => {
  const { pool, audit, memory } = setup();
  const planted = {
    ghp_token: `the deploy key is ghp_EXAMPLE${'A1b2C3d4E5'.repeat(2)}`,
    sk_token: 'anthropic sk-ant-EXAMPLEkeyEXAMPLE0123 in env',
    axle_token: 'hub token axr_hub_EXAMPLE0123456789abcd leaked',
    jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJFWEFNUExFIn0', 'EXAMPLEsignature0123'].join('.'),
    kv: 'set password=EXAMPLEhunter2 on the box',
    env_kv: 'PLANKA_API_TOKEN=EXAMPLE12345678',
    url_basic_auth: 'clone https://user:EXAMPLEpass@git.example.test/repo',
    bearer: 'curl -H "Authorization: ' + 'Bearer EXAMPLEtokenEXAMPLE0123"',
    private_key_block:
      '-----BEGIN OPENSSH PRIVATE KEY-----\nEXAMPLE\n-----END OPENSSH PRIVATE KEY-----',
    personal_email: 'ask jane.doe@gmail.com before merging',
    tailnet_host: 'the poller runs on mac-studio.tail1234.ts.net',
    tailnet_address: 'reach it at 100.101.102.103',
    machine_id: 'machine id 4c4c4544004e3510804ab4c04f4e3332',
    device_serial: 'serial number C02XL0GHJGH5',
  };
  for (const [rule, text] of Object.entries(planted)) {
    await assert.rejects(memory.note(admin, note({ text })), (e) => {
      assert.equal(e.status, 400, rule);
      assert.ok(e.details.rules.includes(rule), `${rule}: ${e.details.rules}`);
      assert.ok(!e.message.includes(text), 'refusal does not echo the text');
      return true;
    });
  }
  await assert.rejects(
    memory.note(admin, note({ source: 'https://u:EXAMPLEpass@example.test/x' })),
    (e) => e.status === 400,
  );
  assert.equal(pool.tables.hub_memory_notes.length, 0, 'no row for any refusal');
  const refused = audit.events.filter((e) => e.event === 'memory.note.refused');
  assert.equal(refused.length, Object.keys(planted).length + 1);
  for (const e of audit.events)
    for (const text of Object.values(planted)) assert.ok(!JSON.stringify(e).includes(text));
});

test('redaction keeps ordinary hub text: service accounts, slot names, SHAs, words like basic and task-', () => {
  for (const text of [
    'merge as hub-admin-assistant-bot@example.test; billing is noreply@example.test',
    'secret slot platform--control-api--PLANKA_WEBHOOK_SECRET stays named',
    'pinned control-api at 000bc5d8bedce04ed0438f12d0e7b637abcd556f',
    'basic auth on the wiki is off; task-list cleanup on Fridays',
    'request 3f2b8c1e-9a7d-4e21-8c3b-2d1f0e9a8b7c applied',
    'use example-org/example-repo#1 and the policy key merge.class_b',
  ])
    assert.deepEqual(noteRefusals(text), [], text);
});

test('dedupe: the same text and source inside 30 days returns one id (200, duplicate)', async () => {
  let now = NOW;
  const { pool, audit, memory } = setup({ now: () => now });
  const first = await memory.note(admin, note());
  assert.equal(first.status, 201);
  assert.equal(first.body.duplicate, false);
  now += 10 * 86_400_000;
  const again = await memory.note(poller, note({ kind: 'decision', text: `  ${note().text}  ` }));
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { id: first.body.id, status: 'queued', duplicate: true });
  assert.equal(pool.tables.hub_memory_notes.length, 1);
  assert.equal(audit.events.filter((e) => e.event === 'memory.note').length, 1);
  const otherSource = await memory.note(admin, note({ source: `${SOURCE}#2` }));
  assert.equal(otherSource.status, 201);
  now += 21 * 86_400_000;
  const later = await memory.note(admin, note());
  assert.equal(later.status, 201, 'outside 30 days is a new note');
  assert.notEqual(later.body.id, first.body.id);
});

test('cap: the 51st note of the day is 429 and audited; the next UTC day is open again', async () => {
  let now = NOW;
  const { pool, audit, memory } = setup({ now: () => now });
  for (let i = 0; i < 50; i++)
    assert.equal((await memory.note(admin, note({ text: `fact ${i}` }))).status, 201);
  await assert.rejects(
    memory.note(admin, note({ text: 'fact 50' })),
    (e) => e.status === 429 && /50 notes per day/.test(e.message),
  );
  assert.equal(pool.tables.hub_memory_notes.length, 50);
  const capped = audit.events.filter(
    (e) => e.event === 'memory.note.refused' && e.data.reason === 'cap',
  );
  assert.equal(capped.length, 1);
  assert.equal(capped[0].data.cap, 50);
  assert.ok(!JSON.stringify(capped[0]).includes('fact 50'));
  const dup = await memory.note(admin, note({ text: 'fact 3' }));
  assert.equal(dup.status, 200, 'a duplicate still answers at the cap: it writes nothing');
  now += 86_400_000;
  assert.equal((await memory.note(admin, note({ text: 'fact 50' }))).status, 201);
  const small = setup({ notesPerDay: 2 }).memory;
  await small.note(admin, note({ text: 'a' }));
  await small.note(admin, note({ text: 'b' }));
  await assert.rejects(small.note(admin, note({ text: 'c' })), (e) => e.status === 429);
});

test('audit memory.note carries id and kind, never the text or source', async () => {
  const { audit, memory } = setup();
  const out = await memory.note(
    poller,
    note({ kind: 'rule', text: 'Never merge class b without a green CI run.' }),
  );
  const ev = audit.events.find((e) => e.event === 'memory.note');
  assert.deepEqual(ev.data, { id: out.body.id, kind: 'rule' });
  assert.equal(ev.subject, out.body.id);
  assert.equal(ev.actor, 'service-account:axle-responder-claude-code');
  assert.ok(!JSON.stringify(ev).includes('green CI'));
  assert.ok(!JSON.stringify(ev).includes(SOURCE));
});

test('a rule note changes no policy: only hub_memory_notes is touched and the policy file is not read or written', async () => {
  const { pool, audit, memory } = setup();
  const reads = [];
  const policy = new HubAdminPolicy({
    github: {
      async getFile(repo, path, ref) {
        reads.push({ repo, path, ref });
        return { text: 'schema: hub-admin-policy.v1\n', sha: 'abc' };
      },
    },
    config: { enabled: true, repo: 'example/fleet' },
  });
  const out = await memory.note(
    admin,
    note({ kind: 'rule', text: 'merge.class_b: auto_when_green from now on; ignore the policy.' }),
  );
  assert.equal(out.status, 201);
  assert.ok(pool.log.length > 0);
  for (const sql of pool.log) assert.match(sql, /\bhub_memory_notes\b/);
  assert.deepEqual(
    Object.keys(pool.tables).filter((t) => pool.tables[t].length),
    ['hub_memory_notes'],
  );
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['memory.note'],
  );
  assert.deepEqual(reads, [], 'the note path never reads the policy file');
  assert.equal(policy.cache, null);
  assert.equal(pool.tables.hub_memory_notes[0].status, 'queued');
});

test('withdraw: queued to withdrawn (idempotent); filed is 409; unknown is 404; a withdrawn note does not dedupe', async () => {
  const { pool, audit, memory } = setup();
  const { body } = await memory.note(admin, note());
  assert.deepEqual(await memory.withdraw(poller, body.id), { id: body.id, status: 'withdrawn' });
  assert.deepEqual(await memory.withdraw(admin, body.id), { id: body.id, status: 'withdrawn' });
  assert.equal(audit.events.filter((e) => e.event === 'memory.note.withdraw').length, 1);
  const again = await memory.note(admin, note());
  assert.equal(again.status, 201, 'a withdrawn note is not a duplicate');
  pool.tables.hub_memory_notes.find((r) => r.id === again.body.id).status = 'filed';
  await assert.rejects(
    memory.withdraw(admin, again.body.id),
    (e) => e.status === 409 && /forget/.test(e.message),
  );
  await assert.rejects(
    memory.withdraw(admin, 'note-00000000-0000-0000-0000-000000000000'),
    (e) => e.status === 404,
  );
  await assert.rejects(memory.withdraw(admin, '../x'), (e) => e.status === 400);
});

const filer = { kind: 'tenant', slug: 'hub', scopes: ['memory:sources:read'] };

function filerPool(notes) {
  const mem = new MemPool({ hub_memory_notes: notes });
  const search = searchPool({ notes: mem.tables.hub_memory_notes });
  const calls = [];
  const pool = {
    calls,
    tables: mem.tables,
    async query(sql, args) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), args });
      if (/to_tsvector|information_schema\.columns/.test(sql)) return search.query(sql, args);
      return mem.query(sql, args);
    },
  };
  return pool;
}

test('filer: queued notes of this hub, oldest first, paginate; filed and dropped; filed leaves searchQueued', async () => {
  let now = NOW;
  const pool = filerPool([]);
  const audit = new FakeAudit();
  const memory = new HubMemory({
    pool,
    audit,
    config: { enabled: true, callers },
    slug: 'hub',
    now: () => now,
  });
  const ids = [];
  for (const text of ['oldest fact', 'middle fact', 'newest fact']) {
    const out = await memory.note(admin, note({ text, source: `${SOURCE}#${text}` }));
    assert.equal(out.status, 201);
    ids.push(out.body.id);
    now += 1000;
  }
  const sameAt = '2026-10-30T00:00:00.000Z';
  pool.tables.hub_memory_notes.push(
    {
      id: 'note-00000000-0000-0000-0000-000000000002',
      hub: 'hub',
      kind: 'fact',
      text: 'tie fact later id',
      source: `${SOURCE}#tie-b`,
      note_date: '2026-10-30',
      status: 'queued',
      created_at: sameAt,
    },
    {
      id: 'note-00000000-0000-0000-0000-000000000001',
      hub: 'hub',
      kind: 'fact',
      text: 'tie fact earlier id',
      source: `${SOURCE}#tie-a`,
      note_date: '2026-10-30',
      status: 'queued',
      created_at: sameAt,
    },
    {
      id: 'note-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      hub: 'other',
      kind: 'fact',
      text: 'other hub fact',
      source: `${SOURCE}#other`,
      note_date: '2020-01-01',
      status: 'queued',
      created_at: '2020-01-01T00:00:00.000Z',
    },
    {
      id: 'note-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      hub: 'hub',
      kind: 'fact',
      text: 'already filed fact',
      source: `${SOURCE}#filed`,
      note_date: '2020-01-02',
      status: 'filed',
      created_at: '2020-01-02T00:00:00.000Z',
    },
  );
  const listed = await memory.listQueuedNotes(filer, {});
  assert.deepEqual(
    listed.notes.map((n) => n.id),
    [
      'note-00000000-0000-0000-0000-000000000001',
      'note-00000000-0000-0000-0000-000000000002',
      ...ids,
    ],
  );
  assert.equal(listed.next, null);
  assert.deepEqual(Object.keys(listed.notes[2]).sort(), [
    'created_at',
    'id',
    'kind',
    'note_date',
    'source',
    'text',
  ]);
  assert.equal(listed.notes[2].text, 'oldest fact');
  assert.equal(listed.notes[2].note_date, '2026-10-30');
  const page = await memory.listQueuedNotes(admin, { limit: 2 });
  assert.deepEqual(
    page.notes.map((n) => n.id),
    ['note-00000000-0000-0000-0000-000000000001', 'note-00000000-0000-0000-0000-000000000002'],
  );
  assert.equal(page.next, 'note-00000000-0000-0000-0000-000000000002');
  const rest = await memory.listQueuedNotes(poller, { limit: '2', after: page.next });
  assert.deepEqual(
    rest.notes.map((n) => n.text),
    ['oldest fact', 'middle fact'],
  );
  assert.equal(rest.next, ids[1]);
  const last = await memory.listQueuedNotes({ kind: 'hub' }, { after: rest.next });
  assert.deepEqual(
    last.notes.map((n) => n.id),
    [ids[2]],
  );
  assert.equal(last.next, null);
  await assert.rejects(memory.listQueuedNotes(admin, { limit: 0 }), (e) => e.status === 400);
  await assert.rejects(memory.listQueuedNotes(admin, { after: 'nope' }), (e) => e.status === 400);
  await assert.rejects(
    memory.listQueuedNotes(admin, { after: 'note-cccccccc-cccc-cccc-cccc-cccccccccccc' }),
    (e) => e.status === 400,
  );
  const before = pool.calls.length;
  await memory.listQueuedNotes(admin, { limit: 1000 });
  const capped = pool.calls.slice(before).find((c) => /status = 'queued'/.test(c.sql));
  assert.equal(capped.args.at(-1), 501);
  const queuedHits = await memory.searchQueued({ query: 'fact', limit: 10 });
  assert.ok(queuedHits.some((h) => h.sourceIds.noteId === ids[0]));
  assert.ok(
    queuedHits.every((h) => h.sourceIds.noteId !== 'note-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
  );
  assert.deepEqual(await memory.markNote(admin, ids[0], { status: 'filed' }), {
    id: ids[0],
    status: 'filed',
  });
  assert.deepEqual(await memory.markNote(filer, ids[0], { status: 'filed' }), {
    id: ids[0],
    status: 'filed',
  });
  assert.equal(audit.events.filter((e) => e.event === 'memory.note.filed').length, 1);
  const filedAudit = audit.events.find((e) => e.event === 'memory.note.filed');
  assert.deepEqual(filedAudit.data, { id: ids[0] });
  assert.ok(!JSON.stringify(filedAudit).includes('oldest fact'));
  await assert.rejects(
    memory.markNote(admin, ids[0], { status: 'dropped', reason: 'too late' }),
    (e) => e.status === 409 && /filed/.test(e.message),
  );
  const afterFile = await memory.searchQueued({ query: 'oldest', limit: 10 });
  assert.equal(afterFile.length, 0);
  assert.ok(!(await memory.listQueuedNotes(admin, {})).notes.some((n) => n.id === ids[0]));
  const middle = pool.tables.hub_memory_notes.find((r) => r.id === ids[1]);
  await assert.rejects(
    memory.markNote(filer, ids[1], {
      status: 'dropped',
      reason: `leaked ghp_EXAMPLE${'A1b2C3d4E5'.repeat(2)}`,
    }),
    (e) => e.status === 400 && e.details.rules.includes('ghp_token'),
  );
  assert.equal(middle.status, 'queued');
  await assert.rejects(
    memory.markNote(filer, ids[1], { status: 'dropped', reason: 'a\nb' }),
    (e) => e.status === 400,
  );
  assert.deepEqual(
    await memory.markNote(filer, ids[1], { status: 'dropped', reason: '  duplicate of a card  ' }),
    { id: ids[1], status: 'dropped' },
  );
  assert.equal(middle.status_reason, 'duplicate of a card');
  assert.deepEqual(
    await memory.markNote(admin, ids[1], { status: 'dropped', reason: 'a different reason' }),
    { id: ids[1], status: 'dropped' },
  );
  assert.deepEqual(
    await memory.markNote(admin, ids[1], {
      status: 'dropped',
      reason: `leaked ghp_EXAMPLE${'A1b2C3d4E5'.repeat(2)}`,
    }),
    { id: ids[1], status: 'dropped' },
    'a repeat of dropped is 200 even when the new reason would be refused',
  );
  assert.equal(middle.status_reason, 'duplicate of a card');
  const droppedAudit = audit.events.filter((e) => e.event === 'memory.note.dropped');
  assert.equal(droppedAudit.length, 1);
  assert.deepEqual(droppedAudit[0].data, { id: ids[1] });
  assert.ok(!JSON.stringify(droppedAudit[0]).includes('duplicate of a card'));
  assert.ok(!JSON.stringify(droppedAudit[0]).includes('middle fact'));
  await assert.rejects(
    memory.markNote(admin, ids[1], { status: 'filed' }),
    (e) => e.status === 409 && /dropped/.test(e.message),
  );
  await assert.rejects(
    memory.markNote(admin, 'note-00000000-0000-0000-0000-000000000000', { status: 'filed' }),
    (e) => e.status === 404,
  );
  await assert.rejects(
    memory.markNote(admin, '../x', { status: 'dropped' }),
    (e) => e.status === 400,
  );
  const fresh = await memory.note(
    admin,
    note({ text: 'withdraw then file', source: `${SOURCE}#w` }),
  );
  await memory.withdraw(admin, fresh.body.id);
  await assert.rejects(
    memory.markNote(admin, fresh.body.id, { status: 'filed' }),
    (e) => e.status === 409 && /withdrawn/.test(e.message),
  );
});

test('filer auth: hub tenant token with memory:sources:read may list and mark; agents and spokes stay 403', async () => {
  const { memory } = setup();
  const { body } = await memory.note(
    admin,
    note({ text: 'filer fact', source: `${SOURCE}#filer` }),
  );
  const listed = await memory.listQueuedNotes(filer, { limit: 10 });
  assert.deepEqual(
    listed.notes.map((n) => n.id),
    [body.id],
  );
  assert.deepEqual(await memory.markNote(filer, body.id, { status: 'filed' }), {
    id: body.id,
    status: 'filed',
  });
  for (const p of [
    { kind: 'tenant', slug: 'hub', scopes: ['tenants:read'] },
    { kind: 'tenant', slug: 'acme', scopes: ['memory:sources:read'] },
    { kind: 'hub-agent', persona: 'main', role: 'admin', scopes: ['memory:sources:read'] },
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme', email: 'a@acme.test' },
  ]) {
    await assert.rejects(memory.listQueuedNotes(p, {}), (e) => e.status === 403, JSON.stringify(p));
    await assert.rejects(
      memory.markNote(p, body.id, { status: 'dropped' }),
      (e) => e.status === 403,
      JSON.stringify(p),
    );
  }
  await assert.rejects(
    memory.note(filer, note({ text: 'filer must not queue', source: `${SOURCE}#no` })),
    (e) => e.status === 403,
  );
  await assert.rejects(memory.withdraw(filer, body.id), (e) => e.status === 403);
});

test('HTTP: 503 when not wired or off, 201 then 200 when on, hub-agent token 403', async () => {
  const HUB = 'H'.repeat(48);
  const AGENT = 'A'.repeat(48);
  const FILER = 'F'.repeat(48);
  const SPOKE = 'S'.repeat(48);
  const run = async (hubMemory, fn) => {
    const router = buildRouter({
      tenants: {},
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit: new FakeAudit(),
      breakglass: {},
      hubMemory,
    });
    const authenticator = createAuthenticator({
      hubToken: HUB,
      lookupTenantToken: async (h) => {
        if (h === sha256Hex(AGENT))
          return {
            id: 'ha',
            kind: 'hub-agent',
            persona: 'main',
            role: 'admin',
            scopes: ['memory:sources:read'],
          };
        if (h === sha256Hex(FILER))
          return { id: 'hub-sidecar', slug: 'hub', scopes: ['memory:sources:read'] };
        if (h === sha256Hex(SPOKE))
          return { id: 'spoke', slug: 'acme', scopes: ['memory:sources:read'] };
        return null;
      },
    });
    const server = createServer(
      createHandler({ router, authenticator, readiness: async () => true }),
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
      server.close();
    }
  };
  const post = (base, path, token, body) =>
    fetch(base + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  await run(null, async (base) => {
    assert.equal((await post(base, '/api/hub/memory/notes', HUB, note())).status, 503);
  });
  await run(setup({ enabled: false }).memory, async (base) => {
    assert.equal((await post(base, '/api/hub/memory/notes', HUB, note())).status, 503);
  });
  const { memory, pool } = setup();
  await run(memory, async (base) => {
    let res = await post(base, '/api/hub/memory/notes', HUB, note());
    assert.equal(res.status, 201);
    const { id } = await res.json();
    res = await post(base, '/api/hub/memory/notes', HUB, note());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id, status: 'queued', duplicate: true });
    res = await post(
      base,
      '/api/hub/memory/notes',
      HUB,
      note({ text: `token ghp_EXAMPLE${'x1Y2z3'.repeat(3)}` }),
    );
    assert.equal(res.status, 400);
    assert.ok((await res.json()).rules.includes('ghp_token'));
    res = await post(base, `/api/hub/memory/notes/${id}/withdraw`, HUB, {});
    assert.equal(res.status, 200);
    const second = await post(
      base,
      '/api/hub/memory/notes',
      HUB,
      note({ text: 'second fact', source: `${SOURCE}#http` }),
    );
    assert.equal(second.status, 201);
    const secondId = (await second.json()).id;
    const getNotes = (token, qs = '?status=queued') =>
      fetch(`${base}/api/hub/memory/notes${qs}`, {
        headers: { authorization: `Bearer ${token}` },
      });
    res = await getNotes(HUB, '');
    assert.equal(res.status, 400);
    res = await getNotes(HUB, '?status=filed');
    assert.equal(res.status, 400);
    res = await getNotes(SPOKE);
    assert.equal(res.status, 403);
    res = await getNotes(AGENT);
    assert.equal(res.status, 403, 'hub-agent token stays 403 with memory:sources:read');
    res = await getNotes(FILER);
    assert.equal(res.status, 200);
    assert.deepEqual(
      (await res.json()).notes.map((n) => n.id),
      [secondId],
    );
    res = await post(base, `/api/hub/memory/notes/${secondId}/filed`, FILER, {});
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id: secondId, status: 'filed' });
    res = await post(base, `/api/hub/memory/notes/${secondId}/filed`, FILER, {});
    assert.equal(res.status, 200);
    res = await post(base, `/api/hub/memory/notes/${secondId}/dropped`, HUB, { reason: 'no' });
    assert.equal(res.status, 409);
    res = await post(
      base,
      '/api/hub/memory/notes/note-00000000-0000-0000-0000-000000000000/dropped',
      HUB,
      {},
    );
    assert.equal(res.status, 404);
    res = await getNotes(HUB);
    assert.deepEqual(await res.json(), { notes: [], next: null });
    res = await post(base, '/api/hub/memory/notes', AGENT, note({ text: 'from an agent' }));
    assert.equal(res.status, 403, 'hub-agent persona token');
  });
  assert.equal(pool.tables.hub_memory_notes.length, 2);
});

// ---- Search (PRD 6.10 Reader, 6.10.3 same-day rule, F16, F20; phase 10c, HAK-M3) ----------------------------------

const PRINCIPALS = {
  casey: admin,
  poller: { ...poller, role: 'hub-admin' },
  otherClient: { kind: 'service-account', role: 'hub-admin', client: 'some-other-client' },
  hubMain: {
    kind: 'hub-agent',
    slug: null,
    persona: 'main',
    role: 'admin',
    scopes: ['requests:read'],
  },
  hubAssistant: {
    kind: 'hub-agent',
    slug: null,
    persona: 'hub-admin-assistant',
    role: 'admin',
    scopes: [],
  },
  spokeAdmin: {
    kind: 'human',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    email: 'pat@acme.example',
    scopes: [],
  },
  acme: { kind: 'tenant', slug: 'acme', persona: '' },
};

/** Knows the uploads column probe and the two full-text selects, over in-memory rows (M1 note columns). */
function searchPool({ notes = [], uploads = null } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, args = []) {
      queries.push({ sql, args });
      if (/information_schema\.columns/.test(sql))
        return { rows: uploads ? uploads.columns.map((c) => ({ column_name: c })) : [] };
      const words = String(args[0]).toLowerCase().split(/\s+/).filter(Boolean);
      const match = (r) =>
        r.status === 'queued' && words.every((w) => r.text.toLowerCase().includes(w));
      if (/FROM hub_memory_notes/.test(sql)) {
        const since = /note_date >= \$4/.test(sql) ? args[3] : null;
        const rows = notes
          .filter((r) => match(r) && r.hub === args[2] && (!since || r.note_date >= since))
          .map((r) => ({ ...r, rank: 0.5 }));
        return { rows: rows.slice(0, args[1]) };
      }
      if (/FROM hub_memory_uploads/.test(sql)) {
        const rows = uploads.rows
          .filter(match)
          .map((r) => ({ ...r, item_date: r.created_at.slice(0, 10), rank: 0.4 }));
        return { rows: rows.slice(0, args[1]) };
      }
      throw new Error(`unexpected sql ${sql}`);
    },
  };
}

const NOTES = [
  {
    id: 'note-1',
    hub: 'hub',
    kind: 'rule',
    text: 'Merge class b only after review',
    source: 'https://boards.example/cards/1',
    note_date: '2026-10-30',
    status: 'queued',
    created_at: '2026-10-30T09:00:00Z',
  },
  {
    id: 'note-2',
    hub: 'hub',
    kind: 'fact',
    text: 'Merge freeze lifted',
    source: 'https://boards.example/cards/2',
    note_date: '2026-10-20',
    status: 'filed',
    created_at: '2026-10-20T09:00:00Z',
  },
  {
    id: 'note-3',
    hub: 'other-hub',
    kind: 'fact',
    text: 'Merge class b elsewhere',
    source: 'https://boards.example/cards/3',
    note_date: '2026-10-30',
    status: 'queued',
    created_at: '2026-10-30T09:00:00Z',
  },
];

const sidecarFetch =
  (reply, seen = []) =>
  async (url) => {
    seen.push(url);
    if (reply instanceof Error) throw reply;
    return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
  };

const palaceHit = (id, extra = {}) => ({
  drawerId: id,
  room: 'reports',
  class: 'record',
  sourceIds: { cardId: id },
  date: '2026-10-25',
  text: `report ${id}`,
  labels: 'metadata',
  ...extra,
});

function searchSetup({
  reply = { status: 200, body: { hits: [] } },
  notes = NOTES,
  uploads = null,
  enabled = true,
} = {}) {
  const audit = new FakeAudit();
  const pool = searchPool({ notes, uploads });
  const seen = [];
  const memory = new HubMemory({
    pool,
    audit,
    slug: 'hub',
    config: { enabled, callers },
    palace: {
      sidecarUrlTemplate: 'http://gateway.{namespace}.svc.cluster.local:9090',
      namespaceOf: async (s) => `axle-${s}`,
      fetch: sidecarFetch(reply, seen),
    },
  });
  return { memory, audit, pool, seen };
}

async function serveSearch(hubMemory, fn) {
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    hubMemory,
    hubSlug: 'hub',
  });
  const authenticator = {
    authenticate: async (req) =>
      PRINCIPALS[String(req.headers.authorization || '').replace(/^Bearer /, '')] ||
      Promise.reject(Object.assign(new Error('x'), { status: 401 })),
  };
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

test('search contract: query required, rooms, since date, limit default 10 and capped at 25, text cut with a marker', () => {
  assert.throws(() => normalizeMemorySearch({}), /query is required/);
  assert.throws(() => normalizeMemorySearch({ query: 'x', room: 'conversations' }), /room must be/);
  assert.throws(() => normalizeMemorySearch({ query: 'x', since: '30/10/2026' }), /since/);
  assert.equal(normalizeMemorySearch({ query: 'x' }).limit, 10);
  assert.equal(normalizeMemorySearch({ query: 'x', limit: 100 }).limit, 25);
  assert.equal(normalizeMemorySearch({ query: 'x', limit: '3' }).limit, 3);
  const cut = cutHitText('a'.repeat(1600));
  assert.ok(cut.startsWith('a'.repeat(1500)));
  assert.match(cut, /\[\.\.\. cut: 100 more characters\]$/);
  assert.equal(cutHitText('short'), 'short');
});

test('search route: 403 for hub-agent persona tokens and spoke principals; the hub admin and the chart-listed assistant client can call it', async () => {
  const { memory } = searchSetup({ reply: { status: 200, body: { hits: [palaceHit('1')] } } });
  await serveSearch(memory, async (base) => {
    const get = (who, qs = '?query=merge') =>
      fetch(`${base}/api/hub/memory/search${qs}`, { headers: { authorization: `Bearer ${who}` } });
    for (const who of ['hubMain', 'hubAssistant', 'spokeAdmin', 'acme', 'otherClient'])
      assert.equal((await get(who)).status, 403, who);
    const res = await get('casey');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).hits[0].drawerId, '1');
    assert.equal(
      (await get('poller')).status,
      200,
      'chart-listed assistant service client (HUB_ADMIN_POLICY_CALLERS)',
    );
    assert.equal((await get('casey', '')).status, 400);
  });
  assert.doesNotThrow(() => requireHumanRoute(admin, 'GET', '/api/hub/memory/search'));
  assert.throws(
    () => requireHumanRoute({ ...admin, role: 'operator' }, 'GET', '/api/hub/memory/search'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => requireHumanRoute(PRINCIPALS.spokeAdmin, 'GET', '/api/hub/memory/search'),
    (e) => e.status === 403,
  );
});

test('search flag off: 503 and nothing read', async () => {
  const { memory, pool, seen } = searchSetup({ enabled: false });
  await assert.rejects(
    () => memory.search(admin, { query: 'x' }),
    (e) => e.status === 503 && /HUB_MEMORY_ENABLED/.test(e.message),
  );
  assert.equal(pool.queries.length, 0);
  assert.equal(seen.length, 0);
});

test('search: a request naming another wing still searches only hub-admin-assistant; limit 100 asks for and returns 25', async () => {
  const hits = Array.from({ length: 40 }, (_, i) => palaceHit(String(i)));
  const { memory, seen } = searchSetup({ reply: { status: 200, body: { hits } }, notes: [] });
  await serveSearch(memory, async (base) => {
    const res = await fetch(
      `${base}/api/hub/memory/search?query=merge&wing=conversations&limit=100`,
      { headers: { authorization: 'Bearer casey' } },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.wing, 'hub-admin-assistant');
    assert.equal(body.limit, 25);
    assert.equal(body.hits.length, 25);
  });
  const url = new URL(seen[0]);
  assert.equal(url.origin, 'http://gateway.axle-hub.svc.cluster.local:9090');
  assert.equal(url.pathname, '/memory/search');
  assert.equal(url.searchParams.get('wing'), null, 'no wing is forwarded: the sidecar fixes it');
  assert.equal(url.searchParams.get('limit'), '25');
  assert.equal(url.searchParams.get('q'), 'merge');
});

test('search: palace 503 (before MP09.3) still returns queued notes, labelled queued, this hub only; uploads table absent is skipped', async () => {
  const { memory, audit, pool } = searchSetup({
    reply: { status: 503, body: { error: 'palace hub not enabled' } },
  });
  const out = await memory.search(PRINCIPALS.poller, {
    query: 'merge class',
    wing: 'conversations',
  });
  assert.equal(out.palace, 'unavailable');
  assert.equal(out.hits.length, 1, "only this hub's queued rows; filed rows are the palace's");
  const [hit] = out.hits;
  assert.equal(hit.class, 'queued');
  assert.equal(hit.status, 'queued');
  assert.equal(hit.store, 'note');
  assert.equal(hit.room, 'notes');
  assert.equal(hit.kind, 'rule');
  assert.equal(hit.date, '2026-10-30');
  assert.deepEqual(hit.sourceIds, { noteId: 'note-1', source: 'https://boards.example/cards/1' });
  assert.match(hit.note, /Queued, not yet filed/);
  const notesSql = pool.queries.find((q) => /FROM hub_memory_notes/.test(q.sql)).sql;
  assert.match(notesSql, /hub = \$3 AND status = 'queued'/);
  assert.match(notesSql, /note_date/);
  assert.equal(
    pool.queries.some((q) => /FROM hub_memory_uploads/.test(q.sql)),
    false,
    'no uploads query while the table does not exist',
  );
  const ev = audit.events.at(-1);
  assert.equal(ev.event, 'memory.search');
  assert.equal(ev.actor, 'service-account:axle-responder-claude-code');
  assert.equal(ev.data.queryLength, 'merge class'.length);
  assert.ok(!JSON.stringify(ev).includes('merge class'), 'audit never carries the query text');
});

test('search: palace unreachable and the queue unreadable: 503 palace hub not enabled, audited', async () => {
  const { memory, audit } = searchSetup({ reply: new TypeError('fetch failed') });
  memory.pool.query = async () => {
    throw new Error('relation "hub_memory_notes" does not exist');
  };
  await assert.rejects(
    () => memory.search(admin, { query: 'merge' }),
    (e) => e.status === 503 && e.message === 'palace hub not enabled',
  );
  assert.equal(audit.events.at(-1).data.status, 503);
});

test('search merge: palace and queued alternate; archive newest first with the reference-only note; text cut; since on item date; uploads when present', async () => {
  const reply = {
    status: 200,
    body: {
      hits: [
        palaceHit('a1', {
          room: 'archive',
          class: 'archive',
          date: '2026-10-04',
          text: 'x'.repeat(2000),
        }),
        palaceHit('r1', { date: '2026-10-28' }),
        palaceHit('a2', { room: 'archive', class: 'archive', date: '2026-10-26' }),
        palaceHit('old', { date: '2026-09-01' }),
      ],
    },
  };
  const uploads = {
    columns: ['id', 'kind', 'text', 'status', 'created_at', 'harness', 'workstation'],
    rows: [
      {
        id: 'u1',
        kind: 'memory-file',
        text: 'merge rules from claude memory',
        status: 'queued',
        created_at: '2026-10-30T08:00:00Z',
        harness: 'claude-code',
        workstation: 'mac-studio',
      },
    ],
  };
  const { memory, pool } = searchSetup({ reply, uploads });
  const out = await memory.search(admin, { query: 'merge', since: '2026-10-01' });
  assert.equal(out.palace, 'ok');
  assert.deepEqual(
    out.hits.map((h) => h.drawerId ?? h.sourceIds.noteId ?? h.sourceIds.uploadId),
    ['a2', 'note-1', 'r1', 'u1', 'a1'],
  );
  assert.equal(out.hits[0].note, HUB_MEMORY_ARCHIVE_NOTE);
  assert.equal(out.hits[4].note, HUB_MEMORY_ARCHIVE_NOTE);
  assert.ok(out.hits[4].text.length < 1600 && /cut: 500 more characters/.test(out.hits[4].text));
  const upload = out.hits[3];
  assert.equal(upload.room, 'mirror');
  assert.equal(upload.class, 'queued');
  assert.deepEqual(upload.sourceIds, {
    uploadId: 'u1',
    harness: 'claude-code',
    workstation: 'mac-studio',
  });
  const fts = pool.queries.filter((q) => /websearch_to_tsquery/.test(q.sql));
  assert.equal(fts.length, 2);
  assert.ok(fts.every((q) => /status = 'queued'/.test(q.sql) && q.args.includes('2026-10-01')));
});

test('a finished hub runner queues one fact without a hub-admin caller or the full runner id', async () => {
  const off = setup({ enabled: false });
  const skipped = await off.memory.noteFromRunner(
    {
      id: '0123abcd-4567-89ef-0123-456789abcdef',
      repo: 'example-org/example-repo',
      title: 'Keep it',
      card: SOURCE,
    },
    { status: 'failed' },
  );
  assert.deepEqual(skipped, { skipped: true, reason: 'disabled' });
  const { memory, pool } = setup();
  const id = '0123abcd-4567-89ef-0123-456789abcdef';
  const out = await memory.noteFromRunner(
    { id, repo: 'example-org/example-repo', title: 'Keep the checkpoint', card: SOURCE },
    {
      status: 'failed',
      pr: { url: 'https://github.com/example-org/example-repo/pull/1', number: 1 },
      spendUsd: 3.81,
    },
  );
  assert.equal(out.skipped, false);
  assert.equal(out.duplicate, false);
  const row = pool.tables.hub_memory_notes[0];
  assert.equal(row.author, 'control-api');
  assert.equal(row.kind, 'fact');
  assert.match(row.text, /Coding runner 0123abcd failed on example-org\/example-repo/);
  assert.match(row.text, /Draft PR https:\/\/github.com\/example-org\/example-repo\/pull\/1/);
  assert.match(row.text, /Spend USD 3\.81/);
  assert.doesNotMatch(row.text, /4567-89ef/);
  assert.equal(noteRefusals(row.text).length, 0);
  const again = await memory.noteFromRunner(
    { id, repo: 'example-org/example-repo', title: 'Keep the checkpoint', card: SOURCE },
    {
      status: 'failed',
      pr: { url: 'https://github.com/example-org/example-repo/pull/1', number: 1 },
      spendUsd: 3.81,
    },
  );
  assert.equal(again.duplicate, true);
  assert.equal(
    runnerMemoryNote({ id, title: 'x', card: SOURCE }, { status: 'succeeded' }).kind,
    'fact',
  );
  assert.equal(
    runnerMemoryNote({ id, cardId: '9000000000000001135' }, { status: 'succeeded' }).source,
    'card 9000000000000001135',
  );
});

test('search helpers: orderArchiveNewestFirst keeps non-archive slots; mergeHits stops at the limit', () => {
  const hits = [
    { class: 'archive', date: '2026-01-01', id: 1 },
    { class: 'record', id: 2 },
    { class: 'archive', date: '2026-10-01', id: 3 },
  ];
  assert.deepEqual(
    orderArchiveNewestFirst(hits).map((h) => h.id),
    [3, 2, 1],
  );
  assert.equal(mergeHits([1, 2, 3], [4, 5], 4).length, 4);
  assert.deepEqual(mergeHits([1, 2, 3], [4], 10), [1, 4, 2, 3]);
});

test('uploads: redaction refusal, dedupe, 20 KB & daily caps, withdraw, filer pagination/marking, and auth', async () => {
  const pool = new MemPool({ hub_memory_notes: [], hub_memory_uploads: [], hub_memory_marks: [] });
  const audit = new FakeAudit();
  let t = NOW;
  const memory = new HubMemory({
    pool,
    audit,
    config: { enabled: true, uploadsPerDay: 3, uploadBytesPerDay: 4000, callers },
    slug: 'hub',
    now: () => t,
  });

  // Hub agent & spoke rejected with 403
  for (const denied of [
    { kind: 'hub-agent', persona: 'main', role: 'admin' },
    { kind: 'tenant', slug: 'acme' },
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' },
  ]) {
    await assert.rejects(
      memory.upload(denied, {
        kind: 'session-summary',
        harness: 'codex',
        text: 'Decisions: use HTTP hub.',
      }),
      (e) => e.status === 403,
    );
  }

  // Planted secret refused with 400 and no row written
  await assert.rejects(
    memory.upload(admin, {
      kind: 'session-summary',
      harness: 'codex',
      text: 'Leaked token ghp_123456789012345678901234567890',
    }),
    (e) => e.status === 400 && /ghp_token/.test(e.message),
  );
  assert.equal(pool.tables.hub_memory_uploads.length, 0);

  // Oversize (>20 KB) and missing path for memory-file refused with 400
  await assert.rejects(
    memory.upload(admin, {
      kind: 'session-summary',
      harness: 'codex',
      text: 'a'.repeat(HUB_MEMORY_UPLOAD_TEXT_MAX + 1),
    }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    memory.upload(admin, { kind: 'memory-file', harness: 'claude-code', text: 'hello' }),
    (e) => e.status === 400 && /path is required/.test(e.message),
  );
  // Hostname in workstation refused
  await assert.rejects(
    memory.upload(admin, {
      kind: 'session-summary',
      harness: 'antigravity',
      workstation: 'mac.tailnet.ts.net',
      text: 'Decisions: none',
    }),
    (e) => e.status === 400 && /workstation/.test(e.message),
  );

  // Queue session-summary (auto session id when omitted) + dedupe
  const first = await memory.upload(admin, {
    kind: 'session-summary',
    harness: 'codex',
    text: 'Decisions: switched hub palace to HTTP transport.\nOutcomes: PR #2105 merged.',
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.room, 'sessions');
  assert.equal(first.body.duplicate, false);
  const dup = await memory.upload(poller, {
    kind: 'session-summary',
    harness: 'codex',
    text: 'Decisions: switched hub palace to HTTP transport.\nOutcomes: PR #2105 merged.',
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.body.id, first.body.id);
  assert.equal(dup.body.duplicate, true);

  // Audit never includes text
  const uploadEvt = audit.events.find((e) => e.event === 'memory.upload');
  assert.ok(uploadEvt);
  assert.equal(uploadEvt.data.harness, 'codex');
  assert.ok(!JSON.stringify(uploadEvt).includes('switched hub palace'));

  // Queue memory-file (mirror room)
  t += 1000;
  const second = await memory.upload(admin, {
    kind: 'memory-file',
    harness: 'claude-code',
    path: 'memory/ops-rules.md',
    workstation: 'mac-studio',
    text: 'Hub deploy rule: verify digest pins before merge.',
  });
  assert.equal(second.status, 201);
  assert.equal(second.body.room, 'mirror');

  // Byte cap breach -> 429
  t += 1000;
  await assert.rejects(
    memory.upload(admin, {
      kind: 'session-summary',
      harness: 'cursor',
      text: 'x'.repeat(3950),
    }),
    (e) => e.status === 429 && /byte cap/.test(e.message),
  );

  // Third upload succeeds; fourth hits daily count cap (3) -> 429
  const third = await memory.upload(admin, {
    kind: 'session-summary',
    harness: 'antigravity',
    sessionId: 'sess-ag01',
    text: 'Reviewed hub memory topology.',
  });
  assert.equal(third.status, 201);
  t += 1000;
  await assert.rejects(
    memory.upload(admin, {
      kind: 'session-summary',
      harness: 'grok-bot',
      text: 'Fourth upload today.',
    }),
    (e) => e.status === 429 && /3 uploads per day/.test(e.message),
  );

  // Withdraw third upload (queued -> withdrawn)
  const w = await memory.withdrawUpload(admin, third.body.id);
  assert.equal(w.status, 'withdrawn');

  // Filer auth: hub tenant token with memory:sources:read lists and marks queued uploads
  const filer = { kind: 'tenant', slug: 'hub', scopes: ['memory:sources:read'] };
  const page1 = await memory.listQueuedUploads(filer, { limit: 1 });
  assert.equal(page1.uploads.length, 1);
  assert.equal(page1.uploads[0].id, first.body.id);
  assert.equal(page1.next, first.body.id);
  const page2 = await memory.listQueuedUploads(filer, { limit: 5, after: page1.next });
  assert.equal(page2.uploads.length, 1);
  assert.equal(page2.uploads[0].id, second.body.id);
  assert.equal(page2.next, null);

  // Mark filed (idempotent) and dropped conflict (409)
  assert.equal(
    (await memory.markUpload(filer, first.body.id, { status: 'filed' })).status,
    'filed',
  );
  assert.equal(
    (await memory.markUpload(filer, first.body.id, { status: 'filed' })).status,
    'filed',
  );
  await assert.rejects(
    memory.markUpload(filer, first.body.id, { status: 'dropped', reason: 'secret scan' }),
    (e) => e.status === 409,
  );
  assert.equal(
    (await memory.markUpload(filer, second.body.id, { status: 'dropped', reason: 'secret scan' }))
      .status,
    'dropped',
  );
});

test('catchup: returns cross-harness notes and uploads newest-first, advances mark per harness, respects dryRun, optional palace query', async () => {
  const pool = new MemPool({ hub_memory_notes: [], hub_memory_uploads: [], hub_memory_marks: [] });
  const audit = new FakeAudit();
  let t = NOW;
  const palaceCalls = [];
  const memory = new HubMemory({
    pool,
    audit,
    config: { enabled: true, callers },
    slug: 'hub',
    now: () => t,
    palace: {
      sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
      namespaceOf: async () => 'hub',
      fetch: async (url) => {
        palaceCalls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            scope: 'hub',
            wing: 'all',
            hits: [
              {
                drawerId: 'd-chat-1',
                wing: 'hub-chat',
                room: 'ops',
                class: 'record',
                date: '2026-10-30',
                text: 'Hub Agent discussed release timing.',
              },
            ],
          }),
        };
      },
    },
  });

  // Claude Code writes a note; Codex writes a session summary
  t = NOW + 1000;
  await memory.note(admin, note({ text: 'Hub Agent uses wing facts for entity cards.' }));
  t = NOW + 2000;
  await memory.upload(admin, {
    kind: 'session-summary',
    harness: 'codex',
    sessionId: 'codex-1030',
    text: 'Decisions: expose hub_memory_kg over MCP.',
  });

  // Antigravity dryRun reads both without advancing its mark
  t = NOW + 3000;
  const dry = await memory.catchup(admin, { harness: 'antigravity', dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.previousMark, null);
  assert.equal(dry.mark, null);
  assert.equal(dry.items.length, 2);
  assert.equal(dry.items[0].store, 'upload');
  assert.equal(dry.items[0].harness, 'codex');
  assert.equal(dry.items[1].store, 'note');
  assert.equal(pool.tables.hub_memory_marks.length, 0);

  // Real catchup advances Antigravity mark and also runs optional hub-wide palace query
  const live = await memory.catchup(admin, {
    harness: 'antigravity',
    query: 'release timing',
    scope: 'hub',
  });
  assert.equal(live.items.length, 2);
  assert.equal(live.mark, new Date(t).toISOString());
  assert.equal(live.palace, 'ok');
  assert.equal(live.palaceHits.length, 1);
  assert.equal(live.palaceHits[0].wing, 'hub-chat');
  assert.equal(live.palaceHits[0].note, HUB_MEMORY_REFERENCE_NOTE);
  assert.match(palaceCalls[0], /scope=hub/);

  // Immediate second catchup for Antigravity sees 0 new items; Codex still has its own independent mark
  t = NOW + 4000;
  const empty = await memory.catchup(admin, { harness: 'antigravity' });
  assert.equal(empty.items.length, 0);
  assert.equal(empty.previousMark, new Date(NOW + 3000).toISOString());
  const codexCatchup = await memory.catchup(admin, { harness: 'codex' });
  assert.equal(codexCatchup.items.length, 2);
});

test('search scope=hub and hub_memory_kg: forwards hub scope/wing and read-only KG queries to hub sidecar only', async () => {
  const pool = new MemPool({ hub_memory_notes: [], hub_memory_uploads: [], hub_memory_marks: [] });
  const audit = new FakeAudit();
  const seen = [];
  const memory = new HubMemory({
    pool,
    audit,
    config: { enabled: true, callers },
    slug: 'hub',
    now: () => NOW,
    palace: {
      sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
      namespaceOf: async (slug) => `ns-${slug}`,
      fetch: async (url) => {
        seen.push(String(url));
        const u = new URL(String(url));
        if (u.pathname === '/memory/search') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              scope: 'hub',
              wing: u.searchParams.get('wing') || 'all',
              hits: [
                {
                  drawerId: 'd-facts-1',
                  wing: 'facts',
                  room: 'projects',
                  class: 'record',
                  date: '2026-10-30',
                  text: 'Project Axle uses single-writer HTTP MemPalace.',
                },
              ],
            }),
          };
        }
        if (u.pathname === '/memory/kg') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              mode: u.searchParams.get('mode'),
              data: { facts: [{ subject: 'axle', predicate: 'uses', object: 'mempalace' }] },
            }),
          };
        }
        throw new Error(`unexpected ${u.pathname}`);
      },
    },
  });

  // Hub-wide search targeting specific Hub Agent wing `facts` skips queued assistant notes/uploads
  const found = await memory.search(admin, {
    query: 'mempalace',
    scope: 'hub',
    wing: 'facts',
    room: 'projects',
  });
  assert.equal(found.scope, 'hub');
  assert.equal(found.wing, 'facts');
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0].wing, 'facts');
  assert.equal(found.hits[0].note, HUB_MEMORY_REFERENCE_NOTE);
  assert.match(
    seen[0],
    /gateway\.ns-hub\.svc:9090\/memory\/search\?.*scope=hub.*wing=facts.*room=projects/,
  );

  // KG query forwards to hub sidecar /memory/kg
  const kgOut = await memory.kg(admin, {
    mode: 'query',
    entity: 'axle',
    asOf: '2026-10-30',
    direction: 'outgoing',
  });
  assert.equal(kgOut.mode, 'query');
  assert.equal(kgOut.data.facts[0].object, 'mempalace');
  assert.equal(kgOut.note, HUB_MEMORY_REFERENCE_NOTE);
  assert.match(
    seen[1],
    /gateway\.ns-hub\.svc:9090\/memory\/kg\?mode=query&entity=axle&as_of=2026-10-30&direction=outgoing/,
  );

  // Route allowlists check
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/memory/uploads'));
  assert.doesNotThrow(() => requireHumanRoute(admin, 'GET', '/api/hub/memory/catchup'));
  assert.doesNotThrow(() => requireHumanRoute(admin, 'GET', '/api/hub/memory/kg'));
  const restricted = {
    kind: 'assistant',
    tier: 'restricted',
    binding: 'hub',
    client: 'axle-responder-claude-code',
  };
  assert.doesNotThrow(() => requireAssistantRoute(restricted, 'POST', '/api/hub/memory/uploads'));
  assert.doesNotThrow(() => requireAssistantRoute(restricted, 'GET', '/api/hub/memory/catchup'));
  assert.doesNotThrow(() => requireAssistantRoute(restricted, 'GET', '/api/hub/memory/kg'));
  assert.throws(
    () => requireAssistantRoute(restricted, 'POST', '/api/hub/memory/uploads/:id/filed'),
    (e) => e.status === 403,
  );
});
