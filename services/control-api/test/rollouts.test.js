// rollout.snag scan (rollouts.js; gateway rollout queue PRD 4.8 / R12, plan card GR01): the
// digest-cadence scan that turns gateway log evidence into rollout.snag audit rows, reading only
// through the Diagnostics lane (pod summaries for termination times, capped redacted pod-log reads
// for the text; no Kubernetes permission change). The window is the six minutes after the recorded
// termination; a spoke whose gateway never terminated yields no row and is not even read.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Diagnostics } from '../src/diagnostics.js';
import {
  gatewayTerminations,
  parseLineTimestamp,
  SNAG_MARKER_RE,
  SNAG_WINDOW_SECONDS,
  scanSnags,
  snagHits,
} from '../src/rollouts.js';
import { FakeAudit, FakeKube } from './fakes.js';

const TENANTS = [
  { slug: 'hub', namespace: 'hub' },
  { slug: 'acme', namespace: '' },
  { slug: 'zeta', namespace: '' },
];
const tenants = {
  list: async () => TENANTS.map((t) => ({ ...t })),
  get: async (slug) => TENANTS.find((t) => t.slug === slug) || null,
};
const CONFIG = {
  namespacePrefix: 'spoke-',
  platformNamespaces: ['platform'],
  argocdNamespace: 'argocd',
  logMaxBytes: 65536,
  logMaxTailLines: 1000,
  hubSlug: 'hub',
};
const NOW = Date.parse('2026-11-03T08:20:00Z');
const TERMINATED_AT = '2026-11-03T08:09:30Z';
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const ANT_KEY = 'sk-ant-api03-' + 'A'.repeat(40);

/** Raw kube pod (what FakeKube.listPods returns) with a gateway container in the given status shape. */
function gatewayPod(name, ns, containerStatus) {
  return {
    metadata: { name, namespace: ns, labels: { 'axle.dev/component': 'gateway' } },
    spec: { containers: [{ name: 'gateway', image: 'ghcr.io/x/openclaw:1' }] },
    status: {
      phase: 'Running',
      startTime: '2026-11-03T08:00:00Z',
      containerStatuses: [
        { name: 'gateway', image: 'ghcr.io/x/openclaw:1', ready: true, ...containerStatus },
      ],
    },
  };
}
const restarted = {
  restartCount: 1,
  state: { running: { startedAt: '2026-11-03T08:10:00Z' } },
  lastState: { terminated: { reason: 'Completed', exitCode: 0, finishedAt: TERMINATED_AT } },
};
const neverRestarted = {
  restartCount: 0,
  state: { running: { startedAt: '2026-11-03T08:00:00Z' } },
};

test('scan: one seeded snag line within the six minutes after the termination yields exactly one rollout.snag row; a repeat scan appends nothing', async () => {
  const kube = new FakeKube();
  const diag = new Diagnostics({ kube, tenants, audit: new FakeAudit(), config: CONFIG });
  const audit = new FakeAudit();
  kube.pods['spoke-acme'] = [gatewayPod('gw-a', 'spoke-acme', restarted)];
  kube.pods.hub = [gatewayPod('hub-gw', 'hub', restarted)]; // no log seeded: the read fails and the scan carries on
  kube.logs['spoke-acme/gw-a/gateway'] = [
    '2026-11-03T08:05:00Z enqueue refused: GatewayDrainingError before the termination',
    '2026-11-03T08:10:00Z agent turn milestone',
    `2026-11-03T08:12:00Z reply "I hit a snag" session=s7 key=${ANT_KEY}`,
    '2026-11-03T08:16:00Z GatewayDrainingError past the window',
    '2026-11-03T08:17:00Z GatewayDrainingError without placement',
  ].join('\n');
  const seen = new Set();
  const out = await scanSnags({ diagnostics: diag, audit, seen, now: () => NOW });
  assert.deepEqual(out, { namespaces: 3, appended: 1 });
  assert.deepEqual(
    kube.logCalls.map((c) => c.ns),
    ['hub', 'spoke-acme'],
    'one read per pod with a termination (tenants list order); zeta is not read',
  );
  const acmeRead = kube.logCalls.find((c) => c.ns === 'spoke-acme');
  assert.deepEqual(acmeRead.params, {
    container: 'gateway',
    tailLines: 500,
    sinceSeconds: 630,
    limitBytes: 65536,
  });
  const rows = audit.events.filter((e) => e.event === 'rollout.snag');
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.slug, 'acme');
  assert.equal(row.actor, 'hub');
  assert.equal(row.subject, 'spoke-acme/gw-a/gateway');
  assert.equal(row.data.namespace, 'spoke-acme');
  assert.equal(row.data.pod, 'gw-a');
  assert.equal(row.data.terminatedAt, '2026-11-03T08:09:30.000Z');
  assert.equal(row.data.hitAt, '2026-11-03T08:12:00.000Z');
  assert.match(row.data.line, /reply "I hit a snag" session=s7 key=\[redacted:anthropic-key\]/);
  assert.ok(!row.data.line.includes(ANT_KEY), 'the matched line is redacted');
  assert.ok(
    !JSON.stringify(rows).includes('GatewayDrainingError'),
    'the out-of-window markers are not rows',
  );
  const again = await scanSnags({ diagnostics: diag, audit, seen, now: () => NOW });
  assert.deepEqual(again, { namespaces: 3, appended: 0 });
  assert.equal(
    audit.events.filter((e) => e.event === 'rollout.snag').length,
    1,
    'the same hit is one row however often the scan runs',
  );
});

