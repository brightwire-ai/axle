// The gateway config-guard reads included overlay files twice: once before
// database-readiness and again after it. A sidecar rewrite between those reads
// exits 1. On migrated agent-DB state that second read is slow, so a write
// started as the gateway process comes up lands in the window. The JWT file is
// not an included input and is not what the guard compares.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Gateway, isOpenClawGatewayArgv, matchesGatewayArgv } from '../src/gateway.js';
import { applyOverlayPatch, OverlayPolicyError, rollbackOverlay } from '../src/overlay.js';
import {
  gatewayAdmissionProbe,
  holdOverlayWritesWhileGatewayAdmits,
  OVERLAY_ADMISSION_TIMEOUT_MS,
  OverlayAdmissionTimeoutError,
  setOverlayAdmissionGate,
} from '../src/overlay-admission.js';
import { applySpecialistRegistry } from '../src/specialists.js';

const SEED = '{ entries: { main: { name: "Main" } } }\n';

const BASE_ENV = {
  AXLE_TENANT_SLUG: 'example',
  AXLE_CONTROL_API_URL: 'http://control-api.platform.svc:8080',
};

const downFetch = async () => ({ ok: false, status: 503, json: async () => ({ ok: false }) });
const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

test('the wait shell and tini are not matched as the OpenClaw gateway process', () => {
  assert.equal(
    isOpenClawGatewayArgv([
      '/bin/sh',
      '-ec',
      'stamp=/axle/boot-sync/sidecar\nwhile [ "$(cat "$stamp")" != ready ]; do sleep 1; done\nexec /usr/bin/tini -s -- openclaw gateway\n',
    ]),
    false,
  );
  assert.equal(isOpenClawGatewayArgv(['/usr/bin/tini', '-s', '--', 'openclaw', 'gateway']), false);
  assert.equal(isOpenClawGatewayArgv(['node', '-e', 'console.log("openclaw gateway")']), false);
  assert.equal(isOpenClawGatewayArgv(['/opt/openclaw/bin/openclaw', 'memory', 'status']), false);
  assert.equal(isOpenClawGatewayArgv(['/opt/openclaw/bin/openclaw', 'gateway']), true);
  assert.equal(isOpenClawGatewayArgv(['node', '/opt/openclaw/openclaw.mjs', 'gateway']), true);
  assert.equal(isOpenClawGatewayArgv(['openclaw-gateway']), true);
  assert.equal(matchesGatewayArgv(['openclaw-gateway'], 'openclaw gateway'), true);
  assert.equal(matchesGatewayArgv(['/opt/openclaw/bin/openclaw', 'gateway'], ''), false);
});

test('Gateway.findPid skips boot-stamp wait shell and honors default openclaw gateway match', async () => {
  const proc = await mkdtemp(join(tmpdir(), 'axle-proc-'));
  try {
    await mkdir(join(proc, '10'));
    await writeFile(
      join(proc, '10', 'cmdline'),
      ['/bin/sh', '-ec', 'exec /usr/bin/tini -s -- openclaw gateway'].join('\0'),
    );
    await mkdir(join(proc, '11'));
    await writeFile(
      join(proc, '11', 'cmdline'),
      ['/usr/bin/tini', '-s', '--', 'openclaw', 'gateway'].join('\0'),
    );
    await mkdir(join(proc, '12'));
    await writeFile(
      join(proc, '12', 'cmdline'),
      ['/opt/openclaw/bin/openclaw', 'gateway'].join('\0'),
    );
    const gw = new Gateway({
      url: 'http://127.0.0.1:3737',
      processMatch: 'openclaw gateway',
      fetchImpl: downFetch,
      procRoot: proc,
    });
    assert.equal(await gw.findPid(), 12);
    assert.equal(await gatewayAdmissionProbe(gw)(), true);
  } finally {
    await rm(proc, { recursive: true, force: true });
  }
});

