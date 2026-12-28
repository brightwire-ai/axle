// Optional chat channel bound to a runtime specialist (runtime-specialists-plan D10, Casey 2026-11-01).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifySpecialist,
  cleanChannel,
  MemorySpecialistRepo,
  normalizeSpecialist,
  platformSoulLayers,
  projectionEffect,
  readSpokeEntitlement,
  renderIdentity,
  renderSoul,
  Specialists,
  specialistDirectiveFollowup,
} from '../src/specialists.js';
import { FakeAudit } from './fakes.js';

const TEAMS_ID = '19:a1b2c3d4e5f6@thread.tacv2';
const TEAMS_OTHER = '19:ffff0000eeee@thread.tacv2';
// Built, not a literal: a 26-character id literal trips the gitleaks mattermost-access-token rule.
const MM_ID = 'mmchan'.padEnd(26, '0');

const ENT = {
  packSeats: ['main', 'engineering', 'reviewer'],
  backplane: ['engineering', 'reviewer'],
  dataAccess: ['workspace', 'sharepoint'],
  maxPersonas: 8,
  spendCeilingUsd: 50,
  selfServiceSpendUsd: 50,
  documentsProvider: 'sharepoint',
  spokeAdminGroup: true,
  bootstrapMaxChars: 0,
  chatProviders: ['msteams'],
  reservedChannels: [
    { provider: 'msteams', id: '19:axle0000@thread.tacv2', why: 'the Axle notices channel' },
  ],
};

const MAIN = { kind: 'tenant', slug: 'acme', persona: 'main' };
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  email: 'ada@acme.test',
  client: 'pulse',
};

function marketing(over = {}) {
  return {
    id: 'marketing',
    name: 'Marketing',
    description: 'Send website and campaign drafts. Do not send legal work.',
    delegate: 'Send campaign drafts and site copy. Do not send contracts.',
    requestedBy: 'Casey',
    instructions:
      'You write and review this spoke website and campaigns. Read the files before you draft.',
    dataAccess: ['sharepoint'],
    modelTier: 'plan',
    ...over,
  };
}

const BIND = {
  channel: { provider: 'msteams', id: TEAMS_ID, label: '#marketing' },
  channelRequestedBy: 'Ana: let marketing answer in the Marketing channel',
};

function harness(ent = ENT) {
  const repo = new MemorySpecialistRepo();
  const audit = new FakeAudit();
  const directives = {
    created: [],
    async create(slug, body) {
      this.created.push({ slug, body });
      return { id: `d${this.created.length}` };
    },
  };
  const api = new Specialists({
    repo,
    audit,
    directives,
    entitlement: async () => ent,
    now: () => new Date('2026-11-01T00:00:00.000Z'),
  });
  return { repo, audit, directives, api };
}

test('entitlement: chat provider from gateway.channels, Axle channel and base peer routes are reserved', () => {
  const text = `
gateway:
  channels:
    msteams:
      enabled: true
      hubNotices:
        target: "19:axle0000@thread.tacv2"
    mattermost:
      enabled: false
  baseConfigOverrides:
    bindings:
      - type: route
        agentId: reviewer
        match:
          channel: msteams
          accountId: default
          peer:
            kind: channel
            id: "19:rev11111@thread.tacv2"
`;
  const ent = readSpokeEntitlement(text, {});
  assert.deepEqual(ent.chatProviders, ['msteams']);
  assert.deepEqual(ent.reservedChannels.map((r) => r.id).sort(), [
    '19:axle0000@thread.tacv2',
    '19:rev11111@thread.tacv2',
  ]);
  assert.deepEqual(readSpokeEntitlement('documents:\n  provider: none\n', {}).chatProviders, []);
});

