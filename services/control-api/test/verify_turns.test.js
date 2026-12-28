// Spoke verification is a hub-agent route. It does not post, does not open a conversation,
// and a raw directive (hub token included) cannot mint the same type.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireHumanRoute } from '../src/app.js';
import { Conversations } from '../src/conversations.js';
import { Directives, validateDirectiveInput, validateVerifyTurnParams } from '../src/directives.js';
import { declareIdentity } from '../src/spoke-broker-identity-contract.js';
import { FakeAudit, FakePool, MemPool } from './fakes.js';

function readyIdentity(slug) {
  const declared = declareIdentity(slug);
  if (!declared.ok) throw new Error(declared.detail);
  return { ...declared.value, state: 'ready', killSwitch: false };
}

function setup({ spokePersonas = async () => ['santiago-sales', 'main'], spokeIdentities } = {}) {
  const pool = new MemPool();
  const directivePool = new FakePool();
  const audit = new FakeAudit();
  const calls = [];
  const directives = new Directives({
    pool: directivePool,
    kube: null,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const conversations = new Conversations({
    pool,
    audit,
    directives,
    hubSlug: 'hub',
    chat: { url: 'https://chat.example.test', team: 'brightwire', channel: 'town-square' },
    assistantToken: 'mm-assistant-token-0123456789',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init?.method });
      throw new Error('mattermost must not be called');
    },
    spokePersonas,
    spokeIdentities:
      spokeIdentities === undefined ? async (slug) => readyIdentity(slug) : spokeIdentities,
  });
  return { pool, directivePool, audit, calls, conversations };
}

const carlos = {
  kind: 'hub-agent',
  persona: 'main',
  role: 'admin',
  slug: 'hub',
  subject: 'hub-agent:main',
};
const boardOwner = {
  kind: 'hub-agent',
  persona: 'board-owner',
  role: 'admin',
  slug: 'hub',
  subject: 'hub-agent:board-owner',
};
const body = {
  persona: 'santiago-sales',
  surface: 'mattermost',
  channel: 'sales',
  onBehalfOf: 'Casey',
  expectTool: 'sessions_send',
  message: 'Call sessions_send to main with private delivery. Do not post.',
};

test('a hub agent opens a verify-turn on the spoke and does not post or open a conversation', async () => {
  const { conversations, pool, directivePool, audit, calls } = setup();
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['brightwire']);
  const view = await conversations.verifySpoke(carlos, 'brightwire', body);
  assert.equal(view.persona, 'santiago-sales');
  assert.equal(view.slug, 'brightwire');
  assert.equal(view.surface, 'mattermost');
  assert.equal(view.channel, 'sales');
  assert.equal(view.expectTool, 'sessions_send');
  assert.equal(calls.length, 0);
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);

  const directive = directivePool.directives[0];
  assert.equal(directive.slug, 'brightwire');
  assert.equal(directive.type, 'verify-turn');
  assert.equal(directive.params.agent, 'santiago-sales');
  assert.equal(directive.params.timeoutSeconds, 300);
  assert.equal(directive.params.correlationId, `verify:${directive.ticket}`);
  assert.equal(directive.params.hubAgent.audit, 'Hub agent (Main) for Casey');
  assert.equal(directive.params.hubAgent.identity, 'hub-agent-brightwire');
  assert.equal('tools' in directive.params, false);
  assert.equal(directive.reason, 'Hub agent (Main) for Casey');
  const opened = audit.events.find((e) => e.event === 'verify_turn.opened');
  assert.equal(opened.subject, directive.id);
  assert.equal(opened.data.channel, 'sales');
  assert.equal(opened.data.expectTool, 'sessions_send');
  assert.ok(!JSON.stringify(opened).includes('token'));

  const owner = await conversations.verifySpoke(boardOwner, 'brightwire', body);
  assert.equal(
    directivePool.directives[1].params.hubAgent.audit,
    'Hub agent (Board-Owner) for Casey',
  );
  assert.ok(owner.directiveId);
});

