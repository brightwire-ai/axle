// Repro & contract tests for brightwire-ai/axle#2583:
// Separate observed gateway OpenClaw runtime version from chart declaration; never silently fall
// back to the chart version when observed is unknown; prevent stale reports across startup/restart
// and rollbacks; reject unsupported observed runtimes during acceptance even when chart looks valid.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Gateway, GatewayRpc } from '../src/gateway.js';
import { createHandlers } from '../src/handlers.js';
import {
  DEFAULT_SUPPORTED_OPENCLAW_RANGE,
  evaluateOpenclawRuntimeSupport,
  normalizeOpenclawVersion,
  observeOpenclawVersion,
  satisfiesOpenclawRange,
  UNKNOWN_OPENCLAW_VERSION,
} from '../src/openclaw-version.js';
import { buildTelemetryBody, TelemetryLoop } from '../src/telemetry-loop.js';
import { createVerifyTurn } from '../src/verifyturn.js';
import { FakeGateway } from './fake_gateway.js';

const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
const downFetch = async () => {
  const err = new Error('connect ECONNREFUSED');
  err.code = 'ECONNREFUSED';
  throw err;
};

async function makeLayersDir() {
  const dir = await fs.mkdtemp(join(tmpdir(), 'axle-oc-ver-'));
  await fs.writeFile(join(dir, 'pack.yaml'), 'name: test\nversion: 0.1.0\n');
  return dir;
}

