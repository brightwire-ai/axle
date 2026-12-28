// Issue #2405 acceptance suite:
// HubPulse Admin -> Hub Admin Assistant setup with per-deployment Auto mode for Needs Admin work.
//
// Covers every acceptance check from #2405:
// 1. Two deployments (`dep-a` Auto ON, `dep-b` Auto OFF / unconfigured default OFF):
//    strict isolation, persistence across fresh instance / reload (Memory + Pg stores),
//    and rejection (401/403) of unauthorized callers (unauthenticated, viewer, spoke,
//    observer, service token, hub-agent, assistant poller/restricted tokens, cross-deployment).
// 2. Both modes (`off` and `on`) on a Hub ticket (legacy wire `needs-human` status) AND on
//    a standalone Planka card in `Needs Admin` (plus legacy `Needs Human` / `Human Review`).
// 3. Mirrored Hub ticket + Planka card + duplicate events -> exact 1 outcome (zero duplicate
//    queue rows or duplicate notifications).
// 4. Enqueue while Auto ON, then turn Auto OFF before claim/action -> recheck holds the item
//    across list, wait, ack, getTurn, and webhook sweep so the assistant does NOT act and the
//    pending decision stays with the admin (`assistant.needs_admin.held_auto_off` audited).
// 5. Protected decisions (hard limit, excluded tenant, human-only kind, protected card label)
//    with Auto ON -> STILL require explicit human approval (0 assistant queue rows).
// 6. Scheduled sweeps (`TicketFollowup` + `HubTicketsBoardReconciler` + `FastPath`) enforce
//    Auto OFF vs Auto ON server-side.
// 7. Audit records written for mode changes and assistant auto-mode actions/holds.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  AssistantSettings,
  MemoryAssistantSettingsStore,
  NeedsAdminCoordinator,
  PgAssistantSettingsStore,
} from '../src/assistant-settings.js';
import { FastPath } from '../src/fastpath.js';
import { HttpError } from '../src/http.js';
import { HubTicketsBoardReconciler } from '../src/hub-tickets-board.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { createMentionHook, DEFAULT_MENTION_QUEUE_CALLERS } from '../src/mention-router.js';
import { Requests, validateRequestInput } from '../src/requests.js';
import { TicketFollowup } from '../src/ticket-followup.js';
import { FakeAudit, FakeDirectives, FakeReqPool } from './fakes.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-20T00:00:00.000Z');

const HUB_ADMIN = Object.freeze({
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  client: 'pulse',
  subject: 'admin-1',
  email: 'admin@example.com',
  scopes: ['requests:read', 'requests:approve'],
});

const SPOKE_USER = Object.freeze({
  kind: 'tenant',
  slug: 'acme',
  persona: 'main',
});

const SONYA = Object.freeze({
  kind: 'hub-agent',
  persona: 'sonya-support',
  role: 'support',
  scopes: ['requests:triage'],
});

const POLLER = Object.freeze({
  kind: 'service-account',
  client: 'axle-responder-codex',
  subject: 'service-account:axle-responder-codex',
  scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
});

const QUEUE_CALLERS = Object.freeze([
  ...DEFAULT_MENTION_QUEUE_CALLERS,
  {
    kind: 'service-account',
    clientId: 'axle-responder-codex',
    responder: 'codex',
    scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
  },
]);

function makeMentionApi(
  store,
  { assistantSettings, audit, deploymentId = 'dep-a', now = () => NOW },
) {
  return new MentionQueueApi({
    store,
    audit,
    assistantSettings,
    deploymentId,
    hubSlug: deploymentId,
    now,
    sleep: async () => {},
    fetchImpl: async () => {
      throw new Error('Mattermost must not be called in Needs Admin tests');
    },
    config: {
      enabled: true,
      queue: {
        callers: QUEUE_CALLERS,
        maxWaitSeconds: 0,
        retentionHours: 168,
        claimTimeoutSeconds: 600,
      },
      rules: [
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          responders: [{ name: 'codex', route: { type: 'queue' }, priority: 1, afterSeconds: 0 }],
        },
      ],
    },
  });
}

function makeFakeSettingsPool() {
  const table = new Map();
  return {
    table,
    async query(sql, params = []) {
      if (/SELECT deployment_id, needs_admin_auto_mode/i.test(sql)) {
        const row = table.get(params[0]);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/INSERT INTO hub_assistant_settings/i.test(sql)) {
        const row = {
          deployment_id: params[0],
          needs_admin_auto_mode: Boolean(params[1]),
          updated_by: params[2],
          updated_at: params[3],
        };
        table.set(params[0], row);
        return { rows: [row], rowCount: 1 };
      }
      throw new Error(`unexpected SQL in fake settings pool: ${sql}`);
    },
  };
}

