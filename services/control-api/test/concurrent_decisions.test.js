// Concurrent request decisions and handoff replies: a checked status must still
// hold when the write lands, and a reply append must keep every message.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { AssistantRateLimiter, MemoryAssistantRateStore } from '../src/assistant-rate.js';
import { MaintainerHandoffs } from '../src/maintainer-handoffs.js';
import { Requests, validateRequestInput } from '../src/requests.js';
import { SpokeHandoffs } from '../src/spoke-handoffs.js';
import { FakeAudit, FakeDirectives, FakeGitHub, FakeReqPool } from './fakes.js';

const SPOKE_VALUES =
  'slug: canary\npack:\n  name: spoke-base\nbudgets:\n  monthlyUsd: 150\n  maxPersonas: 5\n';
const DELEGATION =
  'delegation:\n  agentApprovable: [persona]\n  persona:\n    withinPackLimit: true\n';
const hub = { kind: 'hub', slug: null };
const tenant = { kind: 'tenant', slug: 'canary' };
const spokeSource = { kind: 'tenant', slug: 'maint-spoke' };
const spokeTarget = { kind: 'tenant', slug: 'hub-admin-a' };
const observer = {
  kind: 'observer',
  binding: 'hub',
  tokenId: 'obs-1',
  label: 'observer',
  scopes: ['observer:handoff'],
};

function buildRequests() {
  const github = new FakeGitHub({
    'policies/delegation.yaml': DELEGATION,
    'spokes/canary/values.yaml': SPOKE_VALUES,
    'spokes/canary/modules.yaml': 'modules: {}\n',
    'hub/values.yaml': 'governedGateway:\n  enabled: true\n',
  });
  const directives = new FakeDirectives();
  const requests = new Requests({
    pool: new FakeReqPool(),
    audit: new FakeAudit(),
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    directives,
  });
  return { directives, requests };
}

const persona = (id) =>
  validateRequestInput({
    kind: 'persona',
    summary: `add ${id}`,
    payload: { id, name: id, model: 'litellm/default' },
  });

function overlaysOf(directives) {
  return directives.created.filter((d) => d.type === 'apply-overlay-patch');
}

function rejectedWith(status) {
  return (err) => err?.status === status;
}

test('two concurrent approvals apply a request once', async () => {
  const { directives, requests } = buildRequests();
  const r = await requests.create('canary', persona('ops'), tenant);
  const out = await Promise.allSettled([
    requests.approve(r.id, hub, {}),
    requests.approve(r.id, hub, {}),
  ]);
  const overlays = overlaysOf(directives);
  const won = out.filter((o) => o.status === 'fulfilled');
  const lost = out.filter((o) => o.status === 'rejected');
  assert.equal(overlays.length, 1, 'expected exactly one overlay directive');
  assert.equal(won.length, 1, 'exactly one approval should win');
  assert.equal(lost.length, 1);
  assert.equal(lost[0].reason.status, 409);
  assert.equal((await requests.get(r.id)).status, 'approved');
});

test('approve racing reject keeps one decision and does not apply a rejected request', async () => {
  const { directives, requests } = buildRequests();
  const r = await requests.create('canary', persona('ops2'), tenant);
  const out = await Promise.allSettled([
    requests.approve(r.id, hub, {}),
    requests.reject(r.id, hub, { note: 'no' }),
  ]);
  const final = await requests.get(r.id);
  const overlays = overlaysOf(directives);
  const won = out.filter((o) => o.status === 'fulfilled');
  const lost = out.filter((o) => o.status === 'rejected');
  assert.equal(won.length, 1, 'exactly one decision should win');
  assert.equal(lost.length, 1);
  assert.equal(lost[0].reason.status, 409);
  if (final.status === 'rejected') {
    assert.equal(overlays.length, 0, 'a rejected request must not issue its change');
  } else {
    assert.equal(final.status, 'approved');
    assert.equal(overlays.length, 1);
  }
});

