import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DirectiveLoop, MANIFEST, parseDirective, plan } from '../src/directives.js';

const cfg = {
  directivesConfigMap: 'axle-directives',
  directiveAnnotation: 'axle.dev/directive',
  resultAnnotation: 'axle.dev/directive-result',
  directivePollSeconds: 0,
  pod: { name: 'gw-1' },
};

class FakeKube {
  constructor(ann = {}) {
    this.cm = { metadata: { annotations: ann }, data: {} };
    this.patches = [];
  }
  async getConfigMap() {
    return this.cm;
  }
  async patchConfigMap(_n, patch) {
    this.patches.push(patch);
    Object.assign(this.cm.metadata.annotations, patch.metadata?.annotations || {});
    Object.assign(this.cm.data, patch.data || {});
  }
}

class FakeControlApi {
  constructor() {
    this.enabled = true;
    this.results = [];
    this.audits = [];
  }
  async postDirectiveResult(id, status, result) {
    this.results.push({ id, status, result });
  }
  async postAudit(event, data, subject) {
    this.audits.push({ event, data, subject });
  }
}

const directive = (over = {}) =>
  JSON.stringify({
    id: 'd1-aaaa-bbbb',
    type: 'run-diagnostic',
    reason: 'probe',
    ticket: 'T1',
    requester: 'hub',
    params: {},
    ...over,
  });