test('per-deployment isolation, default OFF, persistence across reload, Pg store, and unauthorized rejection (401/403)', async () => {
  const sharedStore = new MemoryAssistantSettingsStore();
  const auditA = new FakeAudit();
  const auditB = new FakeAudit();

  // Unconfigured deployments default to Auto mode OFF.
  const depA = new AssistantSettings({
    store: sharedStore,
    audit: auditA,
    deploymentId: 'dep-a',
    now: () => NOW,
  });
  const depB = new AssistantSettings({
    store: sharedStore,
    audit: auditB,
    deploymentId: 'dep-b',
    now: () => NOW,
  });

  const initialA = await depA.get(HUB_ADMIN);
  const initialB = await depB.get(HUB_ADMIN);
  assert.equal(initialA.deploymentId, 'dep-a');
  assert.equal(initialA.needsAdminAutoMode, false);
  assert.equal(initialA.effectiveMode, 'off');
  assert.equal(initialA.configured, false);
  assert.equal(initialA.source, 'default');
  assert.equal(initialB.deploymentId, 'dep-b');
  assert.equal(initialB.needsAdminAutoMode, false);
  assert.equal(initialB.source, 'default');
  assert.match(initialA.behavior.off, /never triggers an assistant response/i);
  assert.match(initialA.behavior.on, /existing authority/i);
  assert.match(initialA.behavior.permissionsNote, /no additional permissions/i);

  // Turn dep-a ON while leaving dep-b unconfigured (OFF).
  const updatedA = await depA.update(HUB_ADMIN, { needsAdminAutoMode: true });
  assert.equal(updatedA.needsAdminAutoMode, true);
  assert.equal(updatedA.effectiveMode, 'on');
  assert.equal(updatedA.configured, true);
  assert.equal(updatedA.source, 'stored');
  assert.equal(updatedA.updatedBy, 'human:admin@example.com via pulse');
  assert.equal(updatedA.updatedAt, new Date(NOW).toISOString());

  // Audit recorded for mode change.
  const modeAudits = auditA.events.filter((e) => e.event === 'assistant.settings.updated');
  assert.equal(modeAudits.length, 1);
  assert.equal(modeAudits[0].actor, 'human:admin@example.com via pulse');
  assert.equal(modeAudits[0].subject, 'dep-a');
  assert.equal(modeAudits[0].data.previousMode, 'off');
  assert.equal(modeAudits[0].data.newMode, 'on');

  // Strict deployment isolation: dep-b stays OFF; fresh instances after simulated reload persist state.
  const depAReloaded = new AssistantSettings({
    store: sharedStore,
    audit: auditA,
    deploymentId: 'dep-a',
    now: () => NOW + 1000,
  });
  const depBReloaded = new AssistantSettings({
    store: sharedStore,
    audit: auditB,
    deploymentId: 'dep-b',
    now: () => NOW + 1000,
  });
  assert.equal((await depAReloaded.get(HUB_ADMIN)).needsAdminAutoMode, true);
  assert.equal((await depAReloaded.get(HUB_ADMIN)).source, 'stored');
  assert.equal((await depBReloaded.get(HUB_ADMIN)).needsAdminAutoMode, false);
  assert.equal((await depBReloaded.get(HUB_ADMIN)).source, 'default');

  // Legacy TICKET_ESCALATION=assistant fleet config defaults to Auto ON (source: 'legacy-config')
  // without a stored row, and explicit admin PUT overrides it to false (source: 'stored').
  const depLegacy = new AssistantSettings({
    store: sharedStore,
    audit: auditA,
    deploymentId: 'dep-legacy',
    legacyAutoMode: true,
    now: () => NOW,
  });
  const legacyInitial = await depLegacy.get(HUB_ADMIN);
  assert.equal(legacyInitial.needsAdminAutoMode, true);
  assert.equal(legacyInitial.effectiveMode, 'on');
  assert.equal(legacyInitial.configured, true);
  assert.equal(legacyInitial.source, 'legacy-config');

  const legacyOverridden = await depLegacy.update(HUB_ADMIN, { needsAdminAutoMode: false });
  assert.equal(legacyOverridden.needsAdminAutoMode, false);
  assert.equal(legacyOverridden.effectiveMode, 'off');
  assert.equal(legacyOverridden.source, 'stored');

  const depLegacyReloaded = new AssistantSettings({
    store: sharedStore,
    audit: auditA,
    deploymentId: 'dep-legacy',
    legacyAutoMode: true,
    now: () => NOW + 2000,
  });
  const legacyAfterReload = await depLegacyReloaded.get(HUB_ADMIN);
  assert.equal(legacyAfterReload.needsAdminAutoMode, false);
  assert.equal(legacyAfterReload.source, 'stored');

  // PgAssistantSettingsStore persistence + isolation across two deployments.
  const pgPool = makeFakeSettingsPool();
  const pgA = new AssistantSettings({
    store: new PgAssistantSettingsStore(pgPool),
    audit: auditA,
    deploymentId: 'pg-a',
    now: () => NOW,
  });
  const pgB = new AssistantSettings({
    store: new PgAssistantSettingsStore(pgPool),
    audit: auditB,
    deploymentId: 'pg-b',
    now: () => NOW,
  });
  await pgA.update(HUB_ADMIN, { needsAdminAutoMode: true });
  const pgAReloaded = new AssistantSettings({
    store: new PgAssistantSettingsStore(pgPool),
    deploymentId: 'pg-a',
  });
  assert.equal((await pgAReloaded.get(HUB_ADMIN)).needsAdminAutoMode, true);
  assert.equal((await pgB.get(HUB_ADMIN)).needsAdminAutoMode, false);

  // HTTP route authz: authorized human hub-admin succeeds; every unauthorized caller fails closed!
  const principalsByToken = new Map([
    ['tok-admin', HUB_ADMIN],
    ['tok-viewer', { kind: 'human', role: 'viewer', binding: 'hub', email: 'viewer@example.com' }],
    [
      'tok-spoke-admin',
      { kind: 'human', role: 'spoke-admin', binding: 'acme', email: 'spoke@example.com' },
    ],
    ['tok-spoke', SPOKE_USER],
    [
      'tok-observer',
      { kind: 'observer', binding: 'hub', subject: 'obs-1', scopes: ['audit:read'] },
    ],
    ['tok-hub-service', { kind: 'hub', scopes: ['*'] }],
    ['tok-hub-agent', SONYA],
    [
      'tok-assistant-poller',
      { kind: 'assistant', tier: 'poller', binding: 'hub', client: 'poller' },
    ],
    [
      'tok-assistant-restricted',
      {
        kind: 'assistant',
        tier: 'restricted',
        binding: 'hub',
        client: 'worker',
        session: { rowId: 'r1' },
      },
    ],
  ]);

  const router = buildRouter({
    assistantSettings: depAReloaded,
    audit: auditA,
    db: { query: async () => ({ rows: [] }) },
    tenants: { list: async () => [] },
    tokens: {},
    directives: {},
    telemetry: {},
    requests: {},
  });
  const server = createServer(
    createHandler({
      router,
      authenticator: {
        async authenticate(req) {
          const auth = String(req.headers.authorization || '');
          const tok = auth.replace(/^Bearer\s+/i, '').trim();
          const principal = tok ? principalsByToken.get(tok) : null;
          if (!principal) throw new HttpError(401, 'authentication required');
          return principal;
        },
      },
      audit: auditA,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async ({ method, url, headers = {}, body = undefined }) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const parsed = await res.json().catch(() => null);
    return { status: res.status, json: () => parsed };
  };

  try {
    // Unauthenticated -> 401
    const unauthGet = await req({
      method: 'GET',
      url: '/api/hub/admin/assistant/settings',
    });
    assert.equal(unauthGet.status, 401);
    const unauthPut = await req({
      method: 'PUT',
      url: '/api/hub/admin/assistant/settings',
      body: { needsAdminAutoMode: true },
    });
    assert.equal(unauthPut.status, 401);

    // Non-admin viewer, spoke, observer, hub service token, hub-agent, assistant tokens -> 403!
    for (const tok of [
      'tok-viewer',
      'tok-spoke-admin',
      'tok-spoke',
      'tok-observer',
      'tok-hub-service',
      'tok-hub-agent',
      'tok-assistant-poller',
      'tok-assistant-restricted',
    ]) {
      const getRes = await req({
        method: 'GET',
        url: '/api/hub/admin/assistant/settings',
        headers: { authorization: `Bearer ${tok}` },
      });
      assert.equal(getRes.status, 403, `GET must reject ${tok} with 403`);

      const putRes = await req({
        method: 'PUT',
        url: '/api/hub/admin/assistant/settings',
        headers: { authorization: `Bearer ${tok}` },
        body: { needsAdminAutoMode: false },
      });
      assert.equal(putRes.status, 403, `PUT must reject ${tok} with 403`);
    }

    // Cross-deployment tamper rejected 403 even for hub admin.
    const crossDep = await req({
      method: 'PUT',
      url: '/api/hub/admin/assistant/settings',
      headers: { authorization: `Bearer tok-admin` },
      body: { deploymentId: 'dep-b', needsAdminAutoMode: true },
    });
    assert.equal(crossDep.status, 403);
    assert.equal((await depBReloaded.get(HUB_ADMIN)).needsAdminAutoMode, false);

    // Invalid payload rejected 400.
    const badPayload = await req({
      method: 'PUT',
      url: '/api/hub/admin/assistant/settings',
      headers: { authorization: `Bearer tok-admin` },
      body: { needsAdminAutoMode: 'yes' },
    });
    assert.equal(badPayload.status, 400);

    // Authorized human hub-admin succeeds on GET and PUT.
    const okGet = await req({
      method: 'GET',
      url: '/api/hub/admin/assistant/settings',
      headers: { authorization: `Bearer tok-admin` },
    });
    assert.equal(okGet.status, 200);
    assert.equal(okGet.json().needsAdminAutoMode, true);

    const okPut = await req({
      method: 'PUT',
      url: '/api/hub/admin/assistant/settings',
      headers: { authorization: `Bearer tok-admin` },
      body: { needsAdminAutoMode: false },
    });
    assert.equal(okPut.status, 200);
    assert.equal(okPut.json().needsAdminAutoMode, false);
    assert.equal(okPut.json().effectiveMode, 'off');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('both modes (OFF and ON) with a Hub ticket (legacy needs-human status) and a standalone Planka card (Needs Admin + legacy Needs Human)', async () => {
  const store = new MemoryAssistantSettingsStore();
  const audit = new FakeAudit();
  const queue = new MemoryMentionQueue({ now: () => NOW });
  const chatPosts = [];
  const settings = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-main',
    now: () => NOW,
  });
  const requests = new Requests({
    pool: new FakeReqPool({ now: () => NOW }),
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    mentionQueue: queue,
    assistantSettings: settings,
    deploymentId: 'dep-main',
    humanEscalation: true,
    ticketEscalation: 'assistant',
    chat: { enabled: true, post: async (text, meta) => chatPosts.push({ text, meta }) },
    now: () => NOW,
    hubSlug: 'hub',
  });
  const coordinator = new NeedsAdminCoordinator({
    assistantSettings: settings,
    mentionQueue: queue,
    requests,
    audit,
    chat: { enabled: true, post: async (text, meta) => chatPosts.push({ text, meta }) },
    deploymentId: 'dep-main',
    now: () => NOW,
  });

  // --- AUTO MODE OFF (default) ---
  // 1. Hub ticket enters needs-human via Decision needed packet -> ZERO assistant queue rows.
  const ticketOff = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Confirm routine workspace schedule',
      payload: { urgency: 'green' },
    }),
    SPOKE_USER,
  );
  await requests.addComment(ticketOff.id, SONYA, {
    body: 'Decision needed: confirm routine schedule for acme workspace.',
  });
  assert.equal((await requests.get(ticketOff.id)).status, 'needs-human');
  assert.equal(
    (await queue.listPending({ limit: 10 })).length,
    0,
    'Auto mode OFF must NEVER enqueue assistant work for Hub ticket',
  );
  assert.equal(audit.events.filter((e) => e.event === 'request.decision_pending_admin').length, 1);

  // 2. Standalone Planka card enters Needs Admin (and legacy Needs Human) -> ZERO assistant queue rows.
  const cardOff = {
    id: 'card-standalone-off',
    name: 'Review weekly triage digest formatting',
    description: 'Evidence: checked latest formatting output.',
    list: 'Needs Admin',
  };
  const cardOffRes = await coordinator.handleCardEntry({
    card: cardOff,
    boardId: 'board-ops',
    listName: 'Needs Admin',
    trigger: 'event',
  });
  assert.equal(cardOffRes.action, 'auto_mode_off');
  assert.equal((await queue.listPending({ limit: 10 })).length, 0);
  assert.equal(
    audit.events.filter(
      (e) => e.event === 'card.decision_pending_admin' && e.subject === 'card-standalone-off',
    ).length,
    1,
  );

  // Duplicate event for the same standalone card while OFF does not duplicate audit/chat notices.
  const cardOffDup = await coordinator.handleCardEntry({
    card: cardOff,
    boardId: 'board-ops',
    listName: 'Needs Admin',
    trigger: 'event',
  });
  assert.equal(cardOffDup.action, 'auto_mode_off');
  assert.equal(cardOffDup.duplicate, true);
  assert.equal(
    audit.events.filter(
      (e) => e.event === 'card.decision_pending_admin' && e.subject === 'card-standalone-off',
    ).length,
    1,
  );

  // --- AUTO MODE ON ---
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: true });

  // 3. Routine Hub ticket enters needs-human -> enqueues ONE assistant row tagged with needsAdminAuto.
  const ticketOn = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Verify routine status update on acme workspace',
      payload: { urgency: 'green' },
    }),
    SPOKE_USER,
  );
  await requests.addComment(ticketOn.id, SONYA, {
    body: 'Decision needed: verify routine status update and close out.',
  });
  assert.equal((await requests.get(ticketOn.id)).status, 'needs-human');
  let pending = await queue.listPending({ limit: 10 });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].requestId, ticketOn.id);
  assert.equal(pending[0].caps.needsAdminAuto, true);
  assert.equal(pending[0].caps.deploymentId, 'dep-main');
  assert.equal(pending[0].caps.sourceKind, 'hub_ticket');

  // 4. Standalone Planka card enters legacy "Needs Human" list -> enqueues ONE assistant row.
  const cardOn = {
    id: 'card-standalone-on',
    name: 'Verify staging smoke check notes',
    description: 'Evidence: staging check green.',
    list: 'Needs Human',
  };
  const cardOnRes = await coordinator.handleCardEntry({
    card: cardOn,
    boardId: 'board-ops',
    listName: 'Needs Human',
    trigger: 'event',
  });
  assert.equal(cardOnRes.action, 'enqueued');
  pending = await queue.listPending({ limit: 10 });
  assert.equal(pending.length, 2);
  const cardRow = pending.find((r) => r.caps?.cardId === 'card-standalone-on');
  assert.ok(cardRow);
  assert.equal(cardRow.caps.needsAdminAuto, true);
  assert.equal(cardRow.caps.sourceKind, 'planka_card');
  assert.equal(cardRow.caps.deploymentId, 'dep-main');

  // Duplicate event for the standalone Planka card produces ZERO duplicate rows.
  const cardOnDup = await coordinator.handleCardEntry({
    card: cardOn,
    boardId: 'board-ops',
    listName: 'Needs Admin',
    trigger: 'event',
  });
  assert.equal(cardOnDup.action, 'duplicate');
  assert.equal((await queue.listPending({ limit: 10 })).length, 2);
  assert.equal(
    audit.events.filter((e) => e.event === 'assistant.needs_admin.queued').length,
    2,
    'writes one audit event per queued auto-mode item (1 ticket + 1 standalone card)',
  );
});

