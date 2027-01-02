import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHandlers } from '../src/handlers.js';
import * as sidecarQueue from '../src/session-admission-queue.js';

const here = resolve(fileURLToPath(import.meta.url), '..');
const gatewayPatchDir = resolve(here, '../../gateway-image/patches/agent-session-concurrency');
const gatewayControllerPath = join(gatewayPatchDir, 'axle-agent-session-concurrency.mjs');
const gatewayQueuePath = join(gatewayPatchDir, 'axle-session-admission-queue.mjs');
const resolveVectorsPath = join(gatewayPatchDir, 'session-concurrency-resolve-vectors.json');

async function makeDiagnosticHandlers(baseConfig) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'diag-sc-'));
  if (baseConfig !== undefined) {
    await fs.writeFile(join(dir, 'openclaw.json'), JSON.stringify(baseConfig), 'utf8');
  }
  const config = {
    slug: 'example',
    packVersion: '0.0.0',
    chartOpenclawVersion: '2026.10.35',
    supportedOpenclawRange: '>=2026.10.35',
    stateDir: dir,
    overlayDir: join(dir, 'overlay'),
    tenantMetaPath: join(dir, 'none.json'),
    layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
    pod: { name: 'gw-test' },
    restart: { mode: 'signal', idleWaitSeconds: 1, gracePeriodSeconds: 1 },
  };
  const gateway = {
    health: async () => ({ health: 'ok', live: { status: 200 }, ready: { status: 200 } }),
    findPid: async () => 123,
    surface: async () => ({ agents: [], plugins: [], channels: [], cron: [] }),
  };
  const handlers = createHandlers({
    config,
    gateway,
    kube: {},
    state: { paused: false, baselineHashes: {}, expectedHashes: {} },
    backup: null,
    controlApi: null,
  });
  return { dir, handlers };
}

test('run-diagnostic reports unlimited sessionConcurrency when unconfigured', async () => {
  const { dir, handlers } = await makeDiagnosticHandlers({ agents: { defaults: {} } });
  try {
    const out = await handlers['run-diagnostic']({ id: 'd1', type: 'run-diagnostic', params: {} });
    assert.deepEqual(out.sessionConcurrency, {
      default: 0,
      overrides: {},
      maxWaitMs: sidecarQueue.DEFAULT_MAX_WAIT_MS,
      maxQueuePerAgent: sidecarQueue.DEFAULT_MAX_QUEUE_PER_AGENT,
      invalid: [],
      active: false,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('run-diagnostic normalizes configured sessionConcurrency and flags invalid values', async () => {
  const { dir, handlers } = await makeDiagnosticHandlers({
    agents: {
      defaults: {
        sessionConcurrency: {
          default: 1,
          overrides: { main: 2, reviewer: 0, 'Bad Key': 3 },
          maxWaitMs: 30_000,
          maxQueuePerAgent: 25,
        },
      },
    },
  });
  try {
    const out = await handlers['run-diagnostic']({ id: 'd2', type: 'run-diagnostic', params: {} });
    assert.deepEqual(out.sessionConcurrency, {
      default: 1,
      overrides: { main: 2, reviewer: 0 },
      maxWaitMs: 30_000,
      maxQueuePerAgent: 25,
      invalid: ['overrides.Bad Key'],
      active: true,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('run-diagnostic handles integer shorthand sessionConcurrency', async () => {
  const { dir, handlers } = await makeDiagnosticHandlers({
    agents: { defaults: { sessionConcurrency: 2 } },
  });
  try {
    const out = await handlers['run-diagnostic']({ id: 'd3', type: 'run-diagnostic', params: {} });
    assert.deepEqual(out.sessionConcurrency, {
      default: 2,
      overrides: {},
      maxWaitMs: sidecarQueue.DEFAULT_MAX_WAIT_MS,
      maxQueuePerAgent: sidecarQueue.DEFAULT_MAX_QUEUE_PER_AGENT,
      invalid: [],
      active: true,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('run-diagnostic flags invalid per-entry sessionConcurrency without clamping to unlimited', async () => {
  const { dir, handlers } = await makeDiagnosticHandlers({
    agents: {
      defaults: { sessionConcurrency: { default: 2 } },
      entries: {
        coder: { sessionConcurrency: -1 },
        reviewer: { sessionConcurrency: 3 },
      },
    },
  });
  try {
    const out = await handlers['run-diagnostic']({ id: 'd4', type: 'run-diagnostic', params: {} });
    assert.deepEqual(out.sessionConcurrency, {
      default: 2,
      overrides: { reviewer: 3 },
      maxWaitMs: sidecarQueue.DEFAULT_MAX_WAIT_MS,
      maxQueuePerAgent: sidecarQueue.DEFAULT_MAX_QUEUE_PER_AGENT,
      invalid: ['entries.coder.sessionConcurrency'],
      active: true,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('shared resolve vectors match the gateway queue module', {
  skip: !existsSync(gatewayQueuePath),
}, async () => {
  const gwQueue = await import(pathToFileURL(gatewayQueuePath).href);
  const vectors = JSON.parse(await readFile(resolveVectorsPath, 'utf8'));
  assert.ok(vectors.length > 0);
  for (const vector of vectors) {
    assert.deepEqual(
      sidecarQueue.resolveSessionConcurrencyFromConfig(vector.config, vector.env),
      vector.expect,
      vector.name,
    );
    assert.deepEqual(
      gwQueue.resolveSessionConcurrencyFromConfig(vector.config, vector.env),
      vector.expect,
      vector.name,
    );
  }
});

test('gateway runtime admission controller matches sidecar pure queue contract', {
  skip: !existsSync(gatewayControllerPath) || !existsSync(gatewayQueuePath),
}, async () => {
  const gwQueue = await import(pathToFileURL(gatewayQueuePath).href);
  const { AgentSessionAdmissionController } = await import(
    pathToFileURL(gatewayControllerPath).href
  );

  assert.deepEqual(Object.keys(gwQueue).sort(), Object.keys(sidecarQueue).sort());

  const ctrl = new AgentSessionAdmissionController();
  const cfg = {
    agents: {
      defaults: {
        sessionConcurrency: {
          default: 1,
          overrides: { main: 2 },
          maxWaitMs: 5_000,
          maxQueuePerAgent: 10,
        },
      },
    },
  };

  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      ctrl.run({ config: cfg, agentId: 'main', runId: `m-${i}` }, async () => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
      }),
    ),
  );
  assert.equal(peak, 2);
  assert.equal(ctrl.snapshot().activeTotal, 0);
  assert.equal(ctrl.snapshot().queuedTotal, 0);
});
