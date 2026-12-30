// Hub Support overview, one-click approval, Auto mode fallback, and human-only regression (#95).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { AssistantSettings, MemoryAssistantSettingsStore } from '../src/assistant-settings.js';
import { loadConfig } from '../src/config.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { HttpError } from '../src/http.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { Requests, validateRequestInput } from '../src/requests.js';
import { classifySupportGap } from '../src/support-gap.js';
import { buildSupportOverview, requiresSupportConfirmation } from '../src/support-overview.js';
import { classifyDecisionRouting } from '../src/ticket-routing.js';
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

const HUB_ADMIN_NO_READ = Object.freeze({
  ...HUB_ADMIN,
  subject: 'admin-noread',
  scopes: ['requests:approve'],
});

const HUB_ADMIN_OTHER_CLIENT = Object.freeze({
  ...HUB_ADMIN,
  subject: 'admin-other',
  client: 'other-client',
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
  scopes: ['requests:triage', 'requests:read', 'requests:approve'],
});

const HUB = Object.freeze({
  kind: 'hub',
});

function principals() {
  return {
    'tok-admin': HUB_ADMIN,
    'tok-admin-noread': HUB_ADMIN_NO_READ,
    'tok-admin-other': HUB_ADMIN_OTHER_CLIENT,
    'tok-viewer': VIEWER,
    'tok-service': SERVICE,
    'tok-assistant': ASSISTANT,
    'tok-agent': SONYA,
    'tok-hub': HUB,
  };
}

async function withServer({ requests, confirmations, audit, assistantSettings }, fn) {
  const router = buildRouter({
    requests,
    confirmations: confirmations || new ConfirmationStore({ now: () => NOW }),
    audit,
    assistantSettings,
    mentionQueue: new MemoryMentionQueue(),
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

function makeRequests(now = () => NOW) {
  const pool = new FakeReqPool({ now });
  const audit = new FakeAudit();
  const requests = new Requests({
    pool,
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    now,
    hubSlug: 'hub',
  });
  return { pool, audit, requests };
}

test('GET /api/hub/support/overview is hub-admin only, requires requests:read, and returns exact KPIs', async () => {
  const SECRET = 'CUSTOMER_PRIVATE_PROMPT_DO_NOT_LEAK';
  let now = NOW;
  const { audit, requests } = makeRequests(() => now);

  const open = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: SECRET,
      payload: { category: 'ops', severity: 'warning', evidence: SECRET },
    }),
    SPOKE,
  );
  now = NOW + 60_000;
  const waiting = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: SECRET,
      payload: { category: 'access', urgency: 'green' },
    }),
    SPOKE,
  );
  now = NOW + 180_000;
  await requests.addComment(waiting.id, SONYA, { body: 'Looking at this now.' });

  now = NOW + 240_000;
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

  now = NOW + 300_000;
  const closed = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: SECRET,
      payload: { category: 'ops' },
    }),
    SPOKE,
  );
  now = NOW + 420_000;
  await requests.addComment(closed.id, SONYA, { body: 'Resolved on the spoke.' });
  now = NOW + 480_000;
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
    assert.equal((await call('tok-admin-noread', 'GET', '/api/hub/support/overview')).status, 403);

    const ov = await call('tok-admin', 'GET', '/api/hub/support/overview');
    assert.equal(ov.status, 200);
    assert.equal(ov.raw.includes(SECRET), false, 'overview must not leak ticket bodies');
    assert.equal(ov.body.tickets.length, 4);
    assert.equal(ov.body.kpis.openCount, 3);
    assert.equal(ov.body.kpis.awaitingAdminApproval, 1);
    assert.equal(ov.body.kpis.timeToFirstResponseMs.sample, 2);
    assert.equal(ov.body.kpis.timeToFirstResponseMs.median, 120_000);
    assert.equal(ov.body.kpis.timeToResolutionMs.sample, 1);
    assert.equal(ov.body.kpis.timeToResolutionMs.median, 180_000);
    assert.equal(ov.body.kpis.resolutionVolume.autoResolved, 1);
    assert.equal(ov.body.kpis.resolutionVolume.adminApproved, 0);
    assert.equal(ov.body.kpis.resolutionVolume.other, 0);
    assert.equal(ov.body.kpis.escalationRate.escalated, 0);
    assert.equal(ov.body.kpis.escalationRate.total, 4);
    assert.equal(ov.body.kpis.escalationRate.ratio, 0);
    assert.equal(ov.body.queues.needsAdmin, 1);
    assert.equal(ov.body.queues.escalated, 0);

    const needsRow = ov.body.tickets.find((t) => t.id === needs.id);
    assert.equal(needsRow.queueState, 'needs-admin');
    assert.equal(needsRow.status, 'needs-human');
    assert.ok(needsRow.pendingApproval);
    assert.equal(needsRow.pendingApproval.requiresConfirmationStep, false);
    assert.ok(needsRow.pendingApproval.effect);
    assert.equal(needsRow.pendingApproval.auditStream, 'acme');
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