test('mirrored Hub ticket + Planka card + duplicate events produce EXACTLY ONE outcome', async () => {
  const store = new MemoryAssistantSettingsStore();
  const audit = new FakeAudit();
  const queue = new MemoryMentionQueue({ now: () => NOW });
  const settings = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-mirror',
    now: () => NOW,
  });
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: true });

  const requests = new Requests({
    pool: new FakeReqPool({ now: () => NOW }),
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    mentionQueue: queue,
    assistantSettings: settings,
    deploymentId: 'dep-mirror',
    now: () => NOW,
    hubSlug: 'hub',
  });
  const coordinator = new NeedsAdminCoordinator({
    assistantSettings: settings,
    mentionQueue: queue,
    requests,
    audit,
    deploymentId: 'dep-mirror',
    now: () => NOW,
  });

  // Hub ticket parks in needs-human with a Decision needed packet.
  const ticket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Routine check on customer connector sync',
      payload: { urgency: 'green' },
    }),
    SPOKE_USER,
  );
  await requests.addComment(ticket.id, SONYA, {
    body: 'Decision needed: confirm connector sync retry window.',
  });
  assert.equal((await queue.listPending({ limit: 10 })).length, 1);

  // Mirrored Planka card enters Needs Admin + duplicate webhook/sweep deliveries arrive.
  const mirrorCard = {
    id: 'card-mirror-1',
    name: `${ticket.id} · support · green · acme`,
    description: `ticket_id: ${ticket.id}\nkind: support\nspoke: acme\nstatus: needs-human`,
    list: 'Needs Admin',
  };
  const m1 = await coordinator.handleCardEntry({
    card: mirrorCard,
    boardId: 'board-hub-tickets',
    listName: 'Needs Admin',
    trigger: 'event',
  });
  const m2 = await coordinator.handleCardEntry({
    card: mirrorCard,
    boardId: 'board-hub-tickets',
    listName: 'Needs Human',
    trigger: 'sweep',
  });
  // Plus a duplicate Decision needed comment on the ticket itself.
  await requests.addComment(ticket.id, SONYA, {
    body: 'Decision needed: Reminder: confirm connector sync retry window.',
  });

  assert.equal(m1.mirrored, true);
  assert.equal(m1.action, 'duplicate');
  assert.equal(m2.mirrored, true);
  assert.equal(m2.action, 'duplicate');
  assert.equal(
    (await queue.listPending({ limit: 10 })).length,
    1,
    'mirrored ticket + Planka card + duplicate events must produce EXACTLY ONE queue row',
  );
  assert.equal(audit.events.filter((e) => e.event === 'assistant.needs_admin.queued').length, 1);

  // Regression: transition('needs-human', note) paired with an accompanying `Decision needed:`
  // comment must leave EXACTLY 1 pending assistant row (not 2), while a genuinely distinct
  // follow-up decision packet still enqueues a separate row (#2403 parity).
  const pairedTicket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Confirm routine weekly workspace schedule',
      payload: { urgency: 'green' },
    }),
    SPOKE_USER,
  );
  await requests.transition(
    pairedTicket.id,
    'needs-human',
    SONYA,
    'routine schedule confirmation needed',
  );
  await requests.addComment(pairedTicket.id, SONYA, {
    body: 'Decision needed: confirm the weekly schedule window for acme workspace.',
  });
  const pairedRows = (await queue.listPending({ limit: 20 })).filter(
    (r) => r.requestId === pairedTicket.id,
  );
  assert.equal(
    pairedRows.length,
    1,
    'transition(needs-human, note) + Decision needed comment must leave 1 pending row, not 2',
  );

  // A genuinely distinct second decision packet on the same ticket still creates a second row.
  await requests.addComment(pairedTicket.id, SONYA, {
    body: 'Decision needed: PR #204 review blocker requires routine disposition.\nDecision key: pr-204-review',
  });
  const afterFollowupRows = (await queue.listPending({ limit: 20 })).filter(
    (r) => r.requestId === pairedTicket.id,
  );
  assert.equal(
    afterFollowupRows.length,
    2,
    'distinct follow-up decision packet still enqueues its own row',
  );
});