test('channel input: shape, provider ids, kind, and no account override', () => {
  assert.deepEqual(cleanChannel({ provider: 'msteams', id: TEAMS_ID }), {
    provider: 'msteams',
    id: TEAMS_ID,
    kind: 'channel',
  });
  assert.deepEqual(cleanChannel({ provider: 'mattermost', id: MM_ID, kind: 'group' }), {
    provider: 'mattermost',
    id: MM_ID,
    kind: 'group',
  });
  assert.equal(cleanChannel(null), null);
  for (const bad of [
    { provider: 'slack', id: 'C123' },
    { provider: 'msteams', id: 'https://teams.microsoft.com/l/channel/19%3Aabc' },
    { provider: 'msteams', id: `${TEAMS_ID};messageid=1700000000000` },
    { provider: 'mattermost', id: 'town-square' },
    { provider: 'mattermost', id: MM_ID, kind: 'direct' },
    { provider: 'msteams', id: TEAMS_ID, accountId: 'marketing-bot' },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
    { provider: 'msteams', id: TEAMS_ID, botToken: '${X}' },
    'marketing',
  ]) {
    assert.throws(
      () => cleanChannel(bad),
      (err) => err.status === 400,
      JSON.stringify(bad),
    );
  }
});

test('a new channel needs channelRequestedBy (the user ask); removing one does not', () => {
  assert.throws(
    () => normalizeSpecialist(marketing({ channel: BIND.channel })),
    /channelRequestedBy is required/,
  );
  const spec = normalizeSpecialist(marketing(BIND));
  assert.equal(spec.channel.id, TEAMS_ID);
  assert.match(spec.channelRequestedBy, /Ana/);
  const cleared = normalizeSpecialist({ channel: null }, { previous: spec });
  assert.equal(cleared.channel, null);
  assert.equal(cleared.channelRequestedBy, null);
  // Same channel again keeps the recorded ask without a new one.
  const same = normalizeSpecialist(
    {
      channel: {
        provider: 'msteams',
        id: TEAMS_ID.toUpperCase().replace('THREAD.TACV2', 'thread.tacv2'),
        label: '#marketing',
      },
    },
    { previous: spec },
  );
  assert.match(same.channelRequestedBy, /Ana/);
});

test('create with a channel waits for the spoke admin; nothing reconciles until approved', async () => {
  const { api, directives, audit } = harness();
  const out = await api.create('acme', marketing(BIND), MAIN);
  assert.equal(out.status, 'pending');
  assert.equal(out.approval, 'spoke-admin');
  assert.ok(out.reasons.some((r) => /chat channel binding needs the spoke admin/.test(r)));
  assert.match(out.approvalSurface.relay, /channel binding/);
  assert.equal(out.projection.channelBinding, 'restart');
  assert.equal(out.projection.usableAfter, 'restart');
  assert.equal(directives.created.length, 0);
  const pend = audit.events.find((e) => e.event === 'specialist.pending');
  assert.equal(pend.data.channel.id, TEAMS_ID);
  assert.match(pend.data.channelRequestedBy, /Ana/);
  // Main cannot approve its own binding.
  await assert.rejects(
    api.decide('acme', 'marketing', { decision: 'approve' }, MAIN),
    (err) => err.status === 403,
  );
  const ok = await api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(ok.status, 'active');
  assert.equal(ok.spec.channel.id, TEAMS_ID);
  assert.equal(ok.projection.channelBinding, 'restart');
  assert.equal(directives.created.length, 1);
  assert.equal(directives.created[0].body.type, 'reconcile-specialists');
});

test('without a spoke-admins group the hub admin approves the binding', async () => {
  const { api } = harness({ ...ENT, spokeAdminGroup: false });
  const out = await api.create('acme', marketing(BIND), MAIN);
  assert.equal(out.approval, 'hub-admin');
  assert.ok(out.reasons.some((r) => /hub admin/.test(r)));
});