test('buildSupportOverview counts admin applied separately from a human close', async () => {
  const { requests } = makeRequests();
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
  const humanClose = await requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'admin close ticket', payload: {} }),
    SPOKE,
  );
  await requests.close(humanClose.id, HUB_ADMIN, {
    closeReason: 'no_longer_needed',
    note: 'done by admin',
  });
  const applied = await requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'admin applied ticket', payload: {} }),
    SPOKE,
  );
  await requests.transition(applied.id, 'needs-human', SONYA, 'please resolve');
  const appliedPreview = await requests.preview(applied.id);
  await requests.markAppliedFromSupport(applied.id, HUB_ADMIN, {
    payloadHash: appliedPreview.payloadHash,
    updatedAt: appliedPreview.updatedAt,
    note: 'Reset the stuck queue item and verified the spoke.',
  });

  const overview = await buildSupportOverview(requests, {
    firstHubComments: (ids) => requests.firstHubComments(ids),
    decisionComments: (ids) => requests.decisionComments(ids),
    now: () => NOW,
  });
  assert.equal(overview.kpis.resolutionVolume.autoResolved, 1);
  assert.equal(overview.kpis.resolutionVolume.adminApproved, 1);
  assert.equal(overview.kpis.resolutionVolume.other, 1);
});

test('a forged pulse-support surface never skips confirmation or revision binding', async () => {
  const { audit, requests } = makeRequests();
  const confirmations = new ConfirmationStore({ now: () => NOW });

  const persona = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'persona',
      summary: 'add ops persona',
      payload: { id: 'ops', name: 'Ops Desk', model: 'litellm/default' },
    }),
    { kind: 'tenant', slug: 'acme' },
  );
  await requests.transition(persona.id, 'needs-human', SONYA, 'please approve persona');

  const kinds = [
    [
      'idp-disable',
      validateRequestInput({
        kind: 'idp-disable',
        summary: 'disable idp',
        payload: { provider: 'google' },
      }),
    ],
    [
      'pack-pin',
      validateRequestInput({
        kind: 'pack-pin',
        summary: 'pin pack',
        payload: { releaseId: 'rel-tenant-a-manual', target: 'canary' },
      }),
    ],
    [
      'integration',
      validateRequestInput({
        kind: 'integration',
        summary: 'grant tools',
        payload: { server: 'github', persona: 'main' },
      }),
    ],
  ];
  const gated = [];
  for (const [, input] of kinds) {
    const row = await requests.create('acme', input, { kind: 'tenant', slug: 'acme' });
    await requests.transition(row.id, 'needs-human', SONYA, 'needs admin');
    gated.push(row);
    assert.equal(requiresSupportConfirmation(await requests.get(row.id)), true);
  }

  await withServer({ requests, confirmations, audit }, async (call) => {
    for (const tok of ['tok-viewer', 'tok-service', 'tok-assistant']) {
      const refused = await call(tok, 'POST', `/api/requests/${persona.id}/approve`, {
        surface: 'pulse-support',
      });
      assert.equal(refused.status, 403);
    }

    const forgedPersona = await call('tok-admin', 'POST', `/api/requests/${persona.id}/approve`, {
      surface: 'pulse-support',
    });
    assert.equal(forgedPersona.status, 403);
    assert.match(String(forgedPersona.body.error || forgedPersona.raw), /confirmation required/);

    for (const row of gated) {
      const forged = await call('tok-admin', 'POST', `/api/requests/${row.id}/approve`, {
        surface: 'pulse-support',
      });
      assert.equal(forged.status, 403, row.kind);
      assert.match(String(forged.body.error || forged.raw), /confirmation required/);
      const forgedSupportSurface = await call(
        'tok-admin',
        'POST',
        `/api/hub/support/requests/${row.id}/approve`,
        { surface: 'pulse-support', payloadHash: 'a'.repeat(64), updatedAt: row.updatedAt },
      );
      assert.equal(forgedSupportSurface.status, 403, row.kind);
      const preview = await requests.preview(row.id);
      const supportPath = await call(
        'tok-admin',
        'POST',
        `/api/hub/support/requests/${row.id}/approve`,
        { payloadHash: preview.payloadHash, updatedAt: preview.updatedAt },
      );
      assert.equal(supportPath.status, 403, row.kind);
      assert.match(String(supportPath.body.error || supportPath.raw), /only for support tickets/);
    }
  });
});