test('recheck BEFORE acting: turning Auto OFF after enqueueing holds queued work across list, wait, ack, getTurn, and webhook sweep', async () => {
  const store = new MemoryAssistantSettingsStore();
  const audit = new FakeAudit();
  const queue = new MemoryMentionQueue({ now: () => NOW });
  const settings = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-recheck',
    now: () => NOW,
  });
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: true });

  const requests = new Requests({
    pool: new FakeReqPool({ now: () => NOW }),
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    mentionQueue: queue,
    assistantSettings: settings,
    deploymentId: 'dep-recheck',
    now: () => NOW,
    hubSlug: 'hub',
  });
  const coordinator = new NeedsAdminCoordinator({
    assistantSettings: settings,
    mentionQueue: queue,
    requests,
    audit,
    deploymentId: 'dep-recheck',
    now: () => NOW,
  });

  // 1. Enqueue a Hub ticket AND a standalone Planka card while Auto mode is ON.
  const ticket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Routine review queued before toggle off',
      payload: { urgency: 'green' },
    }),
    SPOKE_USER,
  );
  await requests.addComment(ticket.id, SONYA, {
    body: 'Decision needed: review routine logs before closing.',
  });
  const cardRes = await coordinator.handleCardEntry({
    card: {
      id: 'card-queued-then-off',
      name: 'Standalone triage item',
      description: 'Evidence attached.',
      list: 'Needs Admin',
    },
    boardId: 'board-ops',
    listName: 'Needs Admin',
    trigger: 'event',
  });
  assert.equal(cardRes.action, 'enqueued');
  const queuedBefore = await queue.listPending({ limit: 10 });
  assert.equal(queuedBefore.length, 2);
  const ticketPostId = queuedBefore.find((r) => r.requestId === ticket.id).postId;
  const cardPostId = cardRes.postId;

  // 2. Hub admin turns Auto mode OFF BEFORE the assistant claims/acts!
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: false });

  const api = makeMentionApi(queue, {
    assistantSettings: settings,
    audit,
    deploymentId: 'dep-recheck',
  });

  // 3. Direct ack attempt fails closed (409 needs_admin_auto_off) and holds the ticket row!
  await assert.rejects(
    () =>
      api.call(POLLER, {
        name: 'mention_queue_ack',
        arguments: { postId: ticketPostId, action: 'ack', responder: 'codex' },
      }),
    (err) => err.status === 409 && err.details?.code === 'needs_admin_auto_off',
  );
  const heldTicketRow = await queue.get(ticketPostId);
  assert.equal(heldTicketRow.status, 'handled');
  assert.equal(heldTicketRow.ackKind, 'held_auto_off');
  assert.equal(
    (await requests.get(ticket.id)).status,
    'needs-human',
    'decision stays pending with admin',
  );

  // 4. list() / wait() recheck holds the standalone card row and returns ZERO items to the assistant!
  const listed = await api.call(POLLER, {
    name: 'mention_queue_list',
    arguments: { limit: 10, waitSeconds: 0, responder: 'codex' },
  });
  assert.equal(listed.mentions.length, 0);
  const waited = await api.wait(
    POLLER,
    new URLSearchParams({ responder: 'codex', timeout: '0', kinds: 'mention,event' }),
  );
  assert.equal(waited.mentions.length, 0);
  const heldCardRow = await queue.get(cardPostId);
  assert.equal(heldCardRow.status, 'handled');
  assert.equal(heldCardRow.ackKind, 'held_auto_off');

  const heldAudits = audit.events.filter((e) => e.event === 'assistant.needs_admin.held_auto_off');
  assert.equal(heldAudits.length, 2, 'audit records written for both held Needs Admin rows');

  // 5. Webhook sweep path also rechecks Auto mode before delivering to a webhook responder!
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: true });
  const webhookTicket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Routine item for webhook responder recheck',
      payload: { urgency: 'green' },
    }),
    SPOKE_USER,
  );
  await requests.addComment(webhookTicket.id, SONYA, {
    body: 'Decision needed: verify webhook responder recheck.',
  });
  const webhookRow = (await queue.listPending({ limit: 10 }))[0];
  assert.ok(webhookRow);
  // Flip mode to responders so sweep considers webhook delivery, then turn Auto mode OFF.
  queue.rows.get(webhookRow.postId).mode = 'responders';
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: false });

  let webhookCalls = 0;
  const mentionHook = createMentionHook({
    config: {
      enabled: true,
      rules: [
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          responders: [
            {
              name: 'hook-responder',
              route: { type: 'webhook', url: 'https://responder.example.test/hook' },
              priority: 1,
              afterSeconds: 0,
            },
          ],
        },
      ],
    },
    audit,
    hubSlug: 'dep-recheck',
    queue,
    assistantSettings: settings,
    deploymentId: 'dep-recheck',
    fetchImpl: async () => {
      webhookCalls += 1;
      return new Response('{}', { status: 200 });
    },
    now: () => NOW,
  });
  await mentionHook.sweep();
  assert.equal(webhookCalls, 0, 'webhook responder must NOT be called after Auto mode turned OFF');
  assert.equal((await queue.get(webhookRow.postId)).ackKind, 'held_auto_off');

  // 6. In-flight turn recheck: even if a responder already claimed a Needs Admin row while Auto ON,
  // turning Auto OFF blocks beginReply, finishReply, and progressTurn so no disposition publishes.
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: true });
  const inflightCardRes = await coordinator.handleCardEntry({
    card: {
      id: 'card-inflight-1',
      name: 'In-flight standalone card',
      description: 'Evidence attached.',
      list: 'Needs Admin',
    },
    boardId: 'board-ops',
    listName: 'Needs Admin',
    trigger: 'event',
  });
  assert.equal(inflightCardRes.action, 'enqueued');
  const inflightAck = await api.call(POLLER, {
    name: 'mention_queue_ack',
    arguments: { postId: inflightCardRes.postId, action: 'ack', responder: 'codex' },
  });
  assert.equal(inflightAck.status, 'acked');

  // Switch Auto OFF mid-flight!
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: false });

  await assert.rejects(
    () =>
      api.beginReply(POLLER, {
        postId: inflightCardRes.postId,
        responder: 'codex',
        strict: true,
      }),
    (err) => err.status === 409 && err.details?.code === 'needs_admin_auto_off',
  );
  await assert.rejects(
    () =>
      api.finishReply(
        POLLER,
        { postId: inflightCardRes.postId, responder: 'codex' },
        'reply-post-1',
      ),
    (err) => err.status === 409 && err.details?.code === 'needs_admin_auto_off',
  );
  await assert.rejects(
    () =>
      api.progressTurn(POLLER, {
        postId: inflightCardRes.postId,
        responder: 'codex',
        text: 'attempting progress after Auto off',
      }),
    (err) => err.status === 409 && err.details?.code === 'needs_admin_auto_off',
  );
  assert.equal((await queue.get(inflightCardRes.postId)).ackKind, 'held_auto_off');
});

