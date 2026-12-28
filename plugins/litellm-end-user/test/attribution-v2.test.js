'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const mod = require('../dist/index.js');
const I = mod._internal;

// ─── isHumanTag ───────────────────────────────────────────────────────

test('isHumanTag: true for mm:, kc:, msteams:', () => {
  assert.equal(I.isHumanTag('mm:abc123'), true);
  assert.equal(I.isHumanTag('kc:sub-xyz'), true);
  assert.equal(I.isHumanTag('msteams:550e8400-e29b-41d4-a716-446655440000'), true);
});

test('isHumanTag: false for agent: and unknown', () => {
  assert.equal(I.isHumanTag('agent:cron'), false);
  assert.equal(I.isHumanTag('agent:main'), false);
  assert.equal(I.isHumanTag('unknown'), false);
  assert.equal(I.isHumanTag(''), false);
  assert.equal(I.isHumanTag(null), false);
});

// ─── isUuidLike ───────────────────────────────────────────────────────

test('isUuidLike: true for RFC 4122 UUIDs', () => {
  assert.equal(I.isUuidLike('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(I.isUuidLike('AABBCCDD-EEFF-1122-3344-556677889900'), true);
});

test('isUuidLike: true with mm:/msteams:/user: prefixes stripped', () => {
  assert.equal(I.isUuidLike('mm:550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(I.isUuidLike('msteams:550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(I.isUuidLike('user:550e8400-e29b-41d4-a716-446655440000'), true);
});

test('isUuidLike: false for non-UUID values', () => {
  assert.equal(I.isUuidLike('abc123'), false);
  assert.equal(I.isUuidLike('9oqxn39hm7y53n8izapgfdafja'), false);
  assert.equal(I.isUuidLike('not-a-uuid'), false);
  assert.equal(I.isUuidLike(''), false);
  assert.equal(I.isUuidLike(null), false);
});

// ─── extractHumanTag: Teams session + UUID sender ─────────────────────

test('extractHumanTag: Teams session + UUID sender → msteams:<id>', () => {
  const event = {
    senderId: '550e8400-e29b-41d4-a716-446655440000',
    sessionKey: 'agent:main:msteams:channel:abc:def',
  };
  const tag = I.extractHumanTag(event, {}, event.sessionKey);
  assert.equal(tag, 'msteams:550e8400-e29b-41d4-a716-446655440000');
});

// ─── extractHumanTag: MM session + 26char → mm: ───────────────────────

test('extractHumanTag: MM session + 26-char sender → mm:<id>', () => {
  const event = {
    senderId: '9oqxn39hm7y53n8izapgfdafja',
    sessionKey: 'agent:main:mattermost:channel:abc:thread:xyz',
  };
  const tag = I.extractHumanTag(event, {}, event.sessionKey);
  assert.equal(tag, 'mm:9oqxn39hm7y53n8izapgfdafja');
});

// ─── extractHumanTag: bare UUID without session → msteams: ────────────

test('extractHumanTag: bare UUID sender without session → msteams:<id>', () => {
  const event = {
    senderId: '550e8400-e29b-41d4-a716-446655440000',
  };
  const tag = I.extractHumanTag(event, {}, null);
  assert.equal(tag, 'msteams:550e8400-e29b-41d4-a716-446655440000');
});

// ─── extractHumanTag: already msteams: prefixed → returned as-is ──────

test('extractHumanTag: msteams: prefixed sender → returned as-is', () => {
  const event = {
    senderId: 'msteams:550e8400-e29b-41d4-a716-446655440000',
    sessionKey: 'agent:main:msteams:channel:abc',
  };
  const tag = I.extractHumanTag(event, {}, event.sessionKey);
  assert.equal(tag, 'msteams:550e8400-e29b-41d4-a716-446655440000');
});

// ─── resolveAutonomousFromSessionKey: cron with job name ──────────────

test('resolveAutonomousFromSessionKey: cron with job name → agent:cron:<job>', () => {
  const sk = 'agent:main:cron:fleet-heartbeat:run:abc123';
  assert.equal(I.resolveAutonomousFromSessionKey(sk), 'agent:cron:fleet-heartbeat');
});

test('resolveAutonomousFromSessionKey: cron with UUID job id → agent:cron:<uuid>', () => {
  const sk = 'agent:main:cron:550e8400-e29b-41d4-a716-446655440000:run:xyz';
  assert.equal(
    I.resolveAutonomousFromSessionKey(sk),
    'agent:cron:550e8400-e29b-41d4-a716-446655440000',
  );
});

test('resolveAutonomousFromSessionKey: cron without extractable job → agent:cron', () => {
  const sk = 'agent:main:cron::run:abc';
  assert.equal(I.resolveAutonomousFromSessionKey(sk), 'agent:cron');
});

test('resolveAutonomousFromSessionKey: heartbeat unchanged', () => {
  const sk = 'agent:main:heartbeat:abc';
  assert.equal(I.resolveAutonomousFromSessionKey(sk), 'agent:heartbeat');
});

test('resolveAutonomousFromSessionKey: subagent unchanged', () => {
  const sk = 'agent:main:subagent:worker1:abc';
  assert.equal(I.resolveAutonomousFromSessionKey(sk), 'agent:subagent-worker1');
});

// ─── injectUserIntoBody: cron tag sets bw_cron_job ────────────────────

test('injectUserIntoBody: agent:cron:jobX sets user + bw_cron_job', () => {
  const body = JSON.stringify({ model: 'gpt-4', messages: [] });
  const out = I.injectUserIntoBody(body, 'agent:cron:jobX', 'cron');
  const parsed = JSON.parse(out);
  assert.equal(parsed.user, 'agent:cron:jobX');
  assert.equal(parsed.litellm_metadata.end_user, 'agent:cron:jobX');
  assert.equal(parsed.litellm_metadata.bw_surface, 'cron');
  assert.equal(parsed.litellm_metadata.bw_cron_job, 'jobX');
});

test('injectUserIntoBody: agent:cron (no job) does NOT set bw_cron_job', () => {
  const body = JSON.stringify({ model: 'gpt-4', messages: [] });
  const out = I.injectUserIntoBody(body, 'agent:cron', 'cron');
  const parsed = JSON.parse(out);
  assert.equal(parsed.user, 'agent:cron');
  assert.equal(parsed.litellm_metadata.bw_cron_job, undefined);
});

test('injectUserIntoBody: msteams human tag sets end_user + surface', () => {
  const body = JSON.stringify({ model: 'gpt-4', messages: [] });
  const out = I.injectUserIntoBody(body, 'msteams:550e8400-e29b-41d4-a716-446655440000', 'msteams');
  const parsed = JSON.parse(out);
  assert.equal(parsed.user, 'msteams:550e8400-e29b-41d4-a716-446655440000');
  assert.equal(parsed.litellm_metadata.end_user, 'msteams:550e8400-e29b-41d4-a716-446655440000');
  assert.equal(parsed.litellm_metadata.bw_surface, 'msteams');
});

// ─── extractCronJobRef ────────────────────────────────────────────────

test('extractCronJobRef: job name from agent:main:cron:job:run:id', () => {
  assert.equal(I.extractCronJobRef('agent:main:cron:fleet-heartbeat:run:abc'), 'fleet-heartbeat');
});

test('extractCronJobRef: UUID job id', () => {
  assert.equal(
    I.extractCronJobRef('agent:main:cron:550e8400-e29b-41d4-a716-446655440000:run:xyz'),
    '550e8400-e29b-41d4-a716-446655440000',
  );
});

test('extractCronJobRef: null for non-cron key', () => {
  assert.equal(I.extractCronJobRef('agent:main:heartbeat:abc'), null);
});

test('extractCronJobRef: sanitizes special chars', () => {
  assert.equal(I.extractCronJobRef('agent:main:cron:my job@special:run:1'), 'my-job-special');
});

// ─── preserve: isHumanTag true for msteams → resolveIdentity preserve ─

test('preserve: msteams tag is isHumanTag → resolveIdentity preserve path works', () => {
  // When a session was previously stamped msteams: and before_agent_run fires
  // without senderId, the preserve path should return the msteams: tag.
  const sessionKey = 'agent:main:msteams:channel:abc:def';
  I.persistTag(sessionKey, 'msteams:550e8400-e29b-41d4-a716-446655440000', 'msteams');
  // Event without senderId (continuation turn)
  const event = { sessionKey };
  const result = I.resolveIdentity(event, {});
  assert.equal(result.tag, 'msteams:550e8400-e29b-41d4-a716-446655440000');
  assert.equal(result.surface, 'msteams');
});

// ─── surfaceFromSessionKey: msteams before mattermost ─────────────────

test('surfaceFromSessionKey: msteams detected before mattermost', () => {
  assert.equal(I.surfaceFromSessionKey('agent:main:msteams:channel:abc'), 'msteams');
  assert.equal(I.surfaceFromSessionKey('agent:main:mattermost:channel:abc'), 'mattermost');
  assert.equal(I.surfaceFromSessionKey('agent:main:cron:job:run:1'), 'cron');
});

// ─── normalizeSenderCandidate: msteams: prefix handling ───────────────

test('normalizeSenderCandidate: msteams: prefix returned as-is', () => {
  assert.equal(
    I.normalizeSenderCandidate('msteams:550e8400-e29b-41d4-a716-446655440000'),
    'msteams:550e8400-e29b-41d4-a716-446655440000',
  );
});

test('resolveIdentity: seat from the session key, including main; unknown only with no agent id', () => {
  assert.equal(
    I.resolveIdentity({ sessionKey: 'agent:main:mattermost:channel:x' }, {}).tag,
    'agent:main',
  );
  assert.equal(
    I.resolveIdentity({ sessionKey: 'agent:engineering:main' }, {}).tag,
    'agent:engineering',
  );
  assert.equal(
    I.resolveIdentity({ sessionKey: 'agent:oauth-pilot:main' }, {}).tag,
    'agent:oauth-pilot',
  );
  assert.equal(
    I.resolveIdentity(
      { sessionKey: 'agent:mateo-reliability:cron:axle.hub.fleet-health:run:1' },
      {},
    ).tag,
    'agent:mateo-reliability',
  );
  assert.equal(
    I.resolveIdentity(
      { sessionKey: 'agent:mateo-reliability:cron:axle.hub.fleet-health:run:1' },
      {},
    ).job,
    'job:axle.hub.fleet-health',
  );
  assert.equal(
    I.resolveIdentity({ sessionKey: 'agent:reviewer:heartbeat' }, {}).job,
    'job:heartbeat',
  );
  assert.equal(
    I.resolveIdentity({ agentId: 'diego-deployment' }, {}).tag,
    'agent:diego-deployment',
  );
  assert.equal(I.resolveIdentity({}, {}).tag, 'agent:unknown');
});

test('attributionTags: agent:<seat> and job:<key> for a pack cron', () => {
  const tags = I.attributionTags('agent:sonya-support:main');
  assert.ok(tags.includes('agent:sonya-support'));
  assert.equal(
    tags.some((t) => t.startsWith('job:')),
    false,
  );
  const cron = I.attributionTags('agent:miguel-model-ops:cron:axle.hub.harness-review:run:9');
  assert.ok(cron.includes('agent:miguel-model-ops'));
  assert.ok(cron.includes('job:axle.hub.harness-review'));
  assert.equal(I.jobTagFromSession('agent:engineering:subagent:worker'), 'job:subagent');
});

test('injectUserIntoBody: non-persona end_user yields to agent:<seat>; human end_user stays; job tag kept', () => {
  const cron = JSON.parse(
    I.injectUserIntoBody(
      JSON.stringify({ model: 'default', messages: [] }),
      'agent:cron:axle.hub.fleet-health',
      'cron',
      null,
      null,
      ['agent:mateo-reliability', 'job:axle.hub.fleet-health'],
    ),
  );
  assert.equal(cron.user, 'agent:mateo-reliability');
  assert.equal(cron.litellm_metadata.end_user, 'agent:mateo-reliability');
  assert.deepEqual(cron.litellm_metadata.tags, [
    'agent:mateo-reliability',
    'job:axle.hub.fleet-health',
  ]);
  assert.equal(cron.litellm_metadata.bw_cron_job, 'axle.hub.fleet-health');
  const human = JSON.parse(
    I.injectUserIntoBody(
      JSON.stringify({ model: 'default' }),
      'mm:person',
      'mattermost',
      null,
      null,
      ['agent:main'],
    ),
  );
  assert.equal(human.user, 'mm:person');
  assert.deepEqual(human.litellm_metadata.tags, ['agent:main', 'human:mm:person']);
  assert.deepEqual(human.metadata.tags, ['agent:main', 'human:mm:person']);
});

test('callHasAttribution: a bare proxy body fails; chat, compaction, cron, subagent, embeddings and rerank pass', () => {
  assert.equal(I.callHasAttribution({ model: 'default', messages: [] }), false);
  assert.throws(
    () =>
      I.requireAgentAttribution({
        model: 'default',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    /agent attribution/,
  );
  const stamp = (tag, sessionKey, body) =>
    JSON.parse(
      I.injectUserIntoBody(
        JSON.stringify(body),
        tag,
        'test',
        null,
        null,
        I.attributionTags(sessionKey),
      ),
    );
  const chat = stamp('mm:person', 'agent:main:mattermost:channel:x', {
    model: 'default',
    messages: [{ role: 'user', content: 'hi' }],
  });
  I.requireAgentAttribution(chat);
  assert.ok(chat.litellm_metadata.tags.includes('agent:main'));
  assert.ok(chat.litellm_metadata.tags.includes('human:mm:person'));
  // Fallback and compaction reuse the same session key, so they carry the seat.
  const compaction = stamp('agent:main', 'agent:main:mattermost:channel:x', {
    model: 'default',
    messages: [{ role: 'user', content: 'summarise' }],
  });
  I.requireAgentAttribution(compaction);
  const cron = stamp(
    'agent:cron:axle.hub.fleet-health',
    'agent:mateo-reliability:cron:axle.hub.fleet-health:run:1',
    { model: 'leaf', messages: [] },
  );
  I.requireAgentAttribution(cron);
  assert.ok(cron.litellm_metadata.tags.includes('job:axle.hub.fleet-health'));
  const sub = stamp('agent:subagent', 'agent:engineering:subagent:worker', {
    model: 'default',
    messages: [],
  });
  I.requireAgentAttribution(sub);
  assert.ok(sub.litellm_metadata.tags.includes('job:subagent'));
  const embed = stamp('agent:main', 'agent:main:main', {
    model: 'text-embedding-005',
    input: ['chunk'],
  });
  I.requireAgentAttribution(embed);
  const rerank = stamp('agent:main', 'agent:main:main', {
    model: 'semantic-ranker',
    query: 'q',
    documents: ['a'],
  });
  I.requireAgentAttribution(rerank);
  assert.equal(I.urlLooksLikeProxy('http://10.128.15.243:4000/v1/rerank'), true);
  assert.equal(I.urlLooksLikeProxy('http://10.128.15.243:4000/v1/embeddings'), true);
  assert.equal(
    I.callHasAttribution({ litellm_metadata: { tags: ['agent:unknown', 'job:cron'] } }),
    false,
  );
  assert.equal(I.callHasAttribution({ metadata: { tags: ['agent:rag', 'job:rag-query'] } }), true);
});

test('normalizeSenderCandidate: msteams:user:ID stripped', () => {
  assert.equal(
    I.normalizeSenderCandidate('msteams:user:550e8400-e29b-41d4-a716-446655440000'),
    '550e8400-e29b-41d4-a716-446655440000',
  );
});