test('AXLE_GATEWAY_PROCESS_MATCH is honored by Gateway.findPid and gatewayAdmissionProbe while skipping shells', async () => {
  const proc = await mkdtemp(join(tmpdir(), 'axle-proc-match-'));
  try {
    await mkdir(join(proc, '20'));
    await writeFile(
      join(proc, '20', 'cmdline'),
      ['/bin/sh', '-ec', 'exec /usr/bin/tini -s -- custom-gateway'].join('\0'),
    );
    await mkdir(join(proc, '21'));
    await writeFile(join(proc, '21', 'cmdline'), ['/opt/bin/custom-gateway', '--serve'].join('\0'));

    const customCfg = loadConfig({ ...BASE_ENV, AXLE_GATEWAY_PROCESS_MATCH: 'custom-gateway' });
    let healthy = false;
    const customGw = new Gateway({
      url: 'http://127.0.0.1:3737',
      processMatch: customCfg.restart.processMatch,
      fetchImpl: async () => (healthy ? okFetch() : downFetch()),
      procRoot: proc,
    });
    assert.equal(await customGw.findPid(), 21);
    const probe = gatewayAdmissionProbe(customGw);
    assert.equal(
      await probe(),
      true,
      'admitting while custom gateway PID is alive and /healthz down',
    );
    healthy = true;
    assert.equal(await probe(), false, 'released once /healthz responds ok');

    const defaultCfg = loadConfig(BASE_ENV);
    const defaultGw = new Gateway({
      url: 'http://127.0.0.1:3737',
      processMatch: defaultCfg.restart.processMatch,
      fetchImpl: downFetch,
      procRoot: proc,
    });
    assert.equal(await defaultGw.findPid(), null);
    assert.equal(await gatewayAdmissionProbe(defaultGw)(), false);
  } finally {
    await rm(proc, { recursive: true, force: true });
  }
});

test('AXLE_OVERLAY_ADMISSION_TIMEOUT_SECONDS configures bounded admission timeout in loadConfig', () => {
  assert.equal(loadConfig(BASE_ENV).overlayAdmissionTimeoutSeconds, 300);
  assert.equal(
    loadConfig({ ...BASE_ENV, AXLE_OVERLAY_ADMISSION_TIMEOUT_SECONDS: '60' })
      .overlayAdmissionTimeoutSeconds,
    60,
  );
  assert.equal(
    loadConfig({ ...BASE_ENV, AXLE_OVERLAY_ADMISSION_TIMEOUT_SECONDS: '0' })
      .overlayAdmissionTimeoutSeconds,
    1,
  );
  assert.equal(
    loadConfig({ ...BASE_ENV, AXLE_OVERLAY_ADMISSION_TIMEOUT_SECONDS: '9999' })
      .overlayAdmissionTimeoutSeconds,
    900,
  );
  assert.throws(
    () => loadConfig({ ...BASE_ENV, AXLE_OVERLAY_ADMISSION_TIMEOUT_SECONDS: 'bogus' }),
    /must be an integer/,
  );
});

test('wedged gateway admission triggers bounded deadline cleanly, logs warning, and leaves overlay untouched', {
  timeout: 2000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'axle-admit-timeout-'));
  try {
    const proc = join(root, 'proc');
    const overlay = join(root, 'overlay');
    await mkdir(join(proc, '42'), { recursive: true });
    await writeFile(
      join(proc, '42', 'cmdline'),
      ['/opt/openclaw/bin/openclaw', 'gateway'].join('\0'),
    );
    await mkdir(overlay, { recursive: true });
    const agents = join(overlay, 'agents.local.json5');
    await writeFile(agents, SEED);
    await writeFile(join(overlay, '.agents.local.json5.prev'), '{ entries: {} }\n');

    const gw = new Gateway({
      url: 'http://127.0.0.1:3737',
      processMatch: 'openclaw gateway',
      fetchImpl: downFetch,
      procRoot: proc,
    });
    const warnings = [];
    const infos = [];
    const logger = {
      info: (msg, fields) => infos.push({ msg, fields }),
      warn: (msg, fields) => warnings.push({ msg, fields }),
    };

    setOverlayAdmissionGate(() =>
      holdOverlayWritesWhileGatewayAdmits(gatewayAdmissionProbe(gw), {
        pollMs: 10,
        timeoutMs: 40,
        logger,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      }),
    );

    const started = Date.now();
    await assert.rejects(
      () =>
        applyOverlayPatch({
          overlayDir: overlay,
          file: 'agents.local.json5',
          patch: { entries: { main: { name: 'Rewritten' } } },
          baseConfig: { agents: { ownership: 'explicit' } },
        }),
      (err) =>
        err instanceof OverlayAdmissionTimeoutError &&
        err.name === 'OverlayAdmissionTimeoutError' &&
        err.code === 'OVERLAY_ADMISSION_TIMEOUT' &&
        err.retryable === true &&
        err.timeoutMs === 40,
    );
    assert.ok(Date.now() - started < 1000, 'bounded hold must not hang past the deadline');
    assert.equal(await readFile(agents, 'utf8'), SEED, 'included file must remain unchanged');
    assert.equal(infos.length, 1);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].fields.timeoutMs, 40);
    assert.ok(warnings[0].fields.polls >= 1);

    // applySpecialistRegistry also fails closed without touching overlay files.
    await assert.rejects(
      () =>
        applySpecialistRegistry({
          rows: [],
          overlayDir: overlay,
          baseConfig: { agents: { ownership: 'explicit' } },
        }),
      (err) => err instanceof OverlayAdmissionTimeoutError,
    );
    assert.equal(await readFile(agents, 'utf8'), SEED);

    // rollbackOverlay is also gated so a rollback cannot rewrite mid-admission.
    await assert.rejects(
      () => rollbackOverlay({ overlayDir: overlay, file: 'agents.local.json5' }),
      (err) => err instanceof OverlayAdmissionTimeoutError,
    );
    assert.equal(await readFile(agents, 'utf8'), SEED);

    // Policy-invalid patches still fail fast without waiting on admission.
    const invalidStart = Date.now();
    await assert.rejects(
      () =>
        applyOverlayPatch({
          overlayDir: overlay,
          file: '../openclaw.json',
          patch: { entries: {} },
        }),
      OverlayPolicyError,
    );
    assert.ok(Date.now() - invalidStart < 20, 'invalid patch fails before admission wait');
  } finally {
    setOverlayAdmissionGate(null);
    await rm(root, { recursive: true, force: true });
  }
});

