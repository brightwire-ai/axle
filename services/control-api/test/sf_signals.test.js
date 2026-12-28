// Software Factory Phase 4 (plan unit S401, SF PRD decision 35, N1/N2/N4).
// Tests hub-only production signal extraction, strict field allowlisting,
// deduplication into counted events, drop accounting, and flag-off inertia.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeRunners } from '../src/runner-metrics.js';
import { SF_COUNTER_EVENTS } from '../src/sf-counters.js';
import {
  ALLOWED_SIGNAL_FIELDS,
  ALLOWED_SIGNAL_KINDS,
  collectHubSignals,
  fingerprintSignal,
  SfSignalsRecorder,
  SIGNAL_ACCEPTED_EVENT,
  SIGNAL_DROPPED_EVENT,
  sanitizeSignal,
} from '../src/sf-signals.js';
import { FakeAudit } from './fakes.js';

const FAKE_GH_TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
// biome-ignore lint/style/useTemplate: split synthetic token fixtures so scanners see test data cleanly
const FAKE_API_KEY = 'sk-ant-api03-' + 'X'.repeat(32);
const SAMPLE_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

test('exports expected constants, frozen allowlists, and S104 counter bindings', () => {
  assert.equal(SIGNAL_ACCEPTED_EVENT, 'sf.signal-accepted');
  assert.equal(SIGNAL_DROPPED_EVENT, 'sf.signal-dropped');
  assert.equal(Object.isFrozen(ALLOWED_SIGNAL_KINDS), true);
  assert.deepEqual(ALLOWED_SIGNAL_KINDS, ['release-state', 'gateway-restart', 'rollout-snag']);
  assert.equal(Object.isFrozen(ALLOWED_SIGNAL_FIELDS), true);
  assert.deepEqual(ALLOWED_SIGNAL_FIELDS, [
    'kind',
    'component',
    'fingerprint',
    'status',
    'count',
    'commitSha',
    'runId',
    'observedAt',
  ]);
  assert.equal(SF_COUNTER_EVENTS.signalsAccepted, SIGNAL_ACCEPTED_EVENT);
  assert.equal(SF_COUNTER_EVENTS.signalsDropped, SIGNAL_DROPPED_EVENT);

  const summary = summarizeRunners([]);
  assert.equal(summary.signalsAccepted, 0);
  assert.equal(summary.signalsDropped, 0);
});

