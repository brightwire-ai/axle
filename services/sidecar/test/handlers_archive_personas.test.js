// archive-personas (gateway templates F8/F9, GT07/GT12): the sidecar mounts the state volume read-only
// (overlay/ and tokens/ writable), so it backs up, writes overlay/.archive-request.json and recreates the
// pod; compose-config does the moves at boot (charts/axle-spoke/tests/test_archive_at_boot.sh).
// Preconditions are checked before anything is written.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHandlers } from '../src/handlers.js';

const exists = (p) =>
  fs.access(p).then(
    () => true,
    () => false,
  );

async function setup({
  mode = 'pod-delete',
  backup = 'ok',
  include = ['overlay', 'workspace', 'memory', 'tenant-skills', 'mempalace'],
  restartResult = null,
} = {}) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'archive-personas-'));
  await fs.mkdir(join(dir, 'workspace/main'), { recursive: true });
  await fs.writeFile(join(dir, 'workspace/main/MEMORY.md'), 'old main notes');
  await fs.mkdir(join(dir, 'overlay'), { recursive: true });
  const calls = { backups: 0, deletes: [] };
  const backupImpl = {
    enabled: backup !== 'disabled',
    runOnce: async (trigger) => {
      calls.backups++;
      assert.equal(trigger, 'archive-personas');
      if (backup === 'throws') throw new Error('bucket unreachable');
      if (backup === 'skipped') return { skipped: 'backup already running' };
      return { object: 'gs://hub-backups/hub/state-1.tar.gz' };
    },
  };
  const config = {
    stateDir: dir,
    overlayDir: join(dir, 'overlay'),
    pod: { name: 'gateway-1' },
    restart: { mode, idleWaitSeconds: 0, gracePeriodSeconds: 5 },
    backup: { include },
  };
  const gateway = {
    waitForIdle: async () => (restartResult === 'busy' ? { idle: false } : { idle: true }),
  };
  const kube = { deletePod: async (name, grace) => calls.deletes.push({ name, grace }) };
  const handlers = createHandlers({
    config,
    gateway,
    kube,
    state: { paused: false },
    backup: backupImpl,
  });
  const req = join(dir, 'overlay/.archive-request.json');
  return {
    dir,
    req,
    calls,
    run: (params, id = 'd-archive-0001') =>
      handlers['archive-personas']({
        id,
        type: 'archive-personas',
        reason: 'hub rebuild',
        ticket: 'GT12',
        requester: 'hub',
        params,
      }),
  };
}

test('backs up, writes the boot request, recreates the pod; moves nothing itself', async () => {
  const { dir, req, calls, run } = await setup();
  const r = await run({
    personas: ['main', 'sonya-support', 'main'],
    archiveLabel: 'hub-rebuild',
    resetRoster: true,
  });
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.scheduled, true);
  assert.equal(calls.backups, 1);
  const q = JSON.parse(await fs.readFile(req, 'utf8'));
  assert.deepEqual(
    {
      directive: q.directive,
      label: q.label,
      personas: q.personas,
      sessions: q.sessions,
      palace: q.palace,
      resetRoster: q.resetRoster,
      backup: q.backup,
    },
    {
      directive: 'd-archive-0001',
      label: 'hub-rebuild',
      personas: ['main', 'sonya-support'],
      sessions: true,
      palace: false,
      resetRoster: true,
      backup: 'gs://hub-backups/hub/state-1.tar.gz',
    },
  );
  assert.ok(await exists(join(dir, 'workspace/main/MEMORY.md')), 'the sidecar never moves state');
  assert.deepEqual(calls.deletes, [{ name: 'gateway-1', grace: 5 }]);
});

for (const [label, opts, params, re] of [
  ['signal restart mode', { mode: 'signal' }, {}, /restart.mode=pod-delete/],
  ['no backup configured', { backup: 'disabled' }, {}, /no backup bucket/],
  [
    'backup lacks mempalace',
    { include: ['overlay', 'workspace'] },
    { palace: true },
    /backup does not include mempalace/,
  ],
  ['invalid id', {}, { personas: ['Main!'] }, /invalid persona ids/],
]) {
  test(`rejected before anything is written: ${label}`, async () => {
    const { req, calls, run } = await setup(opts);
    const r = await run({ personas: ['main'], ...params });
    assert.equal(r.__status, 'rejected', JSON.stringify(r));
    assert.match(r.error, re);
    assert.ok(!(await exists(req)));
    assert.equal(calls.deletes.length, 0);
  });
}

for (const mode of ['throws', 'skipped']) {
  test(`backup ${mode}: failed, no request, no restart`, async () => {
    const { req, calls, run } = await setup({ backup: mode });
    const r = await run({ personas: ['main'] });
    assert.equal(r.__status, 'failed', JSON.stringify(r));
    assert.ok(!(await exists(req)));
    assert.equal(calls.deletes.length, 0);
  });
}

test('a pending request or an existing archive label is refused; a refused restart withdraws the request', async () => {
  const a = await setup();
  await fs.writeFile(a.req, '{}');
  const r1 = await a.run({ personas: ['main'] });
  assert.equal(r1.__status, 'rejected');
  assert.match(r1.error, /already pending/);

  const b = await setup();
  await fs.mkdir(join(b.dir, 'archive/personas/x/main'), { recursive: true });
  const r2 = await b.run({ personas: ['main'], archiveLabel: 'x' });
  assert.match(r2.error, /already exists/);

  const c = await setup({ restartResult: 'busy' });
  const r3 = await c.run({ personas: ['main'], idleWaitSeconds: 0, requireIdle: true });
  assert.equal(r3.__status, 'rejected', JSON.stringify(r3));
  assert.match(r3.error, /withdrawn/);
  assert.ok(!(await exists(c.req)), 'request removed when the pod is not recreated');
});