test('non-finite timeoutMs falls back to bounded default instead of looping forever', async () => {
  let t = 0;
  const warnings = [];
  const logger = {
    info: () => {},
    warn: (msg, fields) => warnings.push({ msg, fields }),
  };
  await assert.rejects(
    () =>
      holdOverlayWritesWhileGatewayAdmits(async () => true, {
        timeoutMs: Number.POSITIVE_INFINITY,
        pollMs: 60_000,
        logger,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }),
    (err) =>
      err instanceof OverlayAdmissionTimeoutError && err.timeoutMs === OVERLAY_ADMISSION_TIMEOUT_MS,
  );
  assert.equal(t, OVERLAY_ADMISSION_TIMEOUT_MS);
  assert.equal(warnings.length, 1);
});

test('normal admission hold waits until /healthz is ready and then applies overlay patch cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'axle-admit-'));
  try {
    const proc = join(root, 'proc');
    const overlay = join(root, 'overlay');
    const dbDir = join(root, 'runtime', 'agents', 'main', 'agent');
    await mkdir(join(proc, '55'), { recursive: true });
    await writeFile(
      join(proc, '55', 'cmdline'),
      ['/opt/openclaw/bin/openclaw', 'gateway'].join('\0'),
    );
    await mkdir(overlay, { recursive: true });
    await mkdir(dbDir, { recursive: true });
    const db = new DatabaseSync(join(dbDir, 'openclaw-agent.sqlite'));
    db.exec('PRAGMA user_version = 27');
    db.close();
    const agents = join(overlay, 'agents.local.json5');
    await writeFile(agents, SEED);
    const checkDb = new DatabaseSync(`file:${join(dbDir, 'openclaw-agent.sqlite')}?mode=ro`, {
      readOnly: true,
    });
    assert.equal(checkDb.prepare('PRAGMA user_version').get().user_version, 27);
    checkDb.close();

    let healthReady = false;
    const gw = new Gateway({
      url: 'http://127.0.0.1:3737',
      processMatch: 'openclaw gateway',
      fetchImpl: async () => (healthReady ? okFetch() : downFetch()),
      procRoot: proc,
    });
    setOverlayAdmissionGate(() =>
      holdOverlayWritesWhileGatewayAdmits(gatewayAdmissionProbe(gw), {
        pollMs: 15,
        timeoutMs: 2000,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      }),
    );

    const write = applyOverlayPatch({
      overlayDir: overlay,
      file: 'agents.local.json5',
      patch: { entries: { main: { name: 'Rewritten' } } },
      baseConfig: { agents: { ownership: 'explicit' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const early = await readFile(agents, 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 40));
    const late = await readFile(agents, 'utf8');
    assert.equal(early, SEED);
    assert.equal(late, early, 'config-guard reads must see the same included bytes');

    healthReady = true;
    await write;
    const after = await readFile(agents, 'utf8');
    assert.match(after, /Rewritten/);
  } finally {
    setOverlayAdmissionGate(null);
    await rm(root, { recursive: true, force: true });
  }
});

test('openclaw gateway admission on v27 state survives a sidecar overlay write', {
  skip: process.env.OPENCLAW_BIN ? false : 'OPENCLAW_BIN is not set',
  timeout: 30000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'axle-oc-boot-'));
  let child = null;
  try {
    const state = join(root, 'runtime');
    const overlay = join(root, 'overlay');
    await mkdir(overlay, { recursive: true });
    await mkdir(state, { recursive: true });
    const agents = join(overlay, 'agents.local.json5');
    await writeFile(agents, SEED);
    await writeFile(join(overlay, 'bindings.local.json5'), '[]\n');
    await writeFile(join(overlay, 'mcp.local.json5'), '{}\n');
    const configPath = join(root, 'openclaw.json');
    await writeFile(
      configPath,
      JSON.stringify({
        gateway: { mode: 'local', port: 18791 },
        agents: { $include: agents },
        bindings: { $include: join(overlay, 'bindings.local.json5') },
        mcp: { servers: { $include: join(overlay, 'mcp.local.json5') } },
        plugins: { enabled: false },
      }),
    );
    const env = {
      ...process.env,
      HOME: root,
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_CONFIG_READONLY: '1',
      OPENCLAW_INCLUDE_ROOTS: overlay,
      OPENCLAW_NO_AUTO_UPDATE: '1',
    };
    const created = await new Promise((resolve, reject) => {
      const maker = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
              import { readdir } from 'node:fs/promises';
              import { join } from 'node:path';
              const dist = join(process.env.OPENCLAW_BIN, '..', 'dist');
              for (const name of await readdir(dist)) {
                if (!name.startsWith('openclaw-agent-db-') || !name.endsWith('.mjs')) continue;
                const mod = await import(join(dist, name));
                if (typeof mod.openOpenClawAgentDatabase !== 'function') continue;
                const handle = mod.openOpenClawAgentDatabase({ agentId: 'main', env: process.env });
                mod.closeOpenClawAgentDatabaseByPath?.(handle.path);
                console.log(handle.path);
                process.exit(0);
              }
              process.exit(2);
            `,
        ],
        { env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let text = '';
      maker.stdout.on('data', (buf) => {
        text += buf.toString();
      });
      maker.stderr.on('data', (buf) => {
        text += buf.toString();
      });
      maker.on('exit', (code) => {
        if (code === 0) resolve(text.trim());
        else reject(new Error(`agent db create failed (${code}): ${text.slice(0, 400)}`));
      });
    });
    const check = new DatabaseSync(`file:${created.split('\n').pop()}?mode=ro`, { readOnly: true });
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 27);
    check.close();

    child = spawn(process.execPath, [process.env.OPENCLAW_BIN, 'gateway', '--port', '18791'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (buf) => {
      out += buf.toString();
    });
    child.stderr.on('data', (buf) => {
      out += buf.toString();
    });
    let release = false;
    const guardDone = () => /admission\.config-guard \d/.test(out);
    setOverlayAdmissionGate(() =>
      holdOverlayWritesWhileGatewayAdmits(
        async () => !release && child.exitCode === null && !guardDone(),
        { pollMs: 20, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
      ),
    );
    const write = applyOverlayPatch({
      overlayDir: overlay,
      file: 'agents.local.json5',
      patch: { entries: { main: { name: 'During admission' } } },
      baseConfig: { agents: { ownership: 'explicit' } },
    });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && child.exitCode === null && !guardDone()) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    release = true;
    child.kill('SIGKILL');
    await Promise.race([write, new Promise((resolve) => setTimeout(resolve, 1000))]);
    assert.doesNotMatch(out, /config validity changed/);
    assert.doesNotMatch(out, /included config contents or targets changed/);
    assert.match(out, /database-readiness/, out.slice(-800));
    assert.match(out, /admission\.config-guard \d/, out.slice(-800));
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    setOverlayAdmissionGate(null);
    await rm(root, { recursive: true, force: true });
  }
});