test('Support one-click approve is support-only, Pulse-only, and compare-and-set', async () => {
  const { audit, requests } = makeRequests();
  const confirmations = new ConfirmationStore({ now: () => NOW });
  const routine = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'reset a stuck queue item',
      payload: { category: 'ops' },
    }),
    SPOKE,
  );
  await requests.transition(routine.id, 'needs-human', SONYA, 'please approve');
  const preview = await requests.preview(routine.id);
  assert.equal(requiresSupportConfirmation(await requests.get(routine.id)), false);

  await withServer({ requests, confirmations, audit }, async (call) => {
    const forgedSurface = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${routine.id}/approve`,
      {
        surface: 'pulse-support',
        payloadHash: preview.payloadHash,
        updatedAt: preview.updatedAt,
      },
    );
    assert.equal(forgedSurface.status, 403);
    assert.match(String(forgedSurface.body.error || forgedSurface.raw), /derived server-side/);

    const otherClient = await call(
      'tok-admin-other',
      'POST',
      `/api/hub/support/requests/${routine.id}/approve`,
      {
        payloadHash: preview.payloadHash,
        updatedAt: preview.updatedAt,
        note: 'Reset the stuck queue item and verified the spoke.',
      },
    );
    assert.equal(otherClient.status, 403);

    const stale = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${routine.id}/approve`,
      {
        payloadHash: preview.payloadHash,
        updatedAt: '2020-01-01T00:00:00.000Z',
        note: 'Reset the stuck queue item and verified the spoke.',
      },
    );
    assert.equal(stale.status, 409);

    for (const tok of ['tok-hub', 'tok-agent', 'tok-service', 'tok-assistant']) {
      const refused = await call(tok, 'POST', `/api/hub/support/requests/${routine.id}/approve`, {
        payloadHash: preview.payloadHash,
        updatedAt: preview.updatedAt,
        note: 'Reset the stuck queue item and verified the spoke.',
      });
      assert.equal(refused.status, 403, tok);
    }

    const missingNote = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${routine.id}/approve`,
      { payloadHash: preview.payloadHash, updatedAt: preview.updatedAt },
    );
    assert.equal(missingNote.status, 400);

    const openTicket = await requests.create(
      'acme',
      validateRequestInput({ kind: 'support', summary: 'still open', payload: {} }),
      SPOKE,
    );
    const openPreview = await requests.preview(openTicket.id);
    const openRefused = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${openTicket.id}/approve`,
      {
        payloadHash: openPreview.payloadHash,
        updatedAt: openPreview.updatedAt,
        note: 'Reset the stuck queue item and verified the spoke.',
      },
    );
    assert.equal(openRefused.status, 409);

    const gated = await requests.create(
      'acme',
      validateRequestInput({
        kind: 'support',
        summary: 'Delete the production database tables now',
        payload: { urgency: 'red' },
      }),
      SPOKE,
    );
    await requests.transition(gated.id, 'needs-human', SONYA, 'hard limit');
    const gatedPreview = await requests.preview(gated.id);
    assert.equal(requiresSupportConfirmation(await requests.get(gated.id)), true);
    const unconfirmed = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${gated.id}/approve`,
      {
        payloadHash: gatedPreview.payloadHash,
        updatedAt: gatedPreview.updatedAt,
        note: 'Reviewed the hard-limit ticket and recorded the outcome.',
      },
    );
    assert.equal(unconfirmed.status, 403);
    assert.match(String(unconfirmed.body.error || unconfirmed.raw), /confirmation required/);

    const minted = await call('tok-admin', 'POST', '/api/confirmations', {
      action: 'request.applied',
      requestId: gated.id,
    });
    assert.equal(minted.status, 200);
    const accepted = await call(
      'tok-admin',
      'POST',
      `/api/confirmations/${minted.body.id}/accept`,
      {},
    );
    assert.equal(accepted.status, 200);
    const confirmed = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${gated.id}/approve`,
      {
        confirmationId: minted.body.id,
        payloadHash: gatedPreview.payloadHash,
        updatedAt: gatedPreview.updatedAt,
        note: 'Reviewed the hard-limit ticket and recorded the outcome.',
      },
    );
    assert.equal(confirmed.status, 200);
    assert.equal((await requests.get(gated.id)).status, 'applied');

    const approved = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${routine.id}/approve`,
      {
        payloadHash: preview.payloadHash,
        updatedAt: preview.updatedAt,
        note: 'Reset the stuck queue item and verified the spoke.',
      },
    );
    assert.equal(approved.status, 200);
    const row = await requests.get(routine.id);
    assert.equal(row.status, 'applied');
    assert.equal(row.approval.kind, 'human');
    assert.equal(row.approval.identity, 'admin@example.test');
    assert.equal(row.approval.surface, 'pulse-support');
    assert.equal(row.decisionNote, 'Reset the stuck queue item and verified the spoke.');
    assert.equal(row.approval.scope.requestId, routine.id);
    const auditHit = audit.events.find(
      (e) => e.event === 'request.applied' && e.subject === routine.id,
    );
    assert.ok(auditHit);
    assert.equal(auditHit.data.surface, 'pulse-support');
    assert.equal(auditHit.data.approval.identity, 'admin@example.test');
    assert.ok(auditHit.data.approval.at);
  });
});

test('a benign summary with a hard-limit Needs Admin note still requires confirmation', async () => {
  const { audit, requests } = makeRequests();
  const confirmations = new ConfirmationStore({ now: () => NOW });
  const ticket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'reset a stuck queue item',
      payload: { category: 'ops' },
    }),
    SPOKE,
  );
  await requests.transition(
    ticket.id,
    'needs-human',
    SONYA,
    'Decision needed: delete the production database tables now',
  );
  const row = await requests.get(ticket.id);
  assert.equal(requiresSupportConfirmation(row), true);
  const preview = await requests.preview(ticket.id);
  const overview = await buildSupportOverview(requests, {
    firstHubComments: (ids) => requests.firstHubComments(ids),
    decisionComments: (ids) => requests.decisionComments(ids),
    now: () => NOW,
  });
  const listed = overview.tickets.find((t) => t.id === ticket.id);
  assert.equal(listed.pendingApproval.requiresConfirmationStep, true);
  assert.equal(listed.decisionNote, undefined);
  assert.equal(JSON.stringify(overview).includes('delete the production database'), false);

  await withServer({ requests, confirmations, audit }, async (call) => {
    const unconfirmed = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${ticket.id}/approve`,
      {
        payloadHash: preview.payloadHash,
        updatedAt: preview.updatedAt,
        note: 'Reviewed the Needs Admin note and recorded the outcome.',
      },
    );
    assert.equal(unconfirmed.status, 403);
    assert.match(String(unconfirmed.body.error || unconfirmed.raw), /confirmation required/);
  });
});