test('fingerprintSignal is deterministic and ignores count, observedAt, and unlisted fields', () => {
  const a = fingerprintSignal({
    kind: 'gateway-restart',
    component: 'hub/gateway',
    status: 'OOMKilled',
    count: 1,
    observedAt: '2026-12-09T10:00:00Z',
  });
  const b = fingerprintSignal({
    kind: 'gateway-restart',
    component: 'hub/gateway',
    status: 'OOMKilled',
    count: 99,
    observedAt: '2026-12-09T12:34:56Z',
    message: 'ignored text',
  });
  const c = fingerprintSignal({
    kind: 'gateway-restart',
    component: 'hub/gateway',
    status: 'Error',
  });
  assert.match(a, /^[0-9a-f]{24}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(fingerprintSignal(null), /^[0-9a-f]{24}$/);
});

test('sanitizeSignal retains only allowlisted fields and strips unlisted content-bearing fields', () => {
  const res = sanitizeSignal({
    kind: 'gateway-restart',
    component: 'spoke-acme/gateway',
    status: 'OOMKilled',
    count: 2,
    commitSha: SAMPLE_SHA.toUpperCase(),
    runId: 'run-42',
    observedAt: '2026-12-09T18:00:00Z',
    message: 'customer private message body',
    chatText: 'hello from user chat',
    prompt: 'system prompt text',
    token: FAKE_GH_TOKEN,
    body: { secret: FAKE_API_KEY },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, null);
  assert.deepEqual(res.droppedFields, ['message', 'chatText', 'prompt', 'token', 'body']);
  assert.deepEqual(Object.keys(res.signal).sort(), [...ALLOWED_SIGNAL_FIELDS].sort());
  assert.equal(res.signal.kind, 'gateway-restart');
  assert.equal(res.signal.component, 'spoke-acme/gateway');
  assert.equal(res.signal.status, 'OOMKilled');
  assert.equal(res.signal.count, 2);
  assert.equal(res.signal.commitSha, SAMPLE_SHA);
  assert.equal(res.signal.runId, 'run-42');
  assert.equal(res.signal.observedAt, '2026-12-09T18:00:00.000Z');
  assert.match(res.signal.fingerprint, /^[0-9a-f]{24}$/);

  const serialized = JSON.stringify(res.signal);
  assert.equal(serialized.includes('customer private'), false);
  assert.equal(serialized.includes('hello from user'), false);
  assert.equal(serialized.includes(FAKE_GH_TOKEN), false);
  assert.equal(serialized.includes(FAKE_API_KEY), false);
});

test('sanitizeSignal rejects malformed inputs, invalid kinds, and secrets in allowlisted fields without throwing', () => {
  assert.equal(sanitizeSignal(null).ok, false);
  assert.equal(sanitizeSignal([]).ok, false);
  assert.equal(sanitizeSignal('not-an-object').ok, false);
  assert.equal(sanitizeSignal({ kind: 'unknown-kind', component: 'hub' }).reason, 'invalid-kind');
  assert.equal(
    sanitizeSignal({ kind: 'release-state', component: '' }).reason,
    'invalid-component',
  );
  assert.equal(
    sanitizeSignal({ kind: 'release-state', component: `Bearer ${FAKE_GH_TOKEN}` }).reason,
    'invalid-component',
  );
  assert.equal(
    sanitizeSignal({ kind: 'release-state', component: 'hub', fingerprint: FAKE_API_KEY }).reason,
    'invalid-fingerprint',
  );
  assert.equal(
    sanitizeSignal({ kind: 'release-state', component: 'hub', status: `err ${FAKE_GH_TOKEN}` })
      .reason,
    'invalid-status',
  );
  assert.equal(
    sanitizeSignal({ kind: 'release-state', component: 'hub', count: 0 }).reason,
    'invalid-count',
  );
  assert.equal(
    sanitizeSignal({ kind: 'release-state', component: 'hub', commitSha: 'not-a-sha' }).reason,
    'invalid-commit-sha',
  );
  assert.equal(
    sanitizeSignal({ kind: 'release-state', component: 'hub', runId: 'has spaces' }).reason,
    'invalid-run-id',
  );
  assert.equal(
    sanitizeSignal({ kind: 'release-state', component: 'hub', observedAt: 'not-a-date' }).reason,
    'invalid-observed-at',
  );

  // Secret-shaped extra key name is sanitized to 'unlisted'.
  const withSecretKey = sanitizeSignal({
    kind: 'release-state',
    component: 'hub',
    [FAKE_GH_TOKEN]: 'value',
  });
  assert.equal(withSecretKey.ok, true);
  assert.deepEqual(withSecretKey.droppedFields, ['unlisted']);
  assert.equal(JSON.stringify(withSecretKey).includes(FAKE_GH_TOKEN), false);

  // Throwing getter never crashes sanitizeSignal.
  const hostile = {};
  Object.defineProperty(hostile, 'kind', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.equal(sanitizeSignal(hostile).ok, false);
});

test('collectHubSignals extracts release-state, gateway-restart, and rollout-snag signals with no content leakage', () => {
  const fleetStatus = {
    generatedAt: '2026-12-09T18:00:00.000Z',
    pins: { sha: SAMPLE_SHA, chart: '0.2.0', charts: {}, packs: {}, modules: {} },
    hub: [
      {
        component: 'control-api',
        argo: {
          name: 'control-api',
          sync: 'Synced',
          health: 'Healthy',
          revision: SAMPLE_SHA,
          error: null,
        },
        probe: null,
      },
      {
        component: 'llm-proxy',
        argo: {
          name: 'llm-proxy',
          sync: 'OutOfSync',
          health: 'Degraded',
          revision: SAMPLE_SHA,
          operation: { phase: 'Failed', finishedAt: '2026-12-09T17:59:00.000Z' },
          error: `sync failed with secret ${FAKE_API_KEY} and sensitive message`,
        },
        probe: { ok: false, ready: false, live: true, at: '2026-12-09T18:00:00.000Z' },
      },
    ],
    tenants: [
      {
        slug: 'acme',
        pack: { name: 'core', version: '1.0.0', desired: '1.0.1', pin: '1.0.1', drift: true },
        chart: { version: '0.2.0', pin: '0.2.0', drift: false },
        telemetry: { reportedAt: '2026-12-09T17:58:00.000Z', health: 'ok', drift: false },
        argo: { sync: 'Synced', health: 'Healthy', error: null, applications: [] },
      },
    ],
  };

  const gatewayAlerts = [
    {
      slug: 'acme',
      event: 'gateway.restarted',
      actor: 'hub',
      subject: 'spoke-acme/gw-0/gateway',
      ts: '2026-12-09T17:55:00.000Z',
      data: {
        namespace: 'spoke-acme',
        pod: 'gw-0',
        container: 'gateway',
        restartCount: 2,
        reason: 'OOMKilled',
        exitCode: 137,
        finishedAt: '2026-12-09T17:54:30.000Z',
      },
    },
    {
      slug: 'acme',
      event: 'other.event',
      data: { namespace: 'spoke-acme' },
    },
  ];

  const rollouts = [
    {
      slug: 'acme',
      event: 'rollout.snag',
      actor: 'hub',
      subject: 'spoke-acme/gw-0/gateway',
      ts: '2026-12-09T17:56:00.000Z',
      data: {
        namespace: 'spoke-acme',
        pod: 'gw-0',
        terminatedAt: '2026-12-09T17:54:30.000Z',
        hitAt: '2026-12-09T17:55:10.000Z',
        line: `2026-12-09T17:55:10Z reply "I hit a snag" chat="private user question" key=${FAKE_API_KEY}`,
      },
    },
    {
      slug: 'hub',
      event: 'rollout.snag',
      actor: 'hub',
      subject: 'hub/hub-gw-0/gateway',
      ts: '2026-12-09T17:57:00.000Z',
      data: {
        namespace: 'hub',
        pod: 'hub-gw-0',
        terminatedAt: '2026-12-09T17:56:00.000Z',
        hitAt: '2026-12-09T17:56:20.000Z',
        line: '2026-12-09T17:56:20Z enqueue refused: GatewayDrainingError',
      },
    },
  ];

  const signals = collectHubSignals({ fleetStatus, gatewayAlerts, rollouts });
  const kinds = new Set(signals.map((s) => s.kind));
  assert.deepEqual(kinds, new Set(['release-state', 'gateway-restart', 'rollout-snag']));

  // Healthy control-api produced no signal; llm-proxy produced sync-failed + probe-unhealthy; acme produced drifted.
  const releaseSignals = signals.filter((s) => s.kind === 'release-state');
  assert.equal(
    releaseSignals.some((s) => s.component === 'control-api'),
    false,
  );
  assert.equal(
    releaseSignals.some(
      (s) =>
        s.component === 'llm-proxy' && s.status === 'sync-failed' && s.commitSha === SAMPLE_SHA,
    ),
    true,
  );
  assert.equal(
    releaseSignals.some((s) => s.component === 'llm-proxy' && s.status === 'probe-unhealthy'),
    true,
  );
  assert.equal(
    releaseSignals.some((s) => s.component === 'spoke:acme' && s.status === 'drifted'),
    true,
  );

  // Gateway restart extracted cleanly.
  const restartSignals = signals.filter((s) => s.kind === 'gateway-restart');
  assert.equal(restartSignals.length, 1);
  assert.equal(restartSignals[0].component, 'spoke-acme/gateway');
  assert.equal(restartSignals[0].status, 'OOMKilled');

  // Rollout snags classified without retaining raw log lines or secrets (N2).
  const snagSignals = signals.filter((s) => s.kind === 'rollout-snag');
  assert.equal(snagSignals.length, 2);
  assert.equal(
    snagSignals.some((s) => s.component === 'spoke-acme/gateway' && s.status === 'snag'),
    true,
  );
  assert.equal(
    snagSignals.some((s) => s.component === 'hub/gateway' && s.status === 'gateway-draining'),
    true,
  );

  const rawJson = JSON.stringify(signals);
  assert.equal(rawJson.includes(FAKE_API_KEY), false);
  assert.equal(rawJson.includes('private user question'), false);
  assert.equal(rawJson.includes('sensitive message'), false);
  for (const s of signals) {
    for (const k of Object.keys(s)) {
      assert.equal(ALLOWED_SIGNAL_FIELDS.includes(k), true);
    }
  }
});

test('collectHubSignals also handles FleetStatus.rows() tabular shape', () => {
  const rows = [
    {
      kind: 'hub',
      slug: 'hub',
      component: 'control-api',
      argo_sync: 'Synced',
      argo_health: 'Healthy',
      argo_error: null,
      probe_ok: null,
      snapshot_at: '2026-12-09T18:00:00.000Z',
    },
    {
      kind: 'hub',
      slug: 'hub',
      component: 'llm-proxy',
      argo_sync: 'OutOfSync',
      argo_health: 'Healthy',
      argo_error: null,
      probe_ok: false,
      snapshot_at: '2026-12-09T18:00:00.000Z',
    },
  ];
  const signals = collectHubSignals({ fleetStatus: rows });
  assert.equal(signals.length, 2);
  assert.equal(
    signals.some((s) => s.component === 'llm-proxy' && s.status === 'out-of-sync'),
    true,
  );
  assert.equal(
    signals.some((s) => s.component === 'llm-proxy' && s.status === 'probe-unhealthy'),
    true,
  );
});

test('SfSignalsRecorder folds 10 repeated identical signals into ONE sf.signal-accepted event with count 10', async () => {
  const audit = new FakeAudit();
  const recorder = new SfSignalsRecorder({
    softwareFactory: { enabled: true, signals: true },
    audit,
    hubSlug: 'hub',
    now: () => Date.parse('2026-12-09T19:00:00.000Z'),
  });

  const repeated = Array.from({ length: 10 }, (_, i) => ({
    kind: 'gateway-restart',
    component: 'hub/gateway',
    fingerprint: 'oom-exit-137',
    status: 'OOMKilled',
    observedAt: `2026-12-09T18:5${i}:00.000Z`,
  }));

  const out = await recorder.record(repeated);
  assert.deepEqual(out, {
    accepted: 1,
    dropped: 0,
    deduplicated: 9,
    totalCount: 10,
    skipped: false,
  });

  const acceptedEvents = audit.events.filter((e) => e.event === SIGNAL_ACCEPTED_EVENT);
  assert.equal(acceptedEvents.length, 1);
  assert.equal(acceptedEvents[0].slug, 'hub');
  assert.equal(acceptedEvents[0].data.kind, 'gateway-restart');
  assert.equal(acceptedEvents[0].data.component, 'hub/gateway');
  assert.equal(acceptedEvents[0].data.fingerprint, 'oom-exit-137');
  assert.equal(acceptedEvents[0].data.status, 'OOMKilled');
  assert.equal(acceptedEvents[0].data.count, 10);
  assert.equal(acceptedEvents[0].data.observedAt, '2026-12-09T18:59:00.000Z');
  assert.equal(
    await audit.countEvents({ event: SF_COUNTER_EVENTS.signalsAccepted, slug: 'hub' }),
    1,
  );
  assert.equal(
    await audit.countEvents({ event: SF_COUNTER_EVENTS.signalsDropped, slug: 'hub' }),
    0,
  );
});

test('SfSignalsRecorder deduplicates repeated identical observations within dedupeWindowMs and accepts after expiry', async () => {
  let clock = Date.parse('2026-12-09T19:00:00.000Z');
  const audit = new FakeAudit();
  const recorder = new SfSignalsRecorder({
    softwareFactory: { enabled: true, signals: true },
    audit,
    dedupeWindowMs: 60_000,
    now: () => clock,
  });

  const signal = {
    kind: 'release-state',
    component: 'llm-proxy',
    status: 'degraded',
  };

  const first = await recorder.record(signal);
  assert.equal(first.accepted, 1);

  clock += 30_000;
  const second = await recorder.record(signal);
  assert.equal(second.accepted, 0);
  assert.equal(second.deduplicated, 1);
  assert.equal(audit.events.filter((e) => e.event === SIGNAL_ACCEPTED_EVENT).length, 1);

  clock += 31_000;
  const third = await recorder.record(signal);
  assert.equal(third.accepted, 1);
  assert.equal(audit.events.filter((e) => e.event === SIGNAL_ACCEPTED_EVENT).length, 2);
});

test('SfSignalsRecorder drops unlisted/content-bearing fields and increments sf.signal-dropped without leaking content (N2)', async () => {
  const audit = new FakeAudit();
  const recorder = new SfSignalsRecorder({
    softwareFactory: { enabled: true, signals: true },
    audit,
  });

  const out = await recorder.record([
    {
      kind: 'rollout-snag',
      component: 'spoke-acme/gateway',
      status: 'snag',
      message: 'confidential client message',
      chatText: 'hello team secret chat',
      token: FAKE_GH_TOKEN,
    },
    {
      kind: 'gateway-restart',
      component: `Bearer ${FAKE_API_KEY}`,
      status: 'OOMKilled',
    },
  ]);

  assert.equal(out.accepted, 1);
  assert.equal(out.dropped, 2);

  const accepted = audit.events.filter((e) => e.event === SIGNAL_ACCEPTED_EVENT);
  const dropped = audit.events.filter((e) => e.event === SIGNAL_DROPPED_EVENT);
  assert.equal(accepted.length, 1);
  assert.equal(dropped.length, 2);

  // Accepted event carries ONLY allowlisted keys.
  for (const key of Object.keys(accepted[0].data)) {
    assert.equal(ALLOWED_SIGNAL_FIELDS.includes(key), true);
  }
  assert.equal(accepted[0].data.count, 1);

  // Dropped events record safe metadata only.
  assert.equal(dropped[0].data.reason, 'unlisted-fields');
  assert.deepEqual(dropped[0].data.droppedFields, ['message', 'chatText', 'token']);
  assert.equal(dropped[0].data.droppedFieldCount, 3);
  assert.equal(dropped[1].data.reason, 'invalid-component');

  // N2: zero message content, chat text, or tokens anywhere in stored audit events.
  const allSerialized = JSON.stringify(audit.events);
  assert.equal(allSerialized.includes('confidential client message'), false);
  assert.equal(allSerialized.includes('hello team secret chat'), false);
  assert.equal(allSerialized.includes(FAKE_GH_TOKEN), false);
  assert.equal(allSerialized.includes(FAKE_API_KEY), false);

  assert.equal(await audit.countEvents({ event: SF_COUNTER_EVENTS.signalsAccepted }), 1);
  assert.equal(await audit.countEvents({ event: SF_COUNTER_EVENTS.signalsDropped }), 2);
});

test('SfSignalsRecorder is completely inert when softwareFactory.enabled or softwareFactory.signals is false (N1)', async () => {
  const offConfigs = [
    undefined,
    null,
    {},
    { enabled: false, signals: false },
    { enabled: true, signals: false },
    { enabled: false, signals: true },
  ];

  const sampleSnapshot = {
    fleetStatus: {
      generatedAt: '2026-12-09T18:00:00.000Z',
      hub: [
        { component: 'llm-proxy', argo: { sync: 'OutOfSync', health: 'Degraded' }, probe: null },
      ],
      tenants: [],
    },
    gatewayAlerts: [
      {
        slug: 'hub',
        event: 'gateway.restarted',
        data: { namespace: 'hub', container: 'gateway', reason: 'OOMKilled', exitCode: 137 },
      },
    ],
    rollouts: [
      {
        slug: 'hub',
        event: 'rollout.snag',
        data: { namespace: 'hub', line: '2026-12-09T18:00:00Z GatewayDrainingError' },
      },
    ],
  };

  for (const sf of offConfigs) {
    const audit = new FakeAudit();
    const recorder = new SfSignalsRecorder({ softwareFactory: sf, audit });
    assert.equal(recorder.enabled, false);

    const recOut = await recorder.record({
      kind: 'gateway-restart',
      component: 'hub/gateway',
      status: 'OOMKilled',
      message: 'should not even write dropped event when flag off',
    });
    assert.deepEqual(recOut, {
      accepted: 0,
      dropped: 0,
      deduplicated: 0,
      totalCount: 0,
      skipped: true,
    });

    const ingOut = await recorder.ingest(sampleSnapshot);
    assert.deepEqual(ingOut, {
      accepted: 0,
      dropped: 0,
      deduplicated: 0,
      totalCount: 0,
      skipped: true,
    });

    assert.equal(audit.events.length, 0);
    assert.equal(recorder.recent.size, 0);
  }
});

test('SfSignalsRecorder.ingest collects and folds hub snapshot signals end-to-end', async () => {
  const audit = new FakeAudit();
  const recorder = new SfSignalsRecorder({
    softwareFactory: { enabled: true, signals: true },
    audit,
    hubSlug: 'hub',
  });

  const repeatedRestarts = Array.from({ length: 10 }, (_, i) => ({
    slug: 'hub',
    event: 'gateway.restarted',
    ts: `2026-12-09T18:0${i}:00.000Z`,
    data: {
      namespace: 'hub',
      pod: `hub-gw-${i}`,
      container: 'gateway',
      restartCount: i + 1,
      reason: 'OOMKilled',
      exitCode: 137,
      finishedAt: `2026-12-09T18:0${i}:00.000Z`,
    },
  }));

  const out = await recorder.ingest({
    fleetStatus: {
      generatedAt: '2026-12-09T18:10:00.000Z',
      hub: [
        { component: 'llm-proxy', argo: { sync: 'OutOfSync', health: 'Degraded' }, probe: null },
      ],
      tenants: [],
    },
    gatewayAlerts: repeatedRestarts,
    rollouts: [
      {
        slug: 'hub',
        event: 'rollout.snag',
        data: {
          namespace: 'hub',
          hitAt: '2026-12-09T18:05:00.000Z',
          line: '2026-12-09T18:05:00Z GatewayDrainingError',
        },
      },
    ],
  });

  assert.equal(out.skipped, false);
  assert.equal(out.accepted, 3);
  assert.equal(out.deduplicated, 9);
  assert.equal(out.totalCount, 12);
  assert.equal(out.dropped, 0);

  const byKind = new Map(
    audit.events.filter((e) => e.event === SIGNAL_ACCEPTED_EVENT).map((e) => [e.data.kind, e.data]),
  );
  assert.equal(byKind.get('gateway-restart')?.count, 10);
  assert.equal(byKind.get('release-state')?.count, 1);
  assert.equal(byKind.get('rollout-snag')?.count, 1);
});

test('SfSignalsRecorder handles audit.append failure gracefully without throwing or poisoning dedupe cache', async () => {
  const failingAudit = {
    async append() {
      throw new Error('db unavailable');
    },
  };
  const recorder = new SfSignalsRecorder({
    softwareFactory: { enabled: true, signals: true },
    audit: failingAudit,
  });

  const out = await recorder.record({
    kind: 'release-state',
    component: 'llm-proxy',
    status: 'degraded',
  });
  assert.equal(out.accepted, 0);
  assert.equal(recorder.recent.size, 0);
});