test('protected decisions (hard limits, excluded tenant, human-only kind, protected card) STILL require explicit human approval with Auto ON', async () => {
  const store = new MemoryAssistantSettingsStore();
  const audit = new FakeAudit();
  const queue = new MemoryMentionQueue({ now: () => NOW });
  const settings = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-prot',
    now: () => NOW,
  });
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: true });

  const requests = new Requests({
    pool: new FakeReqPool({ now: () => NOW }),
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    mentionQueue: queue,
    assistantSettings: settings,
    deploymentId: 'dep-prot',
    ticketExclusions: { excludeSlugs: ['restricted-tenant'], excludeIds: ['excl-'] },
    now: () => NOW,
    hubSlug: 'hub',
  });
  const coordinator = new NeedsAdminCoordinator({
    assistantSettings: settings,
    mentionQueue: queue,
    requests,
    audit,
    deploymentId: 'dep-prot',
    excludeSlugs: ['restricted-tenant'],
    excludeIds: ['card-excl-'],
    now: () => NOW,
  });

  // Hub tickets: hard limit, human-only kind, protected kinds, excluded tenant -> ALL gated!
  const deleteTicket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Delete production database records for old workspace',
      payload: { urgency: 'red' },
    }),
    SPOKE_USER,
  );
  await requests.addComment(deleteTicket.id, SONYA, {
    body: 'Decision needed: auto-approve delete of production database tables.',
  });
  assert.equal((await requests.get(deleteTicket.id)).status, 'needs-human');

  for (const [label, req] of [
    ['site-publish', { id: 'req-sp', slug: 'acme', kind: 'site-publish', summary: 'publish' }],
    ['budget', { id: 'req-bg', slug: 'acme', kind: 'budget', summary: 'increase budget' }],
    ['secret-rotate', { id: 'req-sr', slug: 'acme', kind: 'secret-rotate', summary: 'rotate key' }],
    [
      'excluded-tenant',
      { id: 'req-ex', slug: 'restricted-tenant', kind: 'support', summary: 'check' },
    ],
    [
      'core-approval',
      {
        id: 'req-ca',
        slug: 'acme',
        kind: 'support',
        summary: 'ordinary',
        policyClassification: { coreApprovalRequired: true },
      },
    ],
  ]) {
    const res = await requests.enqueueHubAdminMention(req, 'hub-agent:sonya-support', 'routine', {
      route: 'assistant',
    });
    assert.equal(res, 'gated_human_only', `${label} must stay human-only even with Auto ON`);
  }

  // Standalone Planka cards: hard-limit delete, human-only label, excluded tenant -> ALL gated!
  for (const card of [
    {
      id: 'card-hard-limit',
      name: 'Delete production tenant storage bucket',
      description: 'Requested bucket deletion',
      list: 'Needs Admin',
    },
    {
      id: 'card-human-label',
      name: 'Routine-looking card with human-only label',
      description: 'Looks routine',
      labels: ['human-only'],
      list: 'Needs Admin',
    },
    {
      id: 'card-excluded-tenant',
      name: 'Tenant check',
      description: 'Routine check',
      state: { tenant: 'restricted-tenant' },
      list: 'Needs Admin',
    },
  ]) {
    const res = await coordinator.handleCardEntry({
      card,
      boardId: 'board-ops',
      listName: 'Needs Admin',
      trigger: 'event',
    });
    assert.equal(res.action, 'gated_human_only', `${card.id} must stay human-only with Auto ON`);
  }

  assert.equal(
    (await queue.listPending({ limit: 20 })).length,
    0,
    'Auto mode ON must NEVER widen permissions or enqueue protected/excluded/human-only items',
  );
});