test('a hard limit that appears only in a decision comment still requires confirmation', async () => {
  const { audit, requests } = makeRequests();
  const confirmations = new ConfirmationStore({ now: () => NOW });
  const ticket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'reset a stuck queue item',
      payload: { category: 'ops' },
    }),
    SPOKE,
  );
  await requests.transition(ticket.id, 'needs-human', SONYA, 'please review');
  await requests.addComment(ticket.id, SONYA, {
    body: 'Decision needed: delete the production database tables now',
  });
  const row = await requests.get(ticket.id);
  assert.equal(requiresSupportConfirmation(row), true);
  const preview = await requests.preview(ticket.id);
  const overview = await buildSupportOverview(requests, {
    firstHubComments: (ids) => requests.firstHubComments(ids),
    decisionComments: (ids) => requests.decisionComments(ids),
    now: () => NOW,
  });
  const listed = overview.tickets.find((t) => t.id === ticket.id);
  assert.equal(listed.pendingApproval.requiresConfirmationStep, true);
  assert.equal(JSON.stringify(overview).includes('delete the production database'), false);

  await withServer({ requests, confirmations, audit }, async (call) => {
    const unconfirmed = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${ticket.id}/approve`,
      {
        payloadHash: preview.payloadHash,
        updatedAt: preview.updatedAt,
        note: 'Reviewed the decision comment and recorded the outcome.',
      },
    );
    assert.equal(unconfirmed.status, 403);
    assert.match(String(unconfirmed.body.error || unconfirmed.raw), /confirmation required/);
    assert.equal((await requests.get(ticket.id)).status, 'needs-human');
  });
});

test('channel mcp cannot skip Support confirmation on a hard-limit ticket', async () => {
  const { audit, requests } = makeRequests();
  const confirmations = new ConfirmationStore({ now: () => NOW });
  const ticket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'reset a stuck queue item',
      payload: { category: 'ops' },
    }),
    SPOKE,
  );
  await requests.transition(
    ticket.id,
    'needs-human',
    SONYA,
    'Decision needed: delete the production database tables now',
  );
  const preview = await requests.preview(ticket.id);
  await withServer({ requests, confirmations, audit }, async (call) => {
    const refused = await call(
      'tok-admin',
      'POST',
      `/api/hub/support/requests/${ticket.id}/approve`,
      {
        channel: 'mcp',
        payloadHash: preview.payloadHash,
        updatedAt: preview.updatedAt,
        note: 'Reviewed the Needs Admin note and recorded the outcome.',
      },
    );
    assert.equal(refused.status, 403);
    assert.match(String(refused.body.error || refused.raw), /channel is derived server-side/);
    assert.equal((await requests.get(ticket.id)).status, 'needs-human');
  });
});

test('a long benign decision history cannot hide a hard-limit Needs Admin note', async () => {
  const { requests } = makeRequests();
  const ticket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'reset a stuck queue item',
      payload: { category: 'ops' },
    }),
    SPOKE,
  );
  await requests.transition(
    ticket.id,
    'needs-human',
    SONYA,
    'Decision needed: delete the production database tables now',
  );
  const filler = `Decision needed: routine follow-up ${'ok '.repeat(1200)}`.slice(0, 3900);
  for (let i = 0; i < 9; i += 1) {
    await requests.addComment(ticket.id, SONYA, { body: filler });
  }
  assert.equal(requiresSupportConfirmation(await requests.get(ticket.id)), true);
  const overview = await buildSupportOverview(requests, {
    firstHubComments: (ids) => requests.firstHubComments(ids),
    decisionComments: (ids) => requests.decisionComments(ids),
    now: () => NOW,
  });
  const listed = overview.tickets.find((t) => t.id === ticket.id);
  assert.equal(listed.pendingApproval.requiresConfirmationStep, true);
});

test('non-Pulse approve records surface unspecified', async () => {
  const { audit, requests } = makeRequests();
  const confirmations = new ConfirmationStore({ now: () => NOW });
  const persona = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'persona',
      summary: 'add ops persona',
      payload: { id: 'ops', name: 'Ops Desk', model: 'litellm/default' },
    }),
    { kind: 'tenant', slug: 'acme' },
  );
  await requests.transition(persona.id, 'needs-human', SONYA, 'please approve persona');
  await withServer({ requests, confirmations, audit }, async (call) => {
    const minted = await call('tok-admin-other', 'POST', '/api/confirmations', {
      action: 'request.approve',
      requestId: persona.id,
    });
    assert.equal(minted.status, 200);
    await call('tok-admin-other', 'POST', `/api/confirmations/${minted.body.id}/accept`, {});
    const approved = await call('tok-admin-other', 'POST', `/api/requests/${persona.id}/approve`, {
      confirmationId: minted.body.id,
    });
    assert.equal(approved.status, 200);
    const row = await requests.get(persona.id);
    assert.equal(row.approval.surface, 'unspecified');
  });
});

test('ASSISTANT_AUTO_MODE_LEGACY_FALLBACK: loadConfig drives the unstored fallback; stored always wins', async () => {
  const cfgBase = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
    TICKET_ESCALATION: 'assistant',
  };
  const onCfg = loadConfig(cfgBase);
  assert.equal(onCfg.assistantAutoModeLegacyFallback, true);
  const offCfg = loadConfig({ ...cfgBase, ASSISTANT_AUTO_MODE_LEGACY_FALLBACK: 'false' });
  assert.equal(offCfg.assistantAutoModeLegacyFallback, false);

  const store = new MemoryAssistantSettingsStore();
  const audit = new FakeAudit();
  const legacyOn = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-legacy',
    legacyAutoMode: onCfg.ticketEscalation === 'assistant' && onCfg.assistantAutoModeLegacyFallback,
    now: () => NOW,
  });
  const on = await legacyOn.get(HUB_ADMIN);
  assert.equal(on.needsAdminAutoMode, true);
  assert.equal(on.source, 'legacy-config');

  const fallbackOff = new AssistantSettings({
    store: new MemoryAssistantSettingsStore(),
    audit,
    deploymentId: 'dep-off',
    legacyAutoMode:
      offCfg.ticketEscalation === 'assistant' && offCfg.assistantAutoModeLegacyFallback,
    now: () => NOW,
  });
  const off = await fallbackOff.get(HUB_ADMIN);
  assert.equal(off.needsAdminAutoMode, false);

  const stored = await legacyOn.update(HUB_ADMIN, {
    needsAdminAutoMode: false,
    surface: 'pulse-support',
  });
  assert.equal(stored.source, 'stored');
  assert.equal(stored.needsAdminAutoMode, false);
  const auditHit = audit.events.find((e) => e.event === 'assistant.settings.updated');
  assert.equal(auditHit.data.surface, 'pulse-support');

  const unspecified = await legacyOn.update(HUB_ADMIN_OTHER_CLIENT, {
    needsAdminAutoMode: true,
  });
  assert.equal(unspecified.needsAdminAutoMode, true);
  const unspecifiedHit = audit.events
    .filter((e) => e.event === 'assistant.settings.updated')
    .at(-1);
  assert.equal(unspecifiedHit.data.surface, 'unspecified');

  const reloaded = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-legacy',
    legacyAutoMode: true,
    now: () => NOW,
  });
  const after = await reloaded.get(HUB_ADMIN);
  assert.equal(after.needsAdminAutoMode, true);
  assert.equal(after.source, 'stored');
});

test('with Auto mode on, a hard-limit support ticket never reaches the assistant', async () => {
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
      summary: 'Delete the production database tables now',
      payload: { urgency: 'red' },
    }),
    SPOKE,
  );
  const gap = classifySupportGap(await requests.get(ticket.id));
  assert.equal(gap.action, 'park');
  assert.equal(gap.reason, 'delete');
  const routing = classifyDecisionRouting(await requests.get(ticket.id));
  assert.equal(routing.gated, true);
  assert.match(routing.reason, /hard_limit:delete/);

  const outcome = await requests.enqueueHubAdminMention(
    await requests.get(ticket.id),
    'hub-agent:sonya-support',
    'hard-limit delete',
    { decisionText: 'Decision needed: delete production tables' },
  );
  assert.equal(outcome, 'gated_human_only');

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
      (r) =>
        r.requestId === ticket.id ||
        r.caps?.requestId === ticket.id ||
        r.requestId === 'req-site-publish' ||
        r.caps?.requestId === 'req-site-publish',
    ),
    false,
    'hard-limit and human-only items must never reach the assistant queue',
  );
});
