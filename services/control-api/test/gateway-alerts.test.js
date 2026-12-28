import assert from 'node:assert/strict';
import { test } from 'node:test';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { GatewayAlerts, restartMessage, tenantNamespace } from '../src/gateway-alerts.js';

function pod({ name, uid, component = 'gateway', containers }) {
  return {
    metadata: { name, uid, labels: component ? { 'axle.dev/component': component } : {} },
    status: { containerStatuses: containers },
  };
}

function gatewayContainer({ restartCount = 0, reason = '', exitCode = null, finishedAt = '' }) {
  return {
    name: 'gateway',
    restartCount,
    lastState:
      reason || finishedAt || exitCode != null
        ? { terminated: { reason, exitCode, finishedAt } }
        : {},
  };
}

function harness({ tenants, pods, postOk = true }) {
  const posts = [];
  const audits = [];
  const alerts = new GatewayAlerts({
    kube: {
      async listPods(ns) {
        if (pods[ns] instanceof Error) throw pods[ns];
        return { items: pods[ns] || [] };
      },
    },
    tenants: {
      async list() {
        return tenants;
      },
    },
    notifier: {
      enabled: true,
      async post(message) {
        if (!postOk) return { ok: false, reason: 'mattermost POST /posts -> 403' };
        posts.push(message);
        return { ok: true, postId: 'p1' };
      },
    },
    audit: {
      async append(event) {
        audits.push(event);
      },
    },
    namespacePrefix: 'spoke-',
  });
  return { alerts, posts, audits };
}

const oom = gatewayContainer({
  restartCount: 1,
  reason: 'OOMKilled',
  exitCode: 137,
  finishedAt: '2026-10-14T06:32:39Z',
});

test('tenant namespace uses the override, otherwise the prefix', () => {
  assert.equal(tenantNamespace({ slug: 'hub', namespace: 'hub' }), 'hub');
  assert.equal(
    tenantNamespace({ slug: 'tenant-a-energy', namespace: '' }),
    'spoke-tenant-a-energy',
  );
});

test('the first scan baselines an existing OOM and does not post', async () => {
  const { alerts, posts, audits } = harness({
    tenants: [{ slug: 'hub', namespace: 'hub', status: 'active' }],
    pods: { hub: [pod({ name: 'gateway-7d97f6b99c-zjtj5', uid: 'uid-oom', containers: [oom] })] },
  });
  assert.equal((await alerts.tick()).posted, 0);
  assert.deepEqual(posts, []);
  assert.deepEqual(audits, []);
  assert.equal((await alerts.tick()).posted, 0);
});

test('a new restart after the baseline posts once and audits counts only', async () => {
  const hubPod = pod({ name: 'gateway-7d97f6b99c-zjtj5', uid: 'uid-oom', containers: [oom] });
  const { alerts, posts, audits } = harness({
    tenants: [
      { slug: 'hub', namespace: 'hub', status: 'active' },
      { slug: 'tenant-a-energy', namespace: '', status: 'active' },
      { slug: 'gone', namespace: 'gone', status: 'decommissioned' },
    ],
    pods: {
      hub: [hubPod],
      'spoke-tenant-a-energy': [
        pod({
          name: 'gateway-spoke',
          uid: 'uid-spoke',
          containers: [
            gatewayContainer({ restartCount: 0 }),
            {
              name: 'sidecar',
              restartCount: 4,
              lastState: {
                terminated: {
                  reason: 'OOMKilled',
                  exitCode: 137,
                  finishedAt: '2026-10-14T01:00:00Z',
                },
              },
            },
          ],
        }),
      ],
    },
  });
  await alerts.tick();
  hubPod.status.containerStatuses = [
    gatewayContainer({
      restartCount: 2,
      reason: 'OOMKilled',
      exitCode: 137,
      finishedAt: '2026-10-14T08:00:00Z',
    }),
  ];
  assert.equal((await alerts.tick()).posted, 1);
  assert.match(posts[0], /namespace: hub/);
  assert.match(posts[0], /pod: gateway-7d97f6b99c-zjtj5/);
  assert.match(posts[0], /restartCount: 2/);
  assert.match(posts[0], /OOMKilled exit 137 finished 2026-10-14T08:00:00Z/);
  assert.equal(audits[0].event, 'gateway.restarted');
  assert.equal(audits[0].data.restartCount, 2);
  assert.equal(audits[0].data.reason, 'OOMKilled');
  assert.equal('logs' in audits[0].data, false);
  assert.equal((await alerts.tick()).posted, 0);
});

test('a failed post is retried and a pod list error does not baseline that namespace', async () => {
  const hubPod = pod({
    name: 'gateway-a',
    uid: 'uid-a',
    containers: [gatewayContainer({ restartCount: 0 })],
  });
  const { alerts, posts } = harness({
    tenants: [{ slug: 'hub', namespace: 'hub', status: 'active' }],
    pods: { hub: [hubPod] },
    postOk: false,
  });
  await alerts.tick();
  hubPod.status.containerStatuses = [oom];
  assert.equal((await alerts.tick()).posted, 0);
  alerts.notifier.post = async (message) => {
    posts.push(message);
    return { ok: true, postId: 'p2' };
  };
  assert.equal((await alerts.tick()).posted, 1);
  const blocked = harness({
    tenants: [{ slug: 'hub', namespace: 'hub', status: 'active' }],
    pods: { hub: new Error('kubernetes GET pods -> 403') },
  });
  await blocked.alerts.tick();
  blocked.alerts.kube.listPods = async () => ({
    items: [pod({ name: 'gateway-a', uid: 'uid-a', containers: [oom] })],
  });
  assert.equal((await blocked.alerts.tick()).posted, 0);
  assert.deepEqual(blocked.posts, []);
});