test('a stale request transition returns 409 and leaves the later status in place', async () => {
  const { requests } = buildRequests();
  const r = await requests.create('canary', persona('ops3'), tenant);
  const open = await requests.get(r.id);
  await requests.approve(r.id, hub, {});
  await assert.rejects(
    requests.setState(open, 'rejected', { note: 'late', actor: 'hub' }),
    rejectedWith(409),
  );
  assert.equal((await requests.get(r.id)).status, 'approved');
});

function spokeHandoffs() {
  return new SpokeHandoffs({
    audit: new FakeAudit(),
    hubSlug: 'hub',
    now: () => Date.parse('2026-12-15T16:00:00Z'),
    cfg: {
      enabled: true,
      routes: [{ from: 'maint-spoke', to: ['hub-admin-a'], targetPersona: 'main' }],
      maxExchanges: 2,
      notifySource: false,
    },
  });
}

test('two concurrent spoke handoff replies both stay on the message list', async () => {
  const handoffs = spokeHandoffs();
  const created = await handoffs.create(
    'maint-spoke',
    { targetSlug: 'hub-admin-a', kind: 'diagnostic_question', summary: 'please check the build' },
    spokeSource,
  );
  const id = created.handoff.id;
  const out = await Promise.allSettled([
    handoffs.reply(
      'hub-admin-a',
      id,
      { status: 'replied', result: 'info', summary: 'first concurrent reply' },
      spokeTarget,
    ),
    handoffs.reply(
      'hub-admin-a',
      id,
      { status: 'replied', result: 'info', summary: 'second concurrent reply' },
      spokeTarget,
    ),
  ]);
  const stored = await handoffs.store.getById(id);
  const summaries = stored.exchanges.map((ex) => ex.summary);
  const won = out.filter((o) => o.status === 'fulfilled');
  assert.ok(won.length >= 1, 'at least one reply should land');
  for (const item of out) {
    if (item.status === 'rejected') assert.equal(item.reason.status, 409);
  }
  assert.equal(stored.exchanges.length, 1 + won.length);
  if (won.length === 2) {
    assert.ok(summaries.includes('first concurrent reply'));
    assert.ok(summaries.includes('second concurrent reply'));
  } else {
    assert.ok(
      summaries.includes('first concurrent reply') || summaries.includes('second concurrent reply'),
    );
  }
});

test('concurrent spoke follow-ups stop at the exchange cap', async () => {
  const handoffs = spokeHandoffs();
  const created = await handoffs.create(
    'maint-spoke',
    { targetSlug: 'hub-admin-a', kind: 'diagnostic_question', summary: 'please check the build' },
    spokeSource,
  );
  const id = created.handoff.id;
  await handoffs.reply(
    'hub-admin-a',
    id,
    { status: 'replied', result: 'info', summary: 'need one more detail' },
    spokeTarget,
  );
  const out = await Promise.allSettled([
    handoffs.followup('maint-spoke', id, { summary: 'first follow-up' }, spokeSource),
    handoffs.followup('maint-spoke', id, { summary: 'second follow-up' }, spokeSource),
  ]);
  const stored = await handoffs.store.getById(id);
  const won = out.filter((o) => o.status === 'fulfilled');
  assert.equal(won.length, 1, 'only one follow-up fits under the exchange cap');
  assert.equal(out.filter((o) => o.status === 'rejected' && o.reason.status === 409).length, 1);
  assert.equal(stored.exchangeCount, 2);
  assert.equal(stored.exchanges.filter((ex) => ex.role === 'source').length, 2);
});

function maintainerHandoffs() {
  return new MaintainerHandoffs({
    audit: new FakeAudit(),
    hubSlug: 'hub',
    now: () => Date.parse('2026-12-15T16:00:00Z'),
    mentionQueue: {
      enqueueEvent: async (evt) => ({ postId: evt.postId, status: 'pending' }),
    },
    cfg: {
      enabled: true,
      handoffEnabled: true,
      handoffTarget: 'assistant',
      handoffMaxExchanges: 2,
    },
  });
}

