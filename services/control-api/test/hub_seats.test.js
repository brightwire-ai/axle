// Hub seats by role (#1194 follow-up). The Brightwire hub keeps sonya-support and diego-deployment;
// a hub-customer gateway (main, engineering, reviewer) gets main, by configuration or by the roster fallback.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLOCKER_HUB_PERSONA, buildBlockerHubWake } from '../src/blocker.js';
import { ConfigError, loadConfig, loadHubSeats } from '../src/config.js';
import { HUB_SEAT_DEFAULTS, hubSeatsWithDefaults, resolveHubSeat } from '../src/hub-seats.js';
import { Requests, validateRequestInput } from '../src/requests.js';
import { buildTicketHubWake, TICKET_WAKE_PERSONA } from '../src/ticket-wake.js';
import { FakeAudit, FakeDirectives, FakeReqPool } from './fakes.js';

const BRIGHTWIRE_ROSTER = [
  'main',
  'sonya-support',
  'mateo-reliability',
  'diego-deployment',
  'miguel-model-ops',
  'engineering',
  'reviewer',
  'pulse',
];
const CUSTOMER_ROSTER = ['main', 'engineering', 'reviewer'];
const spoke = { kind: 'tenant', slug: 'ec', persona: 'main' };
const ID = '00000000-0000-0000-0000-000000000005';

function build({ hubSeats, hubRoster } = {}) {
  let tick = Date.parse('2026-10-30T16:00:00.000Z');
  const now = () => tick++;
  const directives = new FakeDirectives();
  const audit = new FakeAudit();
  const requests = new Requests({
    pool: new FakeReqPool({ now }),
    audit,
    directives,
    now,
    hubSlug: 'hub',
    hubSeats,
    hubRoster,
    blockerLoop: async () => true,
  });
  return {
    directives,
    audit,
    requests,
    advance: (ms) => {
      tick += ms;
    },
  };
}

const hubTurns = (directives) =>
  directives.created.filter((d) => d.slug === 'hub' && d.type === 'run-turn');

test('defaults are the Brightwire hub seats', () => {
  assert.deepEqual(
    { ...HUB_SEAT_DEFAULTS },
    { triage: 'sonya-support', deployment: 'diego-deployment' },
  );
  assert.equal(TICKET_WAKE_PERSONA, 'sonya-support');
  assert.equal(BLOCKER_HUB_PERSONA, 'sonya-support');
  assert.deepEqual(hubSeatsWithDefaults({ triage: 'main', deployment: 'Bad Id' }), {
    triage: 'main',
    deployment: 'diego-deployment',
  });
});

test('resolveHubSeat keeps a listed seat, falls back to main for an unlisted one, and keeps the seat on an empty roster', () => {
  assert.equal(resolveHubSeat('sonya-support', BRIGHTWIRE_ROSTER), 'sonya-support');
  assert.equal(resolveHubSeat('sonya-support', CUSTOMER_ROSTER), 'main');
  assert.equal(resolveHubSeat('diego-deployment', CUSTOMER_ROSTER), 'main');
  assert.equal(resolveHubSeat('engineering', CUSTOMER_ROSTER), 'engineering');
  assert.equal(resolveHubSeat('sonya-support', []), 'sonya-support');
  assert.equal(resolveHubSeat('sonya-support', null), 'sonya-support');
  assert.equal(resolveHubSeat('', CUSTOMER_ROSTER), 'main');
});

test('config: HUB_TRIAGE_PERSONA and HUB_DEPLOYMENT_PERSONA default to the Brightwire seats; a bad id refuses to start', () => {
  assert.deepEqual(loadHubSeats({}), { triage: 'sonya-support', deployment: 'diego-deployment' });
  assert.deepEqual(loadHubSeats({ HUB_TRIAGE_PERSONA: 'main', HUB_DEPLOYMENT_PERSONA: ' main ' }), {
    triage: 'main',
    deployment: 'main',
  });
  assert.throws(() => loadHubSeats({ HUB_TRIAGE_PERSONA: 'Sonya Support' }), ConfigError);
  const base = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  assert.deepEqual(loadConfig(base).hub.seats, {
    triage: 'sonya-support',
    deployment: 'diego-deployment',
  });
  assert.deepEqual(
    loadConfig({ ...base, HUB_TRIAGE_PERSONA: 'main', HUB_DEPLOYMENT_PERSONA: 'main' }).hub.seats,
    { triage: 'main', deployment: 'main' },
  );
  assert.throws(
    () => loadConfig({ ...base, HUB_DEPLOYMENT_PERSONA: 'diego deployment' }),
    ConfigError,
  );
});

test('wake builders take the seat; the default is sonya-support', () => {
  const ticket = buildTicketHubWake({ id: ID, slug: 'ec', kind: 'support' });
  assert.equal(ticket.params.agent, 'sonya-support');
  const onMain = buildTicketHubWake({ id: ID, slug: 'ec', kind: 'support' }, { persona: 'main' });
  assert.equal(onMain.params.agent, 'main');
  assert.equal(onMain.params.sessionKey, `agent:main:support:${ID}`);
  const blocker = { id: ID, payload: { blocker: { class: 'tool', need: 'grant the read tool' } } };
  assert.equal(buildBlockerHubWake(blocker).params.agent, 'sonya-support');
  const blockerMain = buildBlockerHubWake(blocker, { persona: 'main' });
  assert.equal(blockerMain.params.agent, 'main');
  assert.equal(blockerMain.params.sessionKey, `agent:main:support:${ID}`);
});

