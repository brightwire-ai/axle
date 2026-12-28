// Hub-owned verify-turns (surface: "hub") let a hub agent verify a spoke seat without requiring
// an existing Mattermost or Teams channel session, while preserving strict validation for external
// channel surfaces and refusing raw verify-turn directives.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Conversations } from '../src/conversations.js';
import {
  Directives,
  VERIFY_TURN_SURFACES,
  validateDirectiveInput,
  validateVerifyTurnParams,
} from '../src/directives.js';
import { declareIdentity } from '../src/spoke-broker-identity-contract.js';
import { FakeAudit, FakePool, MemPool } from './fakes.js';

function readyIdentity(slug) {
  const declared = declareIdentity(slug);
  if (!declared.ok) throw new Error(declared.detail);
  return { ...declared.value, state: 'ready', killSwitch: false };
}

function setup() {
  const pool = new MemPool();
  const directivePool = new FakePool();
  const audit = new FakeAudit();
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
    chat: { url: 'https://chat.example.test', team: 'acme', channel: 'town-square' },
    assistantToken: 'mm-assistant-token-0123456789',
    fetchImpl: async () => {
      throw new Error('chat server must not be called for verify-turns');
    },
    spokePersonas: async () => ['main', 'sales'],
    spokeIdentities: async (slug) => readyIdentity(slug),
  });
  return { pool, directivePool, audit, conversations };
}

const hubAgent = {
  kind: 'hub-agent',
  persona: 'main',
  role: 'admin',
  slug: 'hub',
  subject: 'hub-agent:main',
};

const stamp = {
  kind: 'hub-agent',
  actor: 'hub-agent',
  identity: 'hub-agent-acme',
  label: 'Hub agent',
  hubAgent: 'Main',
  onBehalfOf: 'Casey',
  audit: 'Hub agent (Main) for Casey',
  tenant: 'acme',
};

test('VERIFY_TURN_SURFACES includes hub alongside mattermost and msteams', () => {
  assert.deepEqual([...VERIFY_TURN_SURFACES], ['mattermost', 'msteams', 'hub']);
});

test('validateVerifyTurnParams accepts surface hub with omitted or named channel and no tool allowlist', () => {
  const base = {
    agent: 'main',
    surface: 'hub',
    message: 'Call delegate_to_specialist and report evidence.',
    correlationId: 'verify:11111111-1111-4111-8111-111111111111',
    hubAgent: stamp,
    expectTool: 'delegate_to_specialist',
  };

  const defaulted = validateVerifyTurnParams(base, { allowHubAgentStamp: true });
  assert.equal(defaulted.surface, 'hub');
  assert.equal(defaulted.channel, 'hub');
  assert.equal(defaulted.expectTool, 'delegate_to_specialist');
  assert.equal(defaulted.timeoutSeconds, 300);
  assert.equal('tools' in defaulted, false);

  const blank = validateVerifyTurnParams({ ...base, channel: '   ' }, { allowHubAgentStamp: true });
  assert.equal(blank.channel, 'hub');

  const named = validateVerifyTurnParams(
    { ...base, channel: 'outlook-check' },
    { allowHubAgentStamp: true },
  );
  assert.equal(named.channel, 'outlook-check');

  for (const bad of ['../escape', 'hub/sub', '19:0123456789abcdef@thread.tacv2']) {
    assert.throws(
      () => validateVerifyTurnParams({ ...base, channel: bad }, { allowHubAgentStamp: true }),
      /params\.channel/,
    );
  }
});

test('validateVerifyTurnParams still requires channel on mattermost and msteams and refuses unknown surfaces', () => {
  const base = {
    agent: 'main',
    message: 'check',
    correlationId: 'verify:11111111-1111-4111-8111-111111111111',
    hubAgent: stamp,
  };
  assert.throws(
    () =>
      validateVerifyTurnParams({ ...base, surface: 'mattermost' }, { allowHubAgentStamp: true }),
    /params\.channel/,
  );
  assert.throws(
    () => validateVerifyTurnParams({ ...base, surface: 'msteams' }, { allowHubAgentStamp: true }),
    /params\.channel/,
  );
  assert.throws(
    () =>
      validateVerifyTurnParams(
        { ...base, surface: 'slack', channel: 'general' },
        { allowHubAgentStamp: true },
      ),
    /params\.surface must be one of mattermost, msteams, hub/,
  );
  assert.throws(
    () => validateVerifyTurnParams({ ...base, surface: 'hub' }, { allowHubAgentStamp: false }),
    /hubAgent is only set/,
  );
  assert.throws(
    () =>
      validateDirectiveInput({
        type: 'verify-turn',
        reason: 'raw directive attempt',
        params: { ...base, surface: 'hub' },
      }),
    /spoke verify route/,
  );
});

test('verifySpoke opens a hub-surface verify-turn directive without posting or creating a conversation', async () => {
  const { conversations, pool, directivePool, audit } = setup();
  await pool.query('INSERT INTO tenants (slug) VALUES ($1)', ['acme']);

  const view = await conversations.verifySpoke(hubAgent, 'acme', {
    persona: 'main',
    surface: 'hub',
    onBehalfOf: 'Casey',
    expectTool: 'delegate_to_specialist',
    message: 'TEST verification on hub-owned session.',
  });

  assert.equal(view.slug, 'acme');
  assert.equal(view.persona, 'main');
  assert.equal(view.surface, 'hub');
  assert.equal(view.channel, 'hub');
  assert.equal(view.expectTool, 'delegate_to_specialist');
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);

  assert.equal(directivePool.directives.length, 1);
  const d = directivePool.directives[0];
  assert.equal(d.type, 'verify-turn');
  assert.equal(d.params.surface, 'hub');
  assert.equal(d.params.channel, 'hub');
  assert.equal(d.params.agent, 'main');
  assert.equal(d.params.correlationId, `verify:${d.ticket}`);
  assert.equal(d.params.hubAgent.audit, 'Hub agent (Main) for Casey');
  assert.equal('tools' in d.params, false);

  const opened = audit.events.find((e) => e.event === 'verify_turn.opened');
  assert.ok(opened);
  assert.equal(opened.data.surface, 'hub');
  assert.equal(opened.data.channel, 'hub');
  assert.equal(opened.data.expectTool, 'delegate_to_specialist');
});