test('adding a channel to a live seat keeps it unbound until approval; removing it applies now', async () => {
  const { api, directives } = harness();
  await api.create('acme', marketing(), MAIN);
  assert.equal(directives.created.length, 1);
  const up = await api.update('acme', 'marketing', BIND, MAIN);
  assert.equal(up.status, 'active');
  assert.equal(up.spec.channel, null);
  assert.equal(up.proposal.channel.id, TEAMS_ID);
  assert.equal(directives.created.length, 1, 'a pending binding does not reconcile');
  await api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(directives.created.length, 2);
  // An unrelated update of a bound seat does not re-ask.
  const name = await api.update('acme', 'marketing', { name: 'Marketing desk' }, MAIN);
  assert.equal(name.approval, 'applied');
  assert.equal(name.spec.channel.id, TEAMS_ID);
  assert.equal(name.projection.channelBinding, 'unchanged');
  // Moving it to another channel asks again.
  const moved = await api.update(
    'acme',
    'marketing',
    { channel: { provider: 'msteams', id: TEAMS_OTHER }, channelRequestedBy: 'Ana: move it' },
    MAIN,
  );
  assert.equal(moved.approval, 'spoke-admin');
  assert.equal(moved.spec.channel.id, TEAMS_ID);
  // Unbinding narrows: no approval, reconciles now, restart effect.
  const before = directives.created.length;
  const off = await api.update('acme', 'marketing', { channel: null }, MAIN);
  assert.equal(off.approval, 'applied');
  assert.equal(off.spec.channel, null);
  assert.equal(off.proposal, null);
  assert.equal(off.projection.channelBinding, 'restart');
  assert.equal(directives.created.length, before + 1);
});

test('hard refuses: wrong provider, no chat, reserved channel, bound to another specialist', async () => {
  const mm = { channel: { provider: 'mattermost', id: MM_ID }, channelRequestedBy: 'Ana' };
  {
    const { api } = harness();
    await assert.rejects(api.create('acme', marketing(mm), MAIN), /not this spoke's chat/);
  }
  {
    const { api } = harness({ ...ENT, chatProviders: [] });
    await assert.rejects(
      api.create('acme', marketing(BIND), MAIN),
      /no chat channel on its gateway/,
    );
  }
  {
    const { api } = harness();
    await assert.rejects(
      api.create(
        'acme',
        marketing({
          channel: { provider: 'msteams', id: '19:axle0000@thread.tacv2' },
          channelRequestedBy: 'Ana',
        }),
        MAIN,
      ),
      /Axle notices channel/,
    );
  }
  {
    const { api } = harness();
    await api.create('acme', marketing(BIND), MAIN);
    await assert.rejects(
      api.create('acme', marketing({ id: 'sales', name: 'Sales', ...BIND }), MAIN),
      /already bound to specialist marketing/,
      'a pending proposal already holds the channel',
    );
    await api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
    await assert.rejects(
      api.create('acme', marketing({ id: 'sales', name: 'Sales', ...BIND }), MAIN),
      /already bound to specialist marketing/,
    );
    // Retiring the holder frees it.
    await api.retire('acme', 'marketing', MAIN);
    const sales = await api.create(
      'acme',
      marketing({ id: 'sales', name: 'Sales', ...BIND }),
      MAIN,
    );
    assert.equal(sales.status, 'pending');
  }
});

test('approval re-checks: a channel taken while the proposal waited is refused', async () => {
  const { api } = harness();
  await api.create('acme', marketing(BIND), MAIN);
  // Simulate a conflicting live binding written behind the queue (e.g. a repair by the hub token).
  const { repo } = api;
  const other = await repo.get('acme', 'marketing');
  await repo.save({
    ...other,
    id: 'sales',
    status: 'active',
    spec: { ...other.spec, id: 'sales' },
    proposal: null,
  });
  await assert.rejects(
    api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN),
    /already bound to specialist sales/,
  );
});

test('only main (or the hub token) writes a binding; a specialist persona cannot', async () => {
  const { api } = harness();
  const { assertSpecialistWriter } = await import('../src/specialists.js');
  assert.throws(
    () => assertSpecialistWriter({ kind: 'tenant', slug: 'acme', persona: 'marketing' }, 'acme'),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => assertSpecialistWriter(MAIN, 'acme'));
  void api;
});