test('Brightwire hub: tickets still wake sonya-support (default seats, her token minted)', async () => {
  const { directives, requests } = build({ hubRoster: async () => BRIGHTWIRE_ROSTER });
  const filed = await requests.create(
    'ec',
    validateRequestInput({ kind: 'support', summary: 'copy the attachment', payload: {} }),
    spoke,
  );
  const turns = hubTurns(directives).filter((d) => d.ticket === filed.id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.agent, 'sonya-support');
});

test('hub-customer roster: a ticket wake falls back to main, and main does not wake itself', async () => {
  const { directives, audit, requests, advance } = build({
    hubRoster: async () => CUSTOMER_ROSTER,
  });
  const filed = await requests.create(
    'ec',
    validateRequestInput({ kind: 'support', summary: 'copy the attachment', payload: {} }),
    spoke,
  );
  let turns = hubTurns(directives).filter((d) => d.ticket === filed.id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.agent, 'main');
  assert.equal(turns[0].params.sessionKey, `agent:main:support:${filed.id}`);
  assert.ok(audit.events.some((e) => e.event === 'request.wake' && e.data.persona === 'main'));

  turns[0].status = 'done';
  turns[0].createdAt = new Date(Date.parse('2026-10-30T15:00:00.000Z')).toISOString();
  advance(10 * 60_000);
  const mainSeat = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'main',
    role: 'support',
    scopes: ['requests:triage'],
  };
  await requests.addComment(filed.id, mainSeat, {
    body: 'Desk: support. Owner: main.\nChecked: the folder.\nNext: close today.',
  });
  turns = hubTurns(directives).filter((d) => d.ticket === filed.id);
  assert.equal(turns.length, 1, 'the triage seat (main) does not wake itself');
});

test('configured seats: triage main wakes main without a roster', async () => {
  const { directives, requests } = build({ hubSeats: { triage: 'main', deployment: 'main' } });
  const filed = await requests.create(
    'ec',
    validateRequestInput({ kind: 'support', summary: 'copy the attachment', payload: {} }),
    spoke,
  );
  assert.equal(hubTurns(directives).find((d) => d.ticket === filed.id).params.agent, 'main');
});

test('an empty or unreadable roster keeps the configured seat', async () => {
  for (const hubRoster of [
    async () => [],
    async () => {
      throw new Error('db down');
    },
  ]) {
    const { directives, requests } = build({ hubRoster });
    const filed = await requests.create(
      'ec',
      validateRequestInput({ kind: 'support', summary: 'copy the attachment', payload: {} }),
      spoke,
    );
    assert.equal(
      hubTurns(directives).find((d) => d.ticket === filed.id).params.agent,
      'sonya-support',
    );
  }
});

test('hub-customer roster: a blocker filing wakes main', async () => {
  const { directives, requests } = build({ hubRoster: async () => CUSTOMER_ROSTER });
  const filed = await requests.create(
    'ec',
    validateRequestInput({
      kind: 'support',
      summary: 'sales seat is missing a read tool',
      payload: {
        blocker: {
          class: 'tool',
          agent: 'santiago-sales',
          tenant: 'ec',
          need: 'grant the read tool',
          verify: 'the seat can call the read tool',
          tried: ['retried the call once'],
          callback: {
            sessionKey: 'agent:santiago-sales:mattermost:root',
            channel: 'mattermost',
            threadId: 'mmthread0123456789012345',
          },
        },
      },
    }),
    spoke,
  );
  const turns = hubTurns(directives).filter((d) => d.ticket === filed.id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.agent, 'main');
  assert.equal(turns[0].params.sessionKey, `agent:main:support:${filed.id}`);
});

test('seat-activation executor: diego-deployment on the Brightwire hub, main on a hub-customer roster', async () => {
  for (const [hubRoster, hubSeats, executor] of [
    [async () => BRIGHTWIRE_ROSTER, undefined, 'diego-deployment'],
    [null, undefined, 'diego-deployment'],
    [async () => CUSTOMER_ROSTER, undefined, 'main'],
    [null, { deployment: 'main' }, 'main'],
  ]) {
    const updates = [];
    const pool = {
      // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
      async query(sql, args) {
        updates.push(args);
        return { rows: [], rowCount: 1 };
      },
    };
    const audit = new FakeAudit();
    const requests = new Requests({ pool, audit, hubSlug: 'hub', hubSeats, hubRoster });
    await requests.acceptSeatActivation({
      id: 'r1',
      slug: 'canary',
      payload: { department: 'marketing', personas: ['sophia-marketing'] },
    });
    assert.equal(JSON.parse(updates[0][1]).executor, executor);
    assert.equal(
      audit.events.find((e) => e.event === 'seat-activation.accepted').data.executor,
      executor,
    );
  }
});
