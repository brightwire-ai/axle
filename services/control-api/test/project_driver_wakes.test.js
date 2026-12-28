import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { ProjectDriverWakes } from '../src/project-driver-wakes.js';

function setup(checks) {
  const queue = new MemoryMentionQueue();
  const github = {
    listPullRequests: async () => [{ number: 1, body: 'https://boards/cards/123', headSha: 'abc' }],
    commitChecks: async () => checks,
  };
  const policy = {
    current: async () => ({
      routines: { overrides: { 'project-driver': { schedule: '*/15 * * * *' } } },
    }),
  };
  const hubPlanka = {
    requireCard: async () => ({}),
    gateway: async () => ({ item: { id: '123', boardId: '456' } }),
  };
  const service = new ProjectDriverWakes({
    github,
    policy,
    hubPlanka,
    queue,
    repos: ['org/repo'],
    audit: { append: async () => {} },
  });
  return { service, queue };
}
test('red and green observations deliver identifier-only events once per head/state across repeated passes', async () => {
  for (const [checks, event] of [
    [{ failed: 1, pending: 0, total: 1 }, 'check-run.failure'],
    [{ failed: 0, pending: 0, total: 2 }, 'pr.green'],
  ]) {
    const { service, queue } = setup(checks);
    await service.tick();
    await service.tick();
    assert.equal(queue.rows.size, 1);
    const row = [...queue.rows.values()][0];
    assert.equal(row.caps.event, event);
    assert.equal(row.text, '');
    assert.equal(row.caps.cardId, '123');
  }
});
test('pending, empty checks and foreign cards never produce green wakes', async () => {
  for (const checks of [
    { failed: 0, pending: 1, total: 1 },
    { failed: 0, pending: 0, total: 0 },
  ]) {
    const { service, queue } = setup(checks);
    await service.tick();
    assert.equal(queue.rows.size, 0);
  }
  const { service, queue } = setup({ failed: 1 });
  service.hubPlanka.requireCard = async () => {
    throw Error('foreign');
  };
  await service.tick();
  assert.equal(queue.rows.size, 0);
});
test('queue failure retries next pass and network failure never means green', async () => {
  const { service, queue } = setup({ failed: 1 });
  const enqueue = queue.enqueueEvent.bind(queue);
  queue.enqueueEvent = async () => ({ status: 'full' });
  await assert.rejects(service.tick(), /full/);
  queue.enqueueEvent = enqueue;
  await service.tick();
  assert.equal(queue.rows.size, 1);
  service.github.commitChecks = async () => {
    throw Error('network');
  };
  await assert.rejects(service.tick(), /network/);
});

test('archived boards and disabled driver never queue PR wakes', async () => {
  const { service, queue } = setup({ failed: 1 });
  service.hubPlanka.requireCard = async () => ({ board: { name: '[ARCHIVED 2026-11-19] Old' } });
  await service.tick();
  assert.equal(queue.rows.size, 0);
  service.policy.current = async () => ({
    routines: { disabled: ['project-driver'], overrides: { 'project-driver': {} } },
  });
  await service.tick();
  assert.equal(queue.rows.size, 0);
});