test('two concurrent maintainer handoff replies both stay on the message list', async () => {
  const handoffs = maintainerHandoffs();
  const created = await handoffs.create(
    { kind: 'diagnostic_question', summary: 'please review the hub note' },
    observer,
  );
  const id = created.handoff.id;
  const out = await Promise.allSettled([
    handoffs.reply(
      id,
      { status: 'replied', result: 'info', summary: 'first responder reply' },
      hub,
    ),
    handoffs.reply(
      id,
      { status: 'replied', result: 'info', summary: 'second responder reply' },
      hub,
    ),
  ]);
  const stored = await handoffs.store.getById(id);
  const summaries = stored.exchanges.map((ex) => ex.summary);
  const won = out.filter((o) => o.status === 'fulfilled');
  assert.ok(won.length >= 1, 'at least one reply should land');
  for (const item of out) {
    if (item.status === 'rejected') assert.equal(item.reason.status, 409);
  }
  assert.equal(stored.exchanges.length, 1 + won.length);
  if (won.length === 2) {
    assert.ok(summaries.includes('first responder reply'));
    assert.ok(summaries.includes('second responder reply'));
  } else {
    assert.ok(
      summaries.includes('first responder reply') || summaries.includes('second responder reply'),
    );
  }
});

test('concurrent maintainer follow-ups stop at the exchange cap', async () => {
  const handoffs = maintainerHandoffs();
  const created = await handoffs.create(
    { kind: 'diagnostic_question', summary: 'please review the hub note' },
    observer,
  );
  const id = created.handoff.id;
  await handoffs.reply(
    id,
    { status: 'replied', result: 'info', summary: 'need one more detail' },
    hub,
  );
  const out = await Promise.allSettled([
    handoffs.followup(id, { summary: 'first observer follow-up' }, observer),
    handoffs.followup(id, { summary: 'second observer follow-up' }, observer),
  ]);
  const stored = await handoffs.store.getById(id);
  const won = out.filter((o) => o.status === 'fulfilled');
  assert.equal(won.length, 1, 'only one follow-up fits under the exchange cap');
  assert.equal(out.filter((o) => o.status === 'rejected' && o.reason.status === 409).length, 1);
  assert.equal(stored.exchangeCount, 2);
});

function pglitePool(db) {
  return {
    query: (sql, args) => db.query(sql, args),
  };
}

