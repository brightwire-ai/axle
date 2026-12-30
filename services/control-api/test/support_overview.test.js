// Hub Support overview, one-click approval, Auto mode fallback, and human-only regression (#95).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { AssistantSettings, MemoryAssistantSettingsStore } from '../src/assistant-settings.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { HttpError } from '../src/http.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { Requests, validateRequestInput } from '../src/requests.js';
import { buildSupportOverview, requiresSupportConfirmation } from '../src/support-overview.js';
import { FakeAudit, FakeDirectives, FakeReqPool } from './fakes.js';

const NOW = Date.parse('2026-12-29T12:00:00.000Z');

const HUB_ADMIN = Object.freeze({
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  client: 'pulse',
  subject: 'admin-1',
  email: 'admin@example.test',
  scopes: ['requests:read', 'requests:approve', 'requests:triage'],
});

const VIEWER = Object.freeze({
  kind: 'human',
  role: 'hub-viewer',
  binding: 'hub',
  subject: 'viewer-1',
  email: 'viewer@example.test',
  scopes: [],
});

const SERVICE = Object.freeze({
  kind: 'service',
  name: 'pulse',
  scopes: ['requests:read'],
});

const ASSISTANT = Object.freeze({
  kind: 'assistant',
  tier: 'restricted',
  clientId: 'haa',
  scopes: ['assistant:plans-read'],
});

const SPOKE = Object.freeze({
  kind: 'tenant',
  slug: 'acme',
  scopes: ['requests:create'],
});

const SONYA = Object.freeze({
  kind: 'hub-agent',
  persona: 'sonya-support',
  binding: 'hub',
  scopes: ['requests:triage', 'requests:read'],
});

function principals() {
  return {
    'tok-admin': HUB_ADMIN,
    'tok-viewer': VIEWER,
    'tok-service': SERVICE,
    'tok-assistant': ASSISTANT,
    'tok-agent': SONYA,
  };
}