test('manifest is the PRD 10.4 set plus archive-personas (GT07) and reconcile-specialists; parsing validates ids', () => {
  assert.deepEqual([...MANIFEST].sort(), [
    'apply-overlay-patch',
    'archive-personas',
    'chat-turn',
    'hub-agent-post',
    'hub-notice',
    'idle-status',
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
  assert.ok(MANIFEST.includes('archive-personas'));
  assert.ok(MANIFEST.includes('reconcile-specialists'));
  assert.equal(parseDirective(undefined), null);
  assert.equal(parseDirective('not json').invalid, true);
  assert.equal(parseDirective(JSON.stringify({ type: 'restart' })).invalid, true);
  assert.equal(parseDirective(directive()).type, 'run-diagnostic');
});

test('plan: execute new, skip handled, skip already-resulted, reject off-manifest', () => {
  const handled = new Set();
  assert.equal(plan(directive(), undefined, handled).action, 'execute');
  assert.equal(
    plan(directive(), JSON.stringify({ id: 'd1-aaaa-bbbb', status: 'done' }), handled).alreadyDone,
    true,
  );
  handled.add('d1-aaaa-bbbb');
  assert.equal(plan(directive(), undefined, handled).action, 'none');
  const rej = plan(directive({ id: 'd2-aaaa-bbbb', type: 'exec' }), undefined, handled);
  assert.equal(rej.action, 'reject');
  assert.match(rej.error, /not in the sidecar manifest/);
  assert.equal(plan(undefined, undefined, handled).action, 'none');
});

test('loop executes once, records result annotation + data, reports to control api', async () => {
  const kube = new FakeKube({ 'axle.dev/directive': directive() });
  const api = new FakeControlApi();
  let calls = 0;
  const loop = new DirectiveLoop({
    kube,
    controlApi: api,
    config: cfg,
    handlers: {
      'run-diagnostic': async (d) => {
        calls++;
        return { ok: true, ticket: d.ticket };
      },
    },
  });
  await loop.pollOnce();
  await loop.pollOnce();
  assert.equal(calls, 1, 'executed exactly once');
  const rec = JSON.parse(kube.cm.metadata.annotations['axle.dev/directive-result']);
  assert.equal(rec.id, 'd1-aaaa-bbbb');
  assert.equal(rec.status, 'done');
  assert.equal(rec.pod, 'gw-1');
  assert.ok(kube.cm.data['last-result'].includes('"ok": true'));
  assert.deepEqual(api.results, [
    { id: 'd1-aaaa-bbbb', status: 'done', result: { ok: true, ticket: 'T1' } },
  ]);
  assert.equal(api.audits[0].event, 'sidecar.directive.done');
  assert.equal(api.audits[0].data.requester, 'hub');
  assert.equal(api.audits[0].data.reason, 'probe');
});

test('handler errors and __status map to failed / rejected; off-manifest never runs a handler', async () => {
  const kube = new FakeKube({
    'axle.dev/directive': directive({ id: 'f1-aaaa-bbbb', type: 'restart' }),
  });
  const api = new FakeControlApi();
  const loop = new DirectiveLoop({
    kube,
    controlApi: api,
    config: cfg,
    handlers: {
      restart: async () => {
        throw new Error('boom');
      },
      'rotate-tokens': async () => ({ __status: 'rejected', error: 'v1' }),
    },
  });
  await loop.pollOnce();
  assert.equal(api.results[0].status, 'failed');
  assert.equal(api.results[0].result.error, 'boom');

  kube.cm.metadata.annotations['axle.dev/directive'] = directive({
    id: 'r1-aaaa-bbbb',
    type: 'rotate-tokens',
  });
  await loop.pollOnce();
  assert.equal(api.results[1].status, 'rejected');

  let ran = false;
  kube.cm.metadata.annotations['axle.dev/directive'] = directive({
    id: 'x1-aaaa-bbbb',
    type: 'exec',
  });
  loop.handlers.exec = async () => {
    ran = true;
  };
  await loop.pollOnce();
  assert.equal(ran, false);
  assert.equal(api.results[2].status, 'rejected');
});

test('a sidecar restart does not re-execute a directive whose result is already recorded', async () => {
  const kube = new FakeKube({
    'axle.dev/directive': directive(),
    'axle.dev/directive-result': JSON.stringify({ id: 'd1-aaaa-bbbb', status: 'done' }),
  });
  let calls = 0;
  const loop = new DirectiveLoop({
    kube,
    controlApi: null,
    config: cfg,
    handlers: {
      'run-diagnostic': async () => {
        calls++;
        return {};
      },
    },
  });
  await loop.pollOnce();
  assert.equal(calls, 0);
});

test('default DirectiveLoop dispatches reconcile-specialists once, reports done, skips repeats; unknown exec stays rejected', async () => {
  const kube = new FakeKube({
    'axle.dev/directive': directive({
      id: 'c0f27038-8a9c-408f-811a-88a39d8a6ea9',
      type: 'reconcile-specialists',
      reason: 'accounting',
      ticket: 'U9',
    }),
  });
  const api = new FakeControlApi();
  let calls = 0;
  const loop = new DirectiveLoop({
    kube,
    controlApi: api,
    config: cfg,
    handlers: {
      'reconcile-specialists': async () => {
        calls++;
        return { status: 'applied', active: ['accounting'] };
      },
    },
  });
  assert.equal(loop.manifest, MANIFEST, 'uses default serial manifest (no custom override)');

  await loop.pollOnce();
  await loop.pollOnce();
  await loop.pollOnce();
  assert.equal(calls, 1, 'executed exactly once');
  const rec = JSON.parse(kube.cm.metadata.annotations['axle.dev/directive-result']);
  assert.equal(rec.id, 'c0f27038-8a9c-408f-811a-88a39d8a6ea9');
  assert.equal(rec.type, 'reconcile-specialists');
  assert.equal(rec.status, 'done');
  assert.deepEqual(rec.result, { status: 'applied', active: ['accounting'] });
  assert.deepEqual(api.results, [
    {
      id: 'c0f27038-8a9c-408f-811a-88a39d8a6ea9',
      status: 'done',
      result: { status: 'applied', active: ['accounting'] },
    },
  ]);
  assert.equal(api.audits[0].event, 'sidecar.directive.done');

  let ran = false;
  kube.cm.metadata.annotations['axle.dev/directive'] = directive({
    id: 'x2-aaaa-bbbb',
    type: 'exec',
  });
  loop.handlers.exec = async () => {
    ran = true;
  };
  await loop.pollOnce();
  assert.equal(ran, false);
  assert.equal(api.results[1].status, 'rejected');
  assert.match(api.results[1].result.error, /type exec is not in the sidecar manifest/);
});