test('scan: a spoke whose gateway never terminated yields zero rows and no log read', async () => {
  const kube = new FakeKube();
  const diag = new Diagnostics({ kube, tenants, audit: new FakeAudit(), config: CONFIG });
  const audit = new FakeAudit();
  kube.pods['spoke-zeta'] = [gatewayPod('gw-z', 'spoke-zeta', neverRestarted)];
  kube.logs['spoke-zeta/gw-z/gateway'] = '2026-11-03T08:12:00Z reply "I hit a snag"\n';
  const out = await scanSnags({ diagnostics: diag, audit, now: () => NOW });
  assert.deepEqual(out, { namespaces: 3, appended: 0 });
  assert.equal(kube.logCalls.length, 0, 'no termination on the pod status means no read at all');
  assert.ok(!audit.events.some((e) => e.event === 'rollout.snag'));
});

test('scan: a missing or failing read is skipped, not fatal, and diagnostics stays off is a no-op', async () => {
  const diag = new Diagnostics({ kube: null, tenants, audit: new FakeAudit(), config: CONFIG });
  assert.deepEqual(await scanSnags({ diagnostics: diag, audit: new FakeAudit(), now: () => NOW }), {
    namespaces: 0,
    appended: 0,
    skipped: true,
  });
  assert.deepEqual(await scanSnags({ diagnostics: null, audit: new FakeAudit() }), {
    namespaces: 0,
    appended: 0,
    skipped: true,
  });
});

test('snagHits: the window is the six minutes after the recorded termination; untimestamped marker lines cannot be placed', () => {
  const text = [
    '2026-11-03T08:09:30Z GatewayDrainingError at the start boundary',
    '2026-11-03T08:15:30Z GatewayDrainingError at the end boundary',
    '2026-11-03T08:15:31Z GatewayDrainingError one second late',
    '2026-11-03T08:09:29Z GatewayDrainingError before the termination',
    'GatewayDrainingError with no timestamp',
    '2026-11-03T08:10:00Z an unrelated line',
  ].join('\n');
  assert.equal(SNAG_WINDOW_SECONDS, 360);
  const hits = snagHits({ terminations: [TERMINATED_AT], text });
  assert.deepEqual(
    hits.map((h) => h.hitAt),
    ['2026-11-03T08:09:30.000Z', '2026-11-03T08:15:30.000Z'],
  );
  assert.equal(hits[0].terminatedAt, '2026-11-03T08:09:30.000Z');
  assert.deepEqual(snagHits({ terminations: [], text }), []);
  assert.deepEqual(
    snagHits({ terminations: [TERMINATED_AT], text: 'GatewayDrainingError\nI hit a snag\n' }),
    [],
    'no timestamp, no hit',
  );
  const long = `2026-11-03T08:10:00Z ${'x'.repeat(400)} GatewayDrainingError`;
  assert.ok(
    snagHits({ terminations: [TERMINATED_AT], text: long })[0].line.length <= 301,
    'the matched line is capped',
  );
  assert.ok(
    SNAG_MARKER_RE.test('reply: I hit a snag') &&
      SNAG_MARKER_RE.test('throw new GatewayDrainingError()'),
  );
  assert.equal(
    parseLineTimestamp('2026-11-03T08:09:30.123Z rest'),
    Date.parse('2026-11-03T08:09:30.123Z'),
  );
  assert.equal(parseLineTimestamp('no timestamp here'), null);
});

test('gatewayTerminations: the last terminated instance and a currently terminated container; other containers and unparseable times are ignored', () => {
  const running = {
    containers: [
      {
        name: 'gateway',
        state: 'running',
        restartCount: 1,
        lastState: { reason: 'Completed', exitCode: 0, finishedAt: TERMINATED_AT },
      },
    ],
  };
  assert.deepEqual(gatewayTerminations(running), [TERMINATED_AT]);
  const dead = {
    containers: [
      {
        name: 'gateway',
        state: 'terminated',
        reason: 'Completed',
        exitCode: 0,
        finishedAt: '2026-11-03T08:30:00Z',
        lastState: { reason: 'Completed', exitCode: 0, finishedAt: TERMINATED_AT },
      },
    ],
  };
  assert.deepEqual(gatewayTerminations(dead), [TERMINATED_AT, '2026-11-03T08:30:00Z']);
  assert.deepEqual(
    gatewayTerminations({ containers: [{ name: 'sidecar', state: 'running' }] }),
    [],
    'not a gateway pod',
  );
  assert.deepEqual(
    gatewayTerminations({
      containers: [{ name: 'gateway', state: 'running', lastState: { finishedAt: 'not-a-time' } }],
    }),
    [],
  );
  assert.deepEqual(gatewayTerminations(null), []);
});