test('humans, the hub token, a tenant, a hub persona, and a raw directive cannot start a verification', async () => {
  const { conversations, pool, directivePool, calls } = setup();
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['brightwire']);
  const human = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'casey@brightwire.ai',
    subject: 'sub',
    client: 'cursor',
  };
  await assert.rejects(
    () => conversations.verifySpoke(human, 'brightwire', body),
    (e) => e.status === 403 && e.details.code === 'not_hub_agent',
  );
  await assert.rejects(
    () => conversations.verifySpoke({ kind: 'hub', slug: null }, 'brightwire', body),
    (e) => e.status === 403,
  );
  await assert.rejects(
    () => conversations.verifySpoke({ kind: 'tenant', slug: 'brightwire' }, 'brightwire', body),
    (e) => e.status === 403,
  );
  await pool.query(`INSERT INTO tokens (persona, kind, slug, revoked_at) VALUES ($1,$2,$3,$4)`, [
    'main',
    'hub-agent',
    'hub',
    null,
  ]);
  await assert.rejects(
    () => conversations.verifySpoke(carlos, 'hub', { ...body, persona: 'main' }),
    (e) => e.status === 403 && e.details.code === 'not_spoke',
  );
  await assert.rejects(
    () => conversations.verifySpoke(carlos, 'brightwire', { ...body, onBehalfOf: '' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => conversations.verifySpoke(carlos, 'brightwire', { ...body, persona: 'ghost' }),
    (e) => e.status === 400 && e.details.code === 'unknown_persona',
  );
  assert.throws(
    () =>
      requireHumanRoute(human, 'POST', '/api/tenants/:slug/verify-turns', { slug: 'brightwire' }),
    /not accepted/,
  );
  assert.throws(
    () =>
      validateDirectiveInput({
        type: 'verify-turn',
        reason: 'hub token tries the raw type',
        params: {},
      }),
    (e) => e.status === 400 && /spoke verify route/.test(e.message),
  );
  assert.equal(directivePool.directives.length, 0);
  assert.equal(calls.length, 0);
});

test('an unready hub agent identity refuses before a directive exists', async () => {
  const { conversations, pool, directivePool } = setup({
    spokeIdentities: async () => ({ ...readyIdentity('brightwire'), state: 'disabled' }),
  });
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['brightwire']);
  await assert.rejects(
    () => conversations.verifySpoke(carlos, 'brightwire', body),
    (e) => e.status === 403 && e.details.code === 'identity_disabled',
  );
  assert.equal(directivePool.directives.length, 0);
});

test('verify-turn params require the channel, the stamp, and no tool allowlist', () => {
  const stamp = {
    kind: 'hub-agent',
    actor: 'hub-agent',
    identity: 'hub-agent-brightwire',
    label: 'Hub agent',
    hubAgent: 'Main',
    onBehalfOf: 'Casey',
    audit: 'Hub agent (Main) for Casey',
    tenant: 'brightwire',
  };
  const ok = validateVerifyTurnParams(
    {
      agent: 'santiago-sales',
      surface: 'mattermost',
      channel: 'sales',
      message: 'check',
      correlationId: 'verify:11111111-1111-4111-8111-111111111111',
      hubAgent: stamp,
      expectTool: 'sessions_send',
    },
    { allowHubAgentStamp: true },
  );
  assert.equal(ok.expectTool, 'sessions_send');
  assert.equal(ok.timeoutSeconds, 300);
  assert.equal('tools' in ok, false);
  assert.throws(
    () => validateVerifyTurnParams({ ...ok, channel: '../sales' }, { allowHubAgentStamp: true }),
    /channel/,
  );
  assert.throws(() => validateVerifyTurnParams(ok), /hubAgent is only set/);
});

