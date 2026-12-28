import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  annotationPayload,
  DIRECTIVE_TYPES,
  Directives,
  validateDirectiveInput,
  validateHubNoticeParams,
  validateResultInput,
} from '../src/directives.js';
import { FakeAudit, FakeKube, FakePool } from './fakes.js';

test('directive types are exactly the PRD 10.4 set', () => {
  assert.deepEqual([...DIRECTIVE_TYPES].sort(), [
    'apply-overlay-patch',
    'archive-personas',
    'chat-turn',
    'hub-agent-post',
    'hub-notice',
    'model-auth-clear-cooldown',
    'model-auth-login',
    'model-auth-logout',
    'model-auth-probe',
    'model-auth-refresh',
    'pause',
    'reconcile-specialists',
    'reload-config',
    'restart',
    'resume',
    'rotate-tokens',
    'run-diagnostic',
    'run-subagent',
    'run-turn',
    'verify-turn',
  ]);
});

test('validation rejects unknown types and missing reason', () => {
  assert.throws(
    () => validateDirectiveInput({ type: 'exec', reason: 'x'.repeat(5) }),
    (e) => e.status === 400,
  );
  assert.throws(
    () =>
      validateDirectiveInput({
        type: 'run-subagent',
        reason: 'from a card',
        params: { task: 'do the work inline' },
      }),
    (e) => e.status === 400 && /dispatched from its card/.test(e.message),
  );
  assert.throws(
    () =>
      validateDirectiveInput({
        type: 'reconcile-specialists',
        reason: 'boot',
        params: { revision: 'abc' },
      }),
    (e) => e.status === 400 && /issued by the control api/.test(e.message),
  );
  assert.throws(
    () => validateDirectiveInput({ type: 'restart' }),
    (e) => e.status === 400,
  );
  assert.deepEqual(
    validateDirectiveInput({ type: 'restart', reason: ' because ', ticket: 'OPS-1' }),
    {
      type: 'restart',
      reason: 'because',
      ticket: 'OPS-1',
      params: {},
    },
  );
  assert.throws(
    () => validateResultInput({ status: 'queued' }),
    (e) => e.status === 400,
  );
});

test('hub-notice params (HA08): Teams or Mattermost channel, a bounded channel target, a plain message, a correlation id', () => {
  const ok = validateHubNoticeParams({
    channel: ' msteams ',
    target: ' conversation:19:abc-DEF_1@thread.tacv2 ',
    message: 'Hub request ...\nOutcome: done',
    correlationId: 'conversation:c-1',
  });
  assert.deepEqual(ok, {
    channel: 'msteams',
    target: 'conversation:19:abc-DEF_1@thread.tacv2',
    message: 'Hub request ...\nOutcome: done',
    correlationId: 'conversation:c-1',
  });
  assert.equal(
    validateHubNoticeParams({ channel: 'mattermost', target: 'channel:abc123', message: 'x' })
      .correlationId,
    '',
  );
  assert.equal(
    validateHubNoticeParams({
      channel: 'msteams',
      target: '19:abc@thread.tacv2;messageid=1700',
      message: 'x',
    }).target,
    '19:abc@thread.tacv2;messageid=1700',
  );
  const bad = [
    null,
    { channel: 'slack', target: 'conversation:1', message: 'x' },
    { target: 'conversation:1', message: 'x' },
    { channel: 'msteams', target: '', message: 'x' },
    { channel: 'msteams', target: 'conversation:19 abc', message: 'x' },
    { channel: 'msteams', target: 'conversation:19/abc', message: 'x' },
    { channel: 'msteams', target: `conversation:${'a'.repeat(200)}`, message: 'x' },
    { channel: 'msteams', target: 'conversation:1', message: '   ' },
    { channel: 'msteams', target: 'conversation:1', message: 'x'.repeat(2001) },
    { channel: 'msteams', target: 'conversation:1', message: 'a\0b' },
    { channel: 'msteams', target: 'conversation:1', message: 'x', correlationId: 'has space' },
  ];
  for (const p of bad)
    assert.throws(
      () => validateHubNoticeParams(p),
      (e) => e.status === 400,
      JSON.stringify(p),
    );
  const input = validateDirectiveInput({
    type: 'hub-notice',
    reason: 'teams note',
    params: { channel: 'msteams', target: 'conversation:1', message: 'hello' },
  });
  assert.equal(input.params.target, 'conversation:1');
  assert.throws(
    () =>
      validateDirectiveInput({
        type: 'hub-notice',
        reason: 'teams note',
        params: { channel: 'msteams', message: 'hello' },
      }),
    (e) => e.status === 400,
  );
});

test('annotation payload carries requester, reason and ticket', () => {
  const p = JSON.parse(
    annotationPayload({
      id: '1',
      type: 'run-diagnostic',
      reason: 'r',
      ticket: 't',
      params: {},
      requester: 'hub',
      dispatchedAt: new Date(0),
    }),
  );
  assert.equal(p.requester, 'hub');
  assert.equal(p.issuedAt, '1970-01-01T00:00:00.000Z');
});