test('retire drops the binding and records what was unbound', async () => {
  const { api, audit, directives } = harness();
  await api.create('acme', marketing(BIND), MAIN);
  await api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  const n = directives.created.length;
  const out = await api.retire('acme', 'marketing', MAIN);
  assert.equal(out.status, 'retired');
  assert.equal(out.channelState, null);
  assert.equal(directives.created.length, n + 1);
  const ev = audit.events.find((e) => e.event === 'specialist.retired');
  assert.equal(ev.data.channelUnbound.id, TEAMS_ID);
});

test('soul and identity: bound seats sign and are told D5; unbound seats stay backplane', () => {
  const bound = normalizeSpecialist(marketing(BIND));
  const plain = normalizeSpecialist(marketing());
  const soulBound = renderSoul(bound);
  assert.match(soulBound, /People reach you directly in Teams #marketing/);
  assert.match(soulBound, /end every reply in that channel with "— Marketing"/);
  assert.match(soulBound, /do not have the delegated Microsoft Graph identity/);
  assert.match(renderIdentity(bound), /end every reply with — Marketing/);
  assert.match(renderSoul(plain), /People talk to main\. You do not post in chat channels\./);
  assert.doesNotMatch(renderIdentity(plain), /bound channel/);
  assert.equal(platformSoulLayers().length, 3);
  const named = normalizeSpecialist(marketing({ ...BIND, identity: { name: 'Mara' } }));
  assert.match(renderIdentity(named), /— Mara/);
});

test('projectionEffect: binding changes need a restart; an unchanged binding does not', () => {
  const bound = normalizeSpecialist(marketing({ ...BIND, dataAccess: ['workspace'] }));
  const plain = normalizeSpecialist(marketing({ dataAccess: ['workspace'] }));
  assert.equal(projectionEffect(plain).usableAfter, 'reload');
  assert.equal(projectionEffect(plain).channelBinding, 'none');
  assert.equal(projectionEffect(bound, plain).usableAfter, 'restart');
  assert.equal(projectionEffect(bound, bound).channelBinding, 'unchanged');
  assert.equal(projectionEffect(bound, bound).usableAfter, 'reload');
  assert.equal(projectionEffect(plain, bound).channelBinding, 'restart');
});

test('classify: an approved binding that is unchanged is not a new approval', () => {
  const spec = normalizeSpecialist(marketing(BIND));
  assert.equal(
    classifySpecialist(spec, ENT, { updating: true, liveChannel: spec.channel }).decision,
    'apply',
  );
  assert.equal(
    classifySpecialist(spec, ENT, { updating: true, liveChannel: null }).decision,
    'spoke-admin',
  );
});

test('sidecar result: channel state is recorded on bound seats only, and junk is ignored', async () => {
  const { api } = harness();
  await api.create('acme', marketing(BIND), MAIN);
  await api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  await api.create('acme', marketing({ id: 'sales', name: 'Sales' }), MAIN);
  await specialistDirectiveFollowup(
    {
      type: 'reconcile-specialists',
      status: 'done',
      slug: 'acme',
      result: {
        channels: {
          marketing: { state: 'unverified', reason: 'no session yet' },
          sales: { state: 'bound' },
          ghost: { state: 'bound' },
        },
      },
    },
    { specialists: api, directives: null },
  );
  const m = await api.get('acme', 'marketing');
  assert.equal(m.channelState.state, 'unverified');
  assert.equal(m.channelState.reason, 'no session yet');
  const s = await api.get('acme', 'sales');
  assert.equal(s.channelState, null, 'a seat without a channel never records a state');
  await specialistDirectiveFollowup(
    {
      type: 'reconcile-specialists',
      status: 'done',
      slug: 'acme',
      result: { channels: { marketing: { state: 'hacked' } } },
    },
    { specialists: api, directives: null },
  );
  assert.equal((await api.get('acme', 'marketing')).channelState.state, 'unverified');
});