test('verification accepts bounded full Teams conversation ids only on Teams', () => {
  const channel = '19:0123456789abcdef@thread.tacv2';
  const base = {
    agent: 'main',
    surface: 'msteams',
    channel,
    message: 'Read-only test',
    correlationId: 'verify:11111111-1111-4111-8111-111111111111',
    hubAgent: {
      kind: 'hub-agent',
      actor: 'hub-agent',
      identity: 'hub-agent-example',
      label: 'Hub agent',
      hubAgent: 'Main',
      onBehalfOf: 'Casey',
      audit: 'Hub agent (Main) for Casey',
      tenant: 'example',
    },
  };
  assert.equal(validateVerifyTurnParams(base, { allowHubAgentStamp: true }).channel, channel);
  for (const invalid of [
    '19:x@thread.tacv2:thread:reply',
    '19:x@thread.tacv2;messageid=123',
    '19:x@thread.tacv2/path',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    '19:' + 'a'.repeat(201) + '@thread.tacv2',
    '19:x@thread.tacv2\nspoof',
  ]) {
    assert.throws(() => validateVerifyTurnParams({ ...base, channel: invalid }), /params.channel/);
  }
  assert.throws(
    () => validateVerifyTurnParams({ ...base, surface: 'mattermost' }),
    /params.channel/,
  );
});

test('verify-turn validates expectTarget and expectReply and never leaks expectReply (#2797)', async () => {
  const { conversations, pool, directivePool, audit } = setup();
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['brightwire']);
  const stamp = {
    kind: 'hub-agent',
    actor: 'hub-agent',
    identity: 'hub-agent-brightwire',
    label: 'Hub agent',
    hubAgent: 'Main',
    onBehalfOf: 'Casey',
    audit: 'Hub agent (Main) for Casey',
    tenant: 'brightwire',
  };
  const base = {
    agent: 'santiago-sales',
    surface: 'mattermost',
    channel: 'sales',
    message: 'Check delegation',
    correlationId: 'verify:22222222-2222-4222-8222-222222222222',
    hubAgent: stamp,
    expectTool: 'sessions_send',
  };

  const valid = validateVerifyTurnParams(
    { ...base, expectTarget: 'engineering', expectReply: 'AUDIT-PHRASE-99' },
    { allowHubAgentStamp: true },
  );
  assert.equal(valid.expectTarget, 'engineering');
  assert.equal(valid.expectReply, 'AUDIT-PHRASE-99');

  assert.throws(
    () =>
      validateVerifyTurnParams(
        { ...base, expectTool: null, expectTarget: 'engineering' },
        { allowHubAgentStamp: true },
      ),
    /expectTool/,
  );
  assert.throws(
    () =>
      validateVerifyTurnParams(
        { ...base, expectTool: null, expectReply: 'AUDIT-PHRASE-99' },
        { allowHubAgentStamp: true },
      ),
    /expectTool/,
  );
  assert.throws(
    () =>
      validateVerifyTurnParams(
        { ...base, expectTarget: 'Bad Target' },
        { allowHubAgentStamp: true },
      ),
    /expectTarget/,
  );
  assert.throws(
    () =>
      validateVerifyTurnParams(
        { ...base, expectReply: 'line1\nline2' },
        { allowHubAgentStamp: true },
      ),
    /expectReply/,
  );
  assert.throws(
    () =>
      validateVerifyTurnParams(
        { ...base, expectReply: 'a'.repeat(201) },
        { allowHubAgentStamp: true },
      ),
    /expectReply/,
  );

  const view = await conversations.verifySpoke(carlos, 'brightwire', {
    ...body,
    expectTarget: 'engineering',
    expectReply: 'AUDIT-PHRASE-99',
  });
  assert.equal(view.expectTarget, 'engineering');
  assert.ok(!JSON.stringify(view).includes('AUDIT-PHRASE-99'));

  const directive = directivePool.directives[0];
  assert.equal(directive.params.expectTarget, 'engineering');
  assert.equal(directive.params.expectReply, 'AUDIT-PHRASE-99');

  const opened = audit.events.find((e) => e.event === 'verify_turn.opened');
  assert.equal(opened.data.expectTarget, 'engineering');
  assert.equal(opened.data.hasExpectReply, true);
  assert.ok(!JSON.stringify(opened).includes('AUDIT-PHRASE-99'));
});