test('create dispatches immediately, queues the second, completes and dispatches next', async () => {
  const pool = new FakePool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const k8sConfig = {
    namespacePrefix: 'spoke-',
    directivesConfigMap: 'axle-directives',
    directiveAnnotation: 'axle.dev/directive',
  };
  const d = new Directives({ pool, kube, audit, k8sConfig, timeoutSeconds: 900 });
  const hub = { kind: 'hub' };

  const first = await d.create(
    'acme',
    { type: 'run-diagnostic', reason: 'probe', ticket: 'T-1', params: {} },
    hub,
  );
  assert.equal(first.status, 'dispatched');
  const ann = JSON.parse(
    kube.configmaps['spoke-acme/axle-directives'].metadata.annotations['axle.dev/directive'],
  );
  assert.equal(ann.id, first.id);
  assert.equal(ann.requester, 'hub');

  const second = await d.create(
    'acme',
    { type: 'restart', reason: 'roll', ticket: '', params: {} },
    hub,
  );
  assert.equal(second.status, 'queued');

  const done = await d.complete(
    'acme',
    first.id,
    { status: 'done', result: { ok: true } },
    { kind: 'tenant', slug: 'acme' },
  );
  assert.equal(done.status, 'done');
  const after = JSON.parse(
    kube.configmaps['spoke-acme/axle-directives'].metadata.annotations['axle.dev/directive'],
  );
  assert.equal(after.id, second.id, 'next queued directive is dispatched after completion');

  const events = audit.events.map((e) => e.event);
  assert.deepEqual(events, [
    'directive.created',
    'directive.dispatched',
    'directive.created',
    'directive.done',
    'directive.dispatched',
  ]);
  const doneEvent = audit.events.find((e) => e.event === 'directive.done');
  assert.equal(doneEvent.actor, 'sidecar:acme');
  assert.equal(doneEvent.data.requester, 'hub');
  assert.equal(doneEvent.data.reason, 'probe');
  await assert.rejects(
    d.complete('acme', first.id, { status: 'done', result: {} }, hub),
    (e) => e.status === 409,
  );
});

test('dispatch failure marks the directive failed and surfaces 502/409', async () => {
  const pool = new FakePool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  kube.failWith = Object.assign(new Error('nope'), { status: 404 });
  const d = new Directives({
    pool,
    kube,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'a',
    },
    timeoutSeconds: 1,
  });
  await assert.rejects(
    d.create('acme', { type: 'restart', reason: 'roll', ticket: '', params: {} }, { kind: 'hub' }),
    (e) => e.status === 409,
  );
  const list = await d.list('acme');
  assert.equal(list[0].status, 'failed');
});

test('namespaceFor uses the tenant namespace override when set, else prefix+slug', async () => {
  const pool = new FakePool();
  const kube = new FakeKube();
  const tenants = {
    get: async (slug) =>
      slug === 'hub'
        ? { slug: 'hub', namespace: 'hub' }
        : slug === 'acme'
          ? { slug: 'acme', namespace: '' }
          : null,
  };
  const d = new Directives({
    pool,
    kube,
    audit: new FakeAudit(),
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
    tenants,
  });
  assert.equal(await d.namespaceFor('hub'), 'hub');
  assert.equal(await d.namespaceFor('acme'), 'spoke-acme');
  assert.equal(await d.namespaceFor('unknown'), 'spoke-unknown');
  const agent = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'reliability',
    scopes: ['directives:restart'],
  };
  const created = await d.create(
    'hub',
    { type: 'restart', reason: 'roll the hub', ticket: '', params: {} },
    agent,
  );
  assert.equal(created.requester, 'hub-agent:reliability');
  assert.ok(kube.configmaps['hub/axle-directives'], 'written to the override namespace');
  assert.equal(kube.configmaps['spoke-hub/axle-directives'], undefined);
  assert.equal(
    JSON.parse(kube.configmaps['hub/axle-directives'].metadata.annotations['axle.dev/directive'])
      .requester,
    'hub-agent:reliability',
  );
  const noTenants = new Directives({
    pool,
    kube,
    audit: new FakeAudit(),
    k8sConfig: { namespacePrefix: 'spoke-', directivesConfigMap: 'x', directiveAnnotation: 'a' },
    timeoutSeconds: 900,
  });
  assert.equal(await noTenants.namespaceFor('hub'), 'spoke-hub');
});

test('a decommissioned tenant (left the roster, e.g. migrated to another hub) gets no directive: 409, nothing queued', async () => {
  const pool = new FakePool();
  const kube = new FakeKube();
  const audit = new FakeAudit();
  const tenants = {
    get: async (slug) =>
      ({
        gone: { slug: 'gone', status: 'decommissioned', namespace: '' },
        acme: { slug: 'acme', status: 'active', namespace: '' },
      })[slug] || null,
  };
  const d = new Directives({
    pool,
    kube,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
    tenants,
  });
  const hub = { kind: 'hub' };
  await assert.rejects(
    d.create(
      'gone',
      { type: 'run-diagnostic', reason: 'fleet-health RED', ticket: '', params: {} },
      hub,
    ),
    (e) => e.status === 409 && /decommissioned/.test(e.message) && /retired/.test(e.message),
  );
  assert.equal(
    kube.configmaps['spoke-gone/axle-directives'],
    undefined,
    'nothing written to the retired namespace',
  );
  assert.equal(audit.events.length, 0, 'no directive.created audit row');
  const ok = await d.create(
    'acme',
    { type: 'run-diagnostic', reason: 'probe', ticket: '', params: {} },
    hub,
  );
  assert.equal(ok.status, 'dispatched');
  // A failed status lookup never blocks a directive.
  const flaky = new Directives({
    pool,
    kube,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
    tenants: {
      get: async () => {
        throw new Error('db down');
      },
    },
  });
  assert.equal(
    (
      await flaky.create(
        'acme',
        { type: 'run-diagnostic', reason: 'probe 2', ticket: '', params: {} },
        hub,
      )
    ).slug,
    'acme',
  );
});