async function withServer({ requests, confirmations, audit, assistantSettings }, fn) {
  const router = buildRouter({
    requests,
    confirmations: confirmations || new ConfirmationStore({ now: () => NOW }),
    audit,
    assistantSettings,
    hubSlug: 'hub',
  });
  const handler = createHandler({
    router,
    authenticator: {
      async authenticate(req) {
        const tok = String(req.headers.authorization || '')
          .replace(/^Bearer\s+/i, '')
          .trim();
        const hit = principals()[tok];
        if (!hit) throw new HttpError(401, 'authentication required');
        return hit;
      },
    },
  });
  const srv = createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const call = async (tok, method, path, body = null) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(tok ? { authorization: `Bearer ${tok}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, raw: text };
  };
  try {
    await fn(call);
  } finally {
    srv.close();
  }
}

test('GET /api/hub/support/overview is hub-admin only and returns metadata KPIs without ticket bodies', async () => {
  const SECRET = 'CUSTOMER_PRIVATE_PROMPT_DO_NOT_LEAK';
  const pool = new FakeReqPool({ now: () => NOW });
  const audit = new FakeAudit();
  const requests = new Requests({
    pool,
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    now: () => NOW,
    hubSlug: 'hub',
  });

  const open = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: SECRET,
      payload: { category: 'ops', severity: 'warning', evidence: SECRET },
    }),
    SPOKE,
  );
  const waiting = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: SECRET,
      payload: { category: 'access', urgency: 'green' },
    }),
    SPOKE,
  );
  await requests.addComment(waiting.id, SONYA, { body: 'Looking at this now.' });

  const needs = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: SECRET,
      payload: { category: 'platform-bug', severity: 'critical' },
    }),
    SPOKE,
  );
  await requests.transition(needs.id, 'needs-human', SONYA, 'Needs Admin review');

  const closed = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: SECRET,
      payload: { category: 'ops' },
    }),
    SPOKE,
  );
  await requests.addComment(closed.id, SONYA, { body: 'Resolved on the spoke.' });
  const closedPreview = await requests.preview(closed.id);
  await requests.close(closed.id, SONYA, {
    closeReason: 'no_longer_needed',
    note: 'Resolved on the spoke.',
    payloadHash: closedPreview.payloadHash,
    updatedAt: closedPreview.updatedAt,
  });

  await withServer({ requests, audit }, async (call) => {
    for (const tok of ['tok-viewer', 'tok-service', 'tok-assistant', 'tok-agent']) {
      assert.equal((await call(tok, 'GET', '/api/hub/support/overview')).status, 403);
    }
    assert.equal((await call(null, 'GET', '/api/hub/support/overview')).status, 401);

    const ov = await call('tok-admin', 'GET', '/api/hub/support/overview');
    assert.equal(ov.status, 200);
    assert.equal(ov.raw.includes(SECRET), false, 'overview must not leak ticket bodies');
    assert.equal(ov.body.tickets.length, 4);
    assert.equal(ov.body.kpis.openCount, 3);
    assert.equal(ov.body.kpis.awaitingAdminApproval, 1);
    assert.ok(ov.body.kpis.timeToFirstResponseMs.sample >= 1);
    assert.ok(ov.body.kpis.timeToResolutionMs.sample >= 1);
    assert.equal(typeof ov.body.kpis.timeToFirstResponseMs.median, 'number');
    assert.equal(typeof ov.body.kpis.timeToFirstResponseMs.p90, 'number');
    assert.equal(typeof ov.body.kpis.escalationRate.ratio, 'number');
    assert.ok(ov.body.kpis.resolutionVolume.autoResolved >= 1);

    const needsRow = ov.body.tickets.find((t) => t.id === needs.id);
    assert.equal(needsRow.queueState, 'needs-admin');
    assert.equal(needsRow.status, 'needs-human');
    assert.ok(needsRow.pendingApproval);
    assert.equal(needsRow.summary, undefined);
    assert.equal(needsRow.payload, undefined);

    const alias = await call('tok-admin', 'GET', '/api/hub/support/overview?filter=needs-human');
    assert.equal(alias.status, 200);
    assert.equal(alias.body.tickets.length, 1);
    assert.equal(alias.body.tickets[0].id, needs.id);

    const inProgress = await call(
      'tok-admin',
      'GET',
      '/api/hub/support/overview?filter=in-progress',
    );
    assert.equal(inProgress.status, 200);
    assert.ok(inProgress.body.tickets.some((t) => t.id === waiting.id));

    const resolved = await call('tok-admin', 'GET', '/api/hub/support/overview?filter=resolved');
    assert.equal(
      resolved.body.tickets.some((t) => t.id === closed.id),
      true,
    );
    assert.equal(open.id.length > 0, true);
  });
});

test('buildSupportOverview computes auto vs admin resolution from decidedBy', async () => {
  const pool = new FakeReqPool({ now: () => NOW });
  const audit = new FakeAudit();
  const requests = new Requests({
    pool,
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    now: () => NOW,
    hubSlug: 'hub',
  });
  const auto = await requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'auto close ticket', payload: {} }),
    SPOKE,
  );
  const autoPreview = await requests.preview(auto.id);
  await requests.close(auto.id, SONYA, {
    closeReason: 'no_longer_needed',
    note: 'done by agent',
    payloadHash: autoPreview.payloadHash,
    updatedAt: autoPreview.updatedAt,
  });
  const admin = await requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'admin close ticket', payload: {} }),
    SPOKE,
  );
  await requests.close(admin.id, HUB_ADMIN, {
    closeReason: 'no_longer_needed',
    note: 'done by admin',
  });

  const overview = await buildSupportOverview(requests, {
    commentsFor: (id) => requests.commentsFor(id),
    now: () => NOW,
  });
  assert.equal(overview.kpis.resolutionVolume.autoResolved, 1);
  assert.equal(overview.kpis.resolutionVolume.adminApproved, 1);
});

test('Support one-click approve records the verified admin, surface, time and scope; high-risk still needs confirmation', async () => {
  const pool = new FakeReqPool({ now: () => NOW });
  const audit = new FakeAudit();
  const requests = new Requests({
    pool,
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    now: () => NOW,
    hubSlug: 'hub',
  });
  const confirmations = new ConfirmationStore({ now: () => NOW });

  const routine = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'persona',
      summary: 'add ops persona',
      payload: { id: 'ops', name: 'Ops Desk', model: 'litellm/default' },
    }),
    { kind: 'tenant', slug: 'acme' },
  );
  await requests.transition(routine.id, 'needs-human', SONYA, 'please approve persona');
  assert.equal(requiresSupportConfirmation(await requests.get(routine.id)), false);

  const high = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise monthly budget',
      payload: { monthlyUsd: 200 },
    }),
    { kind: 'tenant', slug: 'acme' },
  );
  await requests.transition(high.id, 'needs-human', SONYA, 'budget needs admin');
  assert.equal(requiresSupportConfirmation(await requests.get(high.id)), true);

  await withServer({ requests, confirmations, audit }, async (call) => {
    for (const tok of ['tok-viewer', 'tok-service', 'tok-assistant']) {
      const refused = await call(tok, 'POST', `/api/requests/${routine.id}/approve`, {
        surface: 'pulse-support',
      });
      assert.equal(refused.status, 403);
    }

    const approved = await call('tok-admin', 'POST', `/api/requests/${routine.id}/approve`, {
      surface: 'pulse-support',
    });
    assert.equal(approved.status, 200);
    const row = await requests.get(routine.id);
    assert.equal(row.approval.kind, 'human');
    assert.equal(row.approval.identity, 'admin@example.test');
    assert.equal(row.approval.surface, 'pulse-support');
    assert.equal(row.approval.scope.requestId, routine.id);
    const auditHit = audit.events.find(
      (e) => e.event === 'request.approved' && e.subject === routine.id,
    );
    assert.ok(auditHit);
    assert.equal(auditHit.data.surface, 'pulse-support');
    assert.equal(auditHit.data.approval.identity, 'admin@example.test');
    assert.ok(auditHit.data.approval.at);

    const unconfirmed = await call('tok-admin', 'POST', `/api/requests/${high.id}/approve`, {
      surface: 'pulse-support',
    });
    assert.equal(unconfirmed.status, 403);
    assert.match(String(unconfirmed.body.error || unconfirmed.raw), /confirmation required/);
  });
});

test('ASSISTANT_AUTO_MODE_LEGACY_FALLBACK: unstored + TICKET_ESCALATION follows the flag; stored always wins', async () => {
  const store = new MemoryAssistantSettingsStore();
  const audit = new FakeAudit();

  const legacyOn = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-legacy',
    legacyAutoMode: true,
    now: () => NOW,
  });
  const on = await legacyOn.get(HUB_ADMIN);
  assert.equal(on.needsAdminAutoMode, true);
  assert.equal(on.source, 'legacy-config');

  const fallbackOff = new AssistantSettings({
    store: new MemoryAssistantSettingsStore(),
    audit,
    deploymentId: 'dep-off',
    legacyAutoMode: false,
    now: () => NOW,
  });
  const off = await fallbackOff.get(HUB_ADMIN);
  assert.equal(off.needsAdminAutoMode, false);
  assert.equal(off.source, 'default');

  const stored = await legacyOn.update(HUB_ADMIN, {
    needsAdminAutoMode: false,
    surface: 'pulse-support',
  });
  assert.equal(stored.source, 'stored');
  assert.equal(stored.needsAdminAutoMode, false);
  const auditHit = audit.events.find((e) => e.event === 'assistant.settings.updated');
  assert.equal(auditHit.data.surface, 'pulse-support');

  const reloaded = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-legacy',
    legacyAutoMode: true,
    now: () => NOW,
  });
  const after = await reloaded.get(HUB_ADMIN);
  assert.equal(after.needsAdminAutoMode, false);
  assert.equal(after.source, 'stored');
});

test('with Auto mode on, a human-only item still never reaches the assistant', async () => {
  const store = new MemoryAssistantSettingsStore();
  const audit = new FakeAudit();
  const queue = new MemoryMentionQueue({ now: () => NOW });
  const settings = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-human-only',
    now: () => NOW,
  });
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: true, surface: 'pulse-admin' });

  const requests = new Requests({
    pool: new FakeReqPool({ now: () => NOW }),
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    mentionQueue: queue,
    assistantSettings: settings,
    deploymentId: 'dep-human-only',
    now: () => NOW,
    hubSlug: 'hub',
  });

  const ticket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Publish the production website now',
      payload: { urgency: 'red' },
    }),
    SPOKE,
  );
  const outcome = await requests.enqueueHubAdminMention(
    await requests.get(ticket.id),
    'hub-agent:sonya-support',
    'human-only publish',
    { decisionText: 'Decision needed: publish production site' },
  );
  // Force a human-only kind through the same enqueue path.
  const gated = await requests.enqueueHubAdminMention(
    {
      id: 'req-site-publish',
      slug: 'acme',
      kind: 'site-publish',
      summary: 'publish',
      status: 'needs-human',
      payload: { sha: 'abcdef1' },
    },
    'hub-agent:sonya-support',
    'site publish',
  );
  assert.equal(gated, 'gated_human_only');
  const pending = await queue.listPending({ limit: 20 });
  assert.equal(
    pending.some(
      (r) => r.requestId === 'req-site-publish' || r.caps?.requestId === 'req-site-publish',
    ),
    false,
    'human-only items must never reach the assistant queue',
  );
  assert.equal(
    outcome === 'gated_human_only' || outcome === 'enqueued' || outcome === 'auto_mode_off',
    true,
  );
});
