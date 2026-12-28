import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createStdioMcpReaper,
  noteStdioTransport,
  reapRemovedSessionKeys,
  reapSessionMcp,
  resetStdioMcpReaperForTests,
  runWithStdioSession,
  stdioChildShouldReap,
  stdioMcpReaperForTests,
  trackSpawnedStdioChild,
  untrackSpawnedStdioChild,
} from './axle-stdio-mcp-reap.mjs';

function trackNamed(reaper, sessionId, command, killed) {
  const transport = {};
  reaper.runWithSession(sessionId, () => {
    reaper.noteTransport(transport);
    reaper.track(transport, command, [], (signal) => killed.push([command, signal]));
  });
  return transport;
}

test('session close kills mempalace, the relay, and the group anchor', async () => {
  const reaper = createStdioMcpReaper();
  const killed = [];
  trackNamed(reaper, 'sess-1', '/opt/mempalace/bin/mempalace-mcp', killed);
  trackNamed(reaper, 'sess-1', 'service-child-relay', killed);
  trackNamed(reaper, 'sess-1', 'service-child-group-anchor', killed);
  trackNamed(reaper, 'sess-1', '/axle/bin/rag-mcp', killed);
  trackNamed(reaper, 'sess-2', 'mempalace-mcp', killed);
  const retired = [];
  const count = await reaper.reapSession('sess-1', async (params) => {
    retired.push(params);
  });
  assert.equal(count, 3);
  assert.deepEqual(killed.map(([command]) => command.split('/').pop()).sort(), [
    'mempalace-mcp',
    'service-child-group-anchor',
    'service-child-relay',
  ]);
  assert.equal(
    killed.every(([, signal]) => signal === 'SIGKILL'),
    true,
  );
  assert.equal(retired.length, 1);
  assert.equal(retired[0].sessionId, 'sess-1');
  assert.equal(retired[0].preserveActiveLeases, false);
  assert.equal(reaper.trackedCount('sess-1'), 0);
  assert.equal(reaper.trackedCount('sess-2'), 1);
});

test('the process reaper used by the patch terminates children on session close', async () => {
  resetStdioMcpReaperForTests();
  const killed = [];
  const transport = {};
  const untrack = runWithStdioSession('turn-9', () => {
    noteStdioTransport(transport);
    return trackSpawnedStdioChild(transport, 'python3', ['mempalace-mcp', '--palace'], (signal) => {
      killed.push(signal);
    });
  });
  assert.equal(stdioChildShouldReap('python3', ['mempalace-mcp']), true);
  assert.equal(
    stdioChildShouldReap('node', ['/opt/openclaw/dist/process/supervisor/service-child-relay.js']),
    true,
  );
  assert.equal(
    stdioChildShouldReap('node', [
      '/opt/openclaw/dist/process/supervisor/service-child-group-anchor.js',
    ]),
    true,
  );
  assert.equal(stdioChildShouldReap('node', ['gateway']), false);
  assert.equal(stdioMcpReaperForTests().trackedCount('turn-9'), 1);
  untrackSpawnedStdioChild(untrack);
  assert.equal(stdioMcpReaperForTests().trackedCount('turn-9'), 0);
  runWithStdioSession('turn-9', () => {
    noteStdioTransport(transport);
    trackSpawnedStdioChild(transport, 'group-anchor', [], (signal) => killed.push(signal));
  });
  const retired = [];
  await reapSessionMcp('turn-9', async (params) => retired.push(params.reason));
  assert.deepEqual(killed, ['SIGKILL']);
  assert.deepEqual(retired, ['axle-session-end']);
});

test('evicted session keys are retired and a retire failure does not stop the rest', async () => {
  const seen = [];
  await reapRemovedSessionKeys(['keep', 'gone', 'next'], async ({ sessionKey }) => {
    seen.push(sessionKey);
    if (sessionKey === 'gone') throw new Error('already closed');
  });
  assert.deepEqual(seen, ['keep', 'gone', 'next']);
});