test('scheduled sweeps (TicketFollowup + HubTicketsBoardReconciler + FastPath) enforce Auto OFF vs Auto ON server-side', async () => {
  const store = new MemoryAssistantSettingsStore();
  const audit = new FakeAudit();
  const queue = new MemoryMentionQueue({ now: () => NOW });
  const settings = new AssistantSettings({
    store,
    audit,
    deploymentId: 'dep-sweep',
    now: () => NOW,
  });

  let clock = NOW;
  const requests = new Requests({
    pool: new FakeReqPool({ now: () => clock }),
    audit,
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
    mentionQueue: queue,
    assistantSettings: settings,
    deploymentId: 'dep-sweep',
    now: () => clock,
    hubSlug: 'hub',
  });
  const coordinator = new NeedsAdminCoordinator({
    assistantSettings: settings,
    mentionQueue: queue,
    requests,
    audit,
    deploymentId: 'dep-sweep',
    now: () => clock,
  });

  // Create a routine ticket and park it in needs-human while Auto mode is OFF.
  const ticket = await requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Check routine backup report',
      payload: { urgency: 'green' },
    }),
    SPOKE_USER,
  );
  await requests.addComment(ticket.id, SONYA, {
    body: 'Decision needed: confirm routine backup report looks good.',
  });
  assert.equal((await queue.listPending({ limit: 10 })).length, 0);

  // Board summary contains BOTH the ticket mirror AND a standalone card in Needs Admin.
  const fakeGateway = {
    async call(_slug, tool) {
      if (tool === 'planka_board_summary') {
        return {
          lists: [
            { id: 'l1', name: 'Open', type: 'active' },
            { id: 'l2', name: 'Needs Admin', type: 'active' },
            { id: 'l3', name: 'Closed', type: 'active' },
          ],
          cards: [
            {
              id: 'c-mirror',
              listId: 'l2',
              list: 'Needs Admin',
              name: `${ticket.id} · support · green · acme`,
              description: `ticket_id: ${ticket.id}`,
            },
            {
              id: 'c-standalone',
              listId: 'l2',
              list: 'Needs Admin',
              name: 'Confirm routine staging docs check',
              description: 'Evidence: docs lint green.',
            },
          ],
        };
      }
      if (tool === 'planka_list_comments') return { comments: [] };
      throw new Error(`unexpected tool ${tool}`);
    },
  };

  const reconciler = new HubTicketsBoardReconciler({
    gateway: fakeGateway,
    requests,
    audit,
    slug: 'dep-sweep',
    boardId: 'board-hub',
    needsAdmin: coordinator,
  });

  // Advance clock 5h so needs-human reminder window has elapsed.
  clock = NOW + 5 * HOUR;
  const followup = new TicketFollowup({
    requests,
    audit,
    boardReconciler: reconciler,
    assistantSettings: settings,
    deploymentId: 'dep-sweep',
    config: { enabled: true },
    now: () => clock,
  });

  // Sweep with Auto mode OFF -> 0 reminders, 0 assistant queue rows!
  const offSweep = await followup.run();
  assert.equal(offSweep.reminded, 0, 'sweep with Auto OFF must not send assistant reminders');
  assert.equal((await queue.listPending({ limit: 10 })).length, 0);

  // FastPath event sweep with Auto mode OFF -> still 0 assistant queue rows!
  const fastpath = new FastPath({
    pool: { query: async () => ({ rows: [] }) },
    audit,
    client: fakeGateway,
    needsAdmin: coordinator,
    config: { mode: 'act', hubSlug: 'dep-sweep', tenants: { 'dep-sweep': 'act' } },
    now: () => clock,
  });
  await fastpath.checkBoard('dep-sweep', {
    boardId: 'board-hub',
    mode: 'act',
    runId: 'run-off',
    counts: { boards: 0, cards: 0, changed: 0, events: 0, suppressed: 0, rules: {} },
    budget: { wakesLeft: 10 },
    focus: 'c-standalone',
  });
  assert.equal((await queue.listPending({ limit: 10 })).length, 0);

  // Turn Auto mode ON and run the sweep -> enqueues routine ticket reminder + standalone card!
  await settings.update(HUB_ADMIN, { needsAdminAutoMode: true });
  const onSweep = await followup.run();
  assert.equal(onSweep.reminded, 1, 'sweep with Auto ON sends bounded assistant reminder');
  const pending = await queue.listPending({ limit: 10 });
  assert.equal(
    pending.filter((r) => r.requestId === ticket.id).length,
    1,
    'mirrored ticket + reminder in the same sweep produces exactly 1 queue row',
  );
  assert.equal(
    pending.filter((r) => r.caps?.cardId === 'c-standalone').length,
    1,
    'standalone Needs Admin card queued once when Auto ON',
  );
});