test('image-only pin change: diagnostic and telemetry report observed gateway 2026.10.35 separately from chart 2026.9.5', async () => {
  const dir = await makeLayersDir();
  try {
    const gwDouble = new FakeGateway({ serverVersion: '2026.10.35' });
    const rpc = new GatewayRpc({
      url: 'http://127.0.0.1:3737',
      token: 'gw-token',
      WebSocketImpl: gwDouble.socketClass(),
      timeoutMs: 2000,
    });
    const gateway = new Gateway({
      url: 'http://127.0.0.1:3737',
      fetchImpl: okFetch,
      rpc,
    });
    const cfg = loadConfig({
      AXLE_TENANT_SLUG: 'acme',
      AXLE_CONTROL_API_URL: 'http://control-api.platform.svc:8080',
      AXLE_OPENCLAW_VERSION: '2026.9.5',
      AXLE_BOOT_SYNC_DIR: dir,
    });
    assert.equal(cfg.chartOpenclawVersion, '2026.9.5');

    const handlers = createHandlers({
      config: {
        ...cfg,
        stateDir: dir,
        layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
        pod: { name: 'gateway-0' },
        packVersion: '0.4.25',
      },
      gateway,
      kube: {},
      state: { paused: false },
      backup: null,
    });
    const diag = await handlers['run-diagnostic']({ params: {} });
    assert.equal(diag.openclawVersion, '2026.10.35');
    assert.equal(diag.observedOpenclawVersion, '2026.10.35');
    assert.equal(diag.chartOpenclawVersion, '2026.9.5');
    assert.equal(diag.openclawVersionSource, 'gateway-rpc');
    assert.equal(diag.openclawRuntime.supported, true);

    const runtime = await observeOpenclawVersion({
      gateway,
      versionFile: cfg.gatewayVersionFile,
      chartVersion: cfg.chartOpenclawVersion,
    });
    const tel = buildTelemetryBody({
      cfg: { ...cfg, pod: { name: 'gateway-0' }, packVersion: '0.4.25' },
      health: { health: 'ok' },
      runtime,
      drift: false,
      hashes: {},
      files: {},
      baselineMismatch: [],
      expectedMismatch: [],
      state: { paused: false, lastRestart: null },
      backup: null,
      mcpJwt: null,
      directives: { current: null, lastPollOk: true, lastPollError: null },
      modelAuthLane: null,
      modelAuthReporter: null,
    });
    assert.equal(tel.openclawVersion, '2026.10.35');
    assert.equal(tel.observedOpenclawVersion, '2026.10.35');
    assert.equal(tel.chartOpenclawVersion, '2026.9.5');
    assert.equal(tel.openclawVersionSource, 'gateway-rpc');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('image-only pin change via gateway package metadata file when RPC omits server version', async () => {
  const dir = await makeLayersDir();
  const proc = await fs.mkdtemp(join(tmpdir(), 'axle-proc-'));
  try {
    // Live gateway wrapper PID 420 and OpenClaw child PID 421.
    await fs.mkdir(join(proc, '420'));
    await fs.writeFile(
      join(proc, '420', 'cmdline'),
      ['/usr/bin/tini', '-s', '--', 'openclaw', 'gateway'].join('\0'),
    );
    await fs.mkdir(join(proc, '421'));
    await fs.writeFile(
      join(proc, '421', 'cmdline'),
      ['/opt/openclaw/bin/openclaw', 'gateway'].join('\0'),
    );
    const verFile = join(dir, 'gateway-version.json');
    await fs.writeFile(
      verFile,
      JSON.stringify({
        version: '2026.10.35',
        source: 'package.json',
        packagePath: '/opt/openclaw/lib/node_modules/openclaw/package.json',
        pid: 420,
        recordedAt: new Date().toISOString(),
      }),
    );

    const gwDouble = new FakeGateway({ serverVersion: null });
    const rpc = new GatewayRpc({
      url: 'http://127.0.0.1:3737',
      token: 'gw-token',
      WebSocketImpl: gwDouble.socketClass(),
      timeoutMs: 2000,
    });
    const gateway = new Gateway({
      url: 'http://127.0.0.1:3737',
      fetchImpl: okFetch,
      procRoot: proc,
      rpc,
    });
    const obs = await observeOpenclawVersion({
      gateway,
      versionFile: verFile,
      chartVersion: '2026.9.5',
    });
    assert.equal(obs.observedVersion, '2026.10.35');
    assert.equal(obs.chartVersion, '2026.9.5');
    assert.equal(obs.source, 'gateway-package');
    assert.equal(obs.supported, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(proc, { recursive: true, force: true });
  }
});

test('missing version source explicitly reports unknown and never substitutes chart AppVersion', async () => {
  const dir = await makeLayersDir();
  try {
    const gwDouble = new FakeGateway({ serverVersion: null });
    const rpc = new GatewayRpc({
      url: 'http://127.0.0.1:3737',
      token: 'gw-token',
      WebSocketImpl: gwDouble.socketClass(),
      timeoutMs: 2000,
    });
    const gateway = new Gateway({
      url: 'http://127.0.0.1:3737',
      fetchImpl: okFetch,
      rpc,
    });
    const handlers = createHandlers({
      config: {
        slug: 'acme',
        stateDir: dir,
        layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
        pod: { name: 'gateway-0' },
        packVersion: '0.4.25',
        openclawVersion: '2026.9.5',
        chartOpenclawVersion: '2026.9.5',
        gatewayVersionFile: join(dir, 'missing-gateway-version.json'),
        restart: { mode: 'signal' },
      },
      gateway,
      kube: {},
      state: { paused: false },
      backup: null,
    });
    const diag = await handlers['run-diagnostic']({ params: {} });
    assert.equal(diag.openclawVersion, UNKNOWN_OPENCLAW_VERSION);
    assert.equal(diag.observedOpenclawVersion, UNKNOWN_OPENCLAW_VERSION);
    assert.equal(diag.chartOpenclawVersion, '2026.9.5');
    assert.equal(diag.openclawVersionSource, 'unknown');
    assert.equal(diag.openclawRuntime.supported, false);
    assert.match(diag.openclawRuntime.reason, /unknown/i);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('stale reports during startup and dead-PID container restart stamps are rejected', async () => {
  const dir = await makeLayersDir();
  const proc = await fs.mkdtemp(join(tmpdir(), 'axle-proc-stale-'));
  try {
    // 1. Stale version stamp on disk while gateway is still down during startup -> must report unknown.
    const verFile = join(dir, 'gateway-version.json');
    await fs.writeFile(
      verFile,
      JSON.stringify({
        version: '2026.9.5',
        source: 'package.json',
        pid: 111,
        recordedAt: '2026-12-20T00:00:00.000Z',
      }),
    );
    const downGateway = new Gateway({
      url: 'http://127.0.0.1:3737',
      fetchImpl: downFetch,
      procRoot: proc,
      rpc: null,
    });
    const duringBoot = await observeOpenclawVersion({
      gateway: downGateway,
      versionFile: verFile,
      chartVersion: '2026.9.5',
    });
    assert.equal(duringBoot.observedVersion, 'unknown');
    assert.equal(duringBoot.chartVersion, '2026.9.5');
    assert.equal(duringBoot.source, 'unknown');
    assert.equal(duringBoot.supported, false);

    // 2. Gateway came up with new PID 555, but versionFile still has dead PID 111 from prior container start -> rejected as stale.
    await fs.mkdir(join(proc, '555'));
    await fs.writeFile(
      join(proc, '555', 'cmdline'),
      ['/opt/openclaw/bin/openclaw', 'gateway'].join('\0'),
    );
    const upGateway = new Gateway({
      url: 'http://127.0.0.1:3737',
      fetchImpl: okFetch,
      procRoot: proc,
      rpc: null,
    });
    const stalePid = await observeOpenclawVersion({
      gateway: upGateway,
      versionFile: verFile,
      chartVersion: '2026.9.5',
    });
    assert.equal(stalePid.observedVersion, 'unknown');
    assert.equal(stalePid.source, 'unknown');

    // 3. Symlink at gateway-version.json is refused (O_NOFOLLOW).
    const target = join(dir, 'real.json');
    await fs.writeFile(target, JSON.stringify({ version: '2026.10.35', pid: 555 }));
    const link = join(dir, 'link-version.json');
    await fs.symlink(target, link);
    const sym = await observeOpenclawVersion({
      gateway: upGateway,
      versionFile: link,
      chartVersion: '2026.9.5',
    });
    assert.equal(sym.observedVersion, 'unknown');

    // 3b. Hardened PID validation: PID 1 (/pause), process.pid, missing pid, and reused PID with
    // unrelated or zombie cmdline are all rejected when shared /proc is visible.
    await fs.mkdir(join(proc, '1'));
    await fs.writeFile(join(proc, '1', 'cmdline'), ['/pause'].join('\0'));
    await fs.mkdir(join(proc, String(process.pid)), { recursive: true });
    await fs.writeFile(
      join(proc, String(process.pid), 'cmdline'),
      ['/usr/bin/tini', '-s', '--', 'openclaw', 'gateway'].join('\0'),
    );
    await fs.mkdir(join(proc, '777'));
    await fs.writeFile(join(proc, '777', 'cmdline'), ['/bin/sleep', '60'].join('\0'));
    await fs.mkdir(join(proc, '888'));
    await fs.writeFile(join(proc, '888', 'cmdline'), '');

    for (const badDoc of [
      { version: '2026.10.35', pid: 1 },
      { version: '2026.10.35', pid: process.pid },
      { version: '2026.10.35' },
      { version: '2026.10.35', pid: 777 },
      { version: '2026.10.35', pid: 888 },
    ]) {
      await fs.writeFile(verFile, JSON.stringify(badDoc));
      const res = await observeOpenclawVersion({
        gateway: upGateway,
        versionFile: verFile,
        chartVersion: '2026.9.5',
      });
      assert.equal(
        res.observedVersion,
        'unknown',
        `expected unknown for bad stamp ${JSON.stringify(badDoc)}`,
      );
    }

    // 4. Startup telemetry settle loop immediately refreshes when gateway boots from down/unknown -> ok/2026.10.35.
    const states = [
      {
        health: 'down',
        observedOpenclawVersion: 'unknown',
        chartOpenclawVersion: '2026.9.5',
        openclawVersionSource: 'unknown',
      },
      {
        health: 'down',
        observedOpenclawVersion: 'unknown',
        chartOpenclawVersion: '2026.9.5',
        openclawVersionSource: 'unknown',
      },
      {
        health: 'ok',
        observedOpenclawVersion: '2026.10.35',
        chartOpenclawVersion: '2026.9.5',
        openclawVersionSource: 'gateway-rpc',
      },
    ];
    let probeIdx = 0;
    const posted = [];
    const loop = new TelemetryLoop({
      collect: async () => states[Math.min(probeIdx++, states.length - 1)],
      post: async (body) => {
        posted.push(body);
        return true;
      },
      intervalMs: 300_000,
      startupPollMs: 10,
      startupWindowMs: 5000,
    });
    await loop.start();
    // Wait briefly for startup settle retries (10ms each) rather than 300s steady-state interval.
    await new Promise((r) => setTimeout(r, 80));
    loop.stop();
    assert.equal(
      posted.length,
      2,
      'posts initial down/unknown, skips unchanged duplicate, then posts settled ok/2026.10.35',
    );
    assert.equal(posted[0].health, 'down');
    assert.equal(posted[0].observedOpenclawVersion, 'unknown');
    assert.equal(posted[1].health, 'ok');
    assert.equal(posted[1].observedOpenclawVersion, '2026.10.35');

    // 5. Transient POST failure (returning false or throwing) on the first settled report must NOT
    // freeze lastPostedSig or stop startup retries before a settled report succeeds.
    for (const failMode of ['return-false', 'throw']) {
      let attempts = 0;
      const delivered = [];
      const errors = [];
      const retryLoop = new TelemetryLoop({
        collect: async () => ({
          health: 'ok',
          observedOpenclawVersion: '2026.10.35',
          chartOpenclawVersion: '2026.9.5',
          openclawVersionSource: 'gateway-rpc',
        }),
        post: async (body) => {
          attempts += 1;
          if (attempts === 1) {
            if (failMode === 'throw') throw new Error('transient 503');
            return false;
          }
          delivered.push(body);
          return true;
        },
        onError: (err) => errors.push(err),
        intervalMs: 300_000,
        startupPollMs: 10,
        startupWindowMs: 5000,
      });
      await retryLoop.start();
      await new Promise((r) => setTimeout(r, 80));
      retryLoop.stop();
      assert.equal(
        delivered.length,
        1,
        `expected startup retry to deliver settled payload after ${failMode}`,
      );
      assert.equal(
        attempts,
        2,
        `expected startup polling to stop after settled payload succeeded (${failMode})`,
      );
      if (failMode === 'throw') assert.equal(errors.length, 1);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(proc, { recursive: true, force: true });
  }
});

test('rollback: gateway package older than chart AppVersion reports the rolled-back observed version', async () => {
  const gwDouble = new FakeGateway({ serverVersion: '2026.9.5' });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gwDouble.socketClass(),
    timeoutMs: 2000,
  });
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    fetchImpl: okFetch,
    rpc,
  });
  const rolled = await observeOpenclawVersion({
    gateway,
    chartVersion: '2026.10.35',
  });
  assert.equal(rolled.observedVersion, '2026.9.5');
  assert.equal(rolled.chartVersion, '2026.10.35');
  assert.equal(rolled.source, 'gateway-rpc');
  assert.equal(rolled.supported, true);

  // Rollback to an unsupported older version while chart declares 2026.10.35.
  const gwOld = new FakeGateway({ serverVersion: '2026.8.0' });
  const rpcOld = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gwOld.socketClass(),
    timeoutMs: 2000,
  });
  const gatewayOld = new Gateway({
    url: 'http://127.0.0.1:3737',
    fetchImpl: okFetch,
    rpc: rpcOld,
  });
  const unsupportedRollback = await observeOpenclawVersion({
    gateway: gatewayOld,
    chartVersion: '2026.10.35',
  });
  assert.equal(unsupportedRollback.observedVersion, '2026.8.0');
  assert.equal(unsupportedRollback.chartVersion, '2026.10.35');
  assert.equal(unsupportedRollback.supported, false);
  assert.match(unsupportedRollback.reason, /2026\.8\.0/);
  assert.match(unsupportedRollback.reason, /2026\.10\.35/);
});

test('acceptance (verify-turn) rejects an unsupported observed runtime even when chart default looks supported', async () => {
  const dir = await makeLayersDir();
  try {
    const makeVerify = (serverVersion, chartVersion = '2026.9.5') => {
      const gwDouble = new FakeGateway({
        serverVersion,
        agents: ['main'],
        toolsEffective: { groups: [{ tools: [{ name: 'planka_get_card' }, { name: 'message' }] }] },
        toolEvents: [
          { name: 'planka_get_card', phase: 'start' },
          { name: 'planka_get_card', phase: 'result', result: 'OK' },
        ],
      });
      const rpc = new GatewayRpc({
        url: 'http://127.0.0.1:3737',
        token: 'gw-token',
        WebSocketImpl: gwDouble.socketClass(),
        timeoutMs: 2000,
      });
      const gateway = new Gateway({
        url: 'http://127.0.0.1:3737',
        fetchImpl: okFetch,
        rpc,
      });
      const verify = createVerifyTurn({
        gateway,
        state: { paused: false },
        runTurnCfg: { maxTimeoutSeconds: 600, graceSeconds: 0, maxReplyChars: 500 },
        stampDir: dir,
        observeOpenclawVersion: () =>
          observeOpenclawVersion({
            gateway,
            chartVersion,
            supportedRange: DEFAULT_SUPPORTED_OPENCLAW_RANGE,
          }),
      });
      return { gwDouble, verify };
    };

    const req = {
      id: 'd-ver-accept-1',
      type: 'verify-turn',
      params: {
        agent: 'main',
        surface: 'hub',
        message: 'Check planka_get_card',
        timeoutSeconds: 60,
        expectTool: 'planka_get_card',
      },
    };

    // 1. Observed runtime 2026.8.0 (unsupported) with chart 2026.9.5 (looks supported) -> MUST REJECT!
    const badOld = makeVerify('2026.8.0', '2026.9.5');
    const rOld = await badOld.verify(req);
    assert.equal(rOld.__status, 'failed');
    assert.equal(rOld.passed, false);
    assert.equal(rOld.turnRan, false);
    assert.equal(rOld.observedOpenclawVersion, '2026.8.0');
    assert.equal(rOld.chartOpenclawVersion, '2026.9.5');
    assert.match(rOld.error, /2026\.8\.0/);
    assert.equal(
      badOld.gwDouble.requests.filter((f) => f.method === 'agent').length,
      0,
      'unsupported runtime must fail before running an agent turn',
    );

    // 2. Observed runtime unknown (missing version source) with chart 2026.9.5 -> MUST REJECT!
    const badMissing = makeVerify(null, '2026.9.5');
    const rMissing = await badMissing.verify(req);
    assert.equal(rMissing.__status, 'failed');
    assert.equal(rMissing.passed, false);
    assert.equal(rMissing.turnRan, false);
    assert.equal(rMissing.observedOpenclawVersion, 'unknown');
    assert.equal(rMissing.chartOpenclawVersion, '2026.9.5');
    assert.equal(badMissing.gwDouble.requests.filter((f) => f.method === 'agent').length, 0);

    // 3. Observed runtime 2026.10.35 (supported image-only pin) with chart 2026.9.5 -> PASSES!
    const goodNew = makeVerify('2026.10.35', '2026.9.5');
    const rGood = await goodNew.verify(req);
    assert.equal(rGood.__status, undefined, JSON.stringify(rGood));
    assert.equal(rGood.passed, true);
    assert.equal(rGood.openclawVersion, '2026.10.35');
    assert.equal(rGood.observedOpenclawVersion, '2026.10.35');
    assert.equal(rGood.chartOpenclawVersion, '2026.9.5');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('version normalization and range evaluation fail closed on unknown and out-of-range runtimes', () => {
  assert.equal(normalizeOpenclawVersion('OpenClaw 2026.10.35 (eff307f)'), '2026.10.35');
  assert.equal(normalizeOpenclawVersion('v2026.9.5'), '2026.9.5');
  assert.equal(normalizeOpenclawVersion('unknown'), null);
  assert.equal(normalizeOpenclawVersion('dev'), null);
  assert.equal(normalizeOpenclawVersion(''), null);

  assert.equal(satisfiesOpenclawRange('2026.9.5', '>=2026.9.5 <2027.0.0'), true);
  assert.equal(satisfiesOpenclawRange('2026.10.35', '>=2026.9.5 <2027.0.0'), true);
  assert.equal(satisfiesOpenclawRange('2026.9.4', '>=2026.9.5 <2027.0.0'), false);
  assert.equal(satisfiesOpenclawRange('2027.0.0', '>=2026.9.5 <2027.0.0'), false);
  assert.equal(satisfiesOpenclawRange('unknown', '>=2026.9.5 <2027.0.0'), false);

  // Prereleases must not satisfy ranges unless a comparator specifies a prerelease on the same tuple.
  assert.equal(satisfiesOpenclawRange('2027.0.0-rc.1', '>=2026.9.5 <2027.0.0'), false);
  assert.equal(satisfiesOpenclawRange('2026.10.35-rc.1', '>=2026.9.5 <2027.0.0'), false);
  assert.equal(satisfiesOpenclawRange('2026.10.35-rc.2', '>=2026.10.35-rc.1 <2027.0.0'), true);
  assert.equal(satisfiesOpenclawRange('2027.0.0-rc.1', '>=2026.10.35-rc.1 <2027.0.0'), false);
  assert.equal(satisfiesOpenclawRange('2027.0.0-rc.1', '^2026.9.5-rc.1'), false);

  // Any malformed OR clause must fail closed rather than allowing other clauses to match.
  assert.equal(satisfiesOpenclawRange('2026.10.35', 'bad || >=2026.9.5'), false);
  assert.equal(satisfiesOpenclawRange('2026.10.35', '>=2026.9.5 || bad'), false);
  assert.equal(satisfiesOpenclawRange('2026.10.35', '>=2026.9.5 || '), false);
  assert.equal(satisfiesOpenclawRange('2026.10.35', ' || >=2026.9.5'), false);

  const unsupported = evaluateOpenclawRuntimeSupport({
    observedVersion: '2027.1.0',
    chartVersion: '2026.9.5',
  });
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.observedVersion, '2027.1.0');
  assert.equal(unsupported.chartVersion, '2026.9.5');
});