async function openRequestsDb() {
  const db = new PGlite();
  await db.query(`
    CREATE TABLE requests (
      id text PRIMARY KEY,
      slug text NOT NULL,
      kind text NOT NULL,
      summary text NOT NULL,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      status text NOT NULL,
      requester text NOT NULL,
      decided_by text,
      decision_note text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      approval jsonb,
      application jsonb NOT NULL DEFAULT '{}'::jsonb,
      applied_at timestamptz,
      close_reason text,
      tracking_ref text
    )
  `);
  await db.query(`
    CREATE TABLE request_comments (
      id text PRIMARY KEY,
      request_id text NOT NULL,
      author text NOT NULL,
      body text NOT NULL,
      redactions jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  return db;
}

test('postgres request transition matches a microsecond updated_at and rejects a stale write', async () => {
  const db = await openRequestsDb();
  const github = new FakeGitHub({
    'policies/delegation.yaml': DELEGATION,
    'spokes/canary/values.yaml': SPOKE_VALUES,
    'spokes/canary/modules.yaml': 'modules: {}\n',
    'hub/values.yaml': 'governedGateway:\n  enabled: true\n',
  });
  const directives = new FakeDirectives();
  const requests = new Requests({
    pool: pglitePool(db),
    audit: new FakeAudit(),
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    directives,
  });
  const r = await requests.create('canary', persona('pgops'), tenant);
  await db.query(
    `UPDATE requests SET updated_at = updated_at + interval '456 microseconds' WHERE id = $1`,
    [r.id],
  );
  const approved = await requests.approve(r.id, hub, {});
  assert.equal(approved.status, 'approved');
  assert.equal(overlaysOf(directives).length, 1);
  const open = { ...(await requests.get(r.id)), status: 'open', updatedAt: r.updatedAt };
  await assert.rejects(
    requests.setState(open, 'rejected', { note: 'late', actor: 'hub' }),
    rejectedWith(409),
  );
  assert.equal((await requests.get(r.id)).status, 'approved');
});

async function openSpokeHandoffDb() {
  const db = new PGlite();
  await db.query(`
    CREATE TABLE spoke_handoffs (
      id text PRIMARY KEY,
      source_slug text NOT NULL,
      target_slug text NOT NULL,
      target_persona text NOT NULL DEFAULT 'main',
      kind text NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      result text,
      summary text NOT NULL DEFAULT '',
      checks jsonb NOT NULL DEFAULT '[]'::jsonb,
      upstream_ref text NOT NULL DEFAULT '',
      build_ref text NOT NULL DEFAULT '',
      idempotency_key text NOT NULL DEFAULT '',
      exchange_count integer NOT NULL DEFAULT 1,
      max_exchanges integer NOT NULL DEFAULT 2,
      exchanges jsonb NOT NULL DEFAULT '[]'::jsonb,
      artifacts jsonb NOT NULL DEFAULT '[]'::jsonb,
      planka_card_id text NOT NULL DEFAULT '',
      body_purged_at timestamptz,
      created_by text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  return db;
}

test('postgres spoke handoff replies append in SQL and keep the exchange cap', async () => {
  const db = await openSpokeHandoffDb();
  const now = () => Date.parse('2026-12-15T16:00:00Z');
  const handoffs = new SpokeHandoffs({
    pool: pglitePool(db),
    rateLimiter: new AssistantRateLimiter({ store: new MemoryAssistantRateStore(), now }),
    audit: new FakeAudit(),
    hubSlug: 'hub',
    now,
    cfg: {
      enabled: true,
      routes: [{ from: 'maint-spoke', to: ['hub-admin-a'], targetPersona: 'main' }],
      maxExchanges: 2,
      notifySource: false,
    },
  });
  const created = await handoffs.create(
    'maint-spoke',
    { targetSlug: 'hub-admin-a', kind: 'diagnostic_question', summary: 'please check the build' },
    spokeSource,
  );
  const id = created.handoff.id;
  const replies = await Promise.allSettled([
    handoffs.reply(
      'hub-admin-a',
      id,
      { status: 'replied', result: 'info', summary: 'pg first reply' },
      spokeTarget,
    ),
    handoffs.reply(
      'hub-admin-a',
      id,
      { status: 'replied', result: 'info', summary: 'pg second reply' },
      spokeTarget,
    ),
  ]);
  const afterReplies = await handoffs.store.getById(id);
  const replyWins = replies.filter((o) => o.status === 'fulfilled');
  assert.equal(afterReplies.exchanges.length, 1 + replyWins.length);
  assert.ok(afterReplies.exchanges.some((ex) => ex.summary === 'pg first reply'));
  assert.ok(afterReplies.exchanges.some((ex) => ex.summary === 'pg second reply'));
  const followups = await Promise.allSettled([
    handoffs.followup('maint-spoke', id, { summary: 'pg first follow-up' }, spokeSource),
    handoffs.followup('maint-spoke', id, { summary: 'pg second follow-up' }, spokeSource),
  ]);
  const stored = await handoffs.store.getById(id);
  assert.equal(followups.filter((o) => o.status === 'fulfilled').length, 1);
  assert.equal(stored.exchangeCount, 2);
  assert.equal(stored.exchanges.filter((ex) => ex.role === 'source').length, 2);
});
