import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_MCP_MAX_LIVE_RUNTIMES,
  DEFAULT_MCP_SESSION_IDLE_MS,
  HARD_MCP_MAX_LIVE_RUNTIMES,
  mcpChildLogLine,
  planMcpChildReaps,
  resolveMcpMaxLiveRuntimes,
  resolveMcpSessionIdleTtlMs,
} from './axle-mcp-child-bounds.mjs';

const NOW = 1_000_000;

function entry(key, fields) {
  return {
    key,
    lastUsedAt: NOW,
    activeLeases: 0,
    busy: false,
    idleTtlMs: 600_000,
    live: true,
    ...fields,
  };
}

test('unset idle TTL uses ten minutes, and an explicit value including zero wins', () => {
  assert.equal(resolveMcpSessionIdleTtlMs(undefined, undefined), DEFAULT_MCP_SESSION_IDLE_MS);
  assert.equal(resolveMcpSessionIdleTtlMs(undefined, ''), DEFAULT_MCP_SESSION_IDLE_MS);
  assert.equal(resolveMcpSessionIdleTtlMs(undefined, '120000'), 120_000);
  assert.equal(resolveMcpSessionIdleTtlMs(undefined, '0'), DEFAULT_MCP_SESSION_IDLE_MS);
  assert.equal(resolveMcpSessionIdleTtlMs(undefined, 'nope'), DEFAULT_MCP_SESSION_IDLE_MS);
  assert.equal(resolveMcpSessionIdleTtlMs(0, '120000'), 0);
  assert.equal(resolveMcpSessionIdleTtlMs(30_000, '120000'), 30_000);
  assert.equal(resolveMcpSessionIdleTtlMs(10.9, undefined), 10);
});

test('the live cap defaults to 4 and never exceeds the upstream ceiling', () => {
  assert.equal(DEFAULT_MCP_MAX_LIVE_RUNTIMES, 4);
  assert.equal(resolveMcpMaxLiveRuntimes(undefined), 4);
  assert.equal(resolveMcpMaxLiveRuntimes(''), 4);
  assert.equal(resolveMcpMaxLiveRuntimes('0'), 4);
  assert.equal(resolveMcpMaxLiveRuntimes('-3'), 4);
  assert.equal(resolveMcpMaxLiveRuntimes('8'), 8);
  assert.equal(resolveMcpMaxLiveRuntimes('10000'), HARD_MCP_MAX_LIVE_RUNTIMES);
});

test('an idle runtime past the TTL is reaped and an active lease is kept', () => {
  const plan = planMcpChildReaps({
    nowMs: NOW,
    targetLive: 4,
    entries: [
      entry('idle', { lastUsedAt: NOW - 600_000 }),
      entry('leased', { lastUsedAt: NOW - 3_600_000, activeLeases: 2 }),
      entry('busy', { lastUsedAt: NOW - 3_600_000, busy: true }),
      entry('warm', { lastUsedAt: NOW - 1_000 }),
    ],
  });
  assert.deepEqual(plan.reapKeys, ['idle']);
  assert.equal(plan.idleCount, 1);
  assert.equal(plan.capCount, 0);
  assert.equal(plan.blocked, false);
  assert.equal(plan.reason, 'idle');
  assert.equal(plan.liveAfter, 3);
});

test('zero TTL does not idle-reap, and a non-live leftover past the TTL still goes', () => {
  const plan = planMcpChildReaps({
    nowMs: NOW,
    targetLive: 4,
    entries: [
      entry('kept', { idleTtlMs: 0, lastUsedAt: NOW - 86_400_000 }),
      entry('orphan', { live: false, lastUsedAt: NOW - 600_000 }),
    ],
  });
  assert.deepEqual(plan.reapKeys, ['orphan']);
  assert.equal(plan.liveAfter, 1);
});

test('the cap drops the oldest idle runtimes and never an active one', () => {
  const plan = planMcpChildReaps({
    nowMs: NOW,
    targetLive: 2,
    entries: [
      entry('oldest', { lastUsedAt: NOW - 50_000 }),
      entry('active', { lastUsedAt: NOW - 90_000, activeLeases: 1 }),
      entry('middle', { lastUsedAt: NOW - 40_000 }),
      entry('newest', { lastUsedAt: NOW - 10_000 }),
    ],
  });
  assert.deepEqual(plan.reapKeys, ['oldest', 'middle']);
  assert.equal(plan.capCount, 2);
  assert.equal(plan.reason, 'cap');
  assert.equal(plan.liveAfter, 2);
  assert.equal(plan.blocked, false);
  assert.equal(plan.reapKeys.includes('active'), false);
});

test('admitting one more evicts an idle runtime that is still inside the TTL', () => {
  const plan = planMcpChildReaps({
    nowMs: NOW,
    targetLive: 1,
    entries: [entry('a', { lastUsedAt: NOW - 5_000 }), entry('b', { lastUsedAt: NOW - 4_000 })],
  });
  assert.deepEqual(plan.reapKeys, ['a']);
  assert.equal(plan.liveAfter, 1);
  assert.equal(plan.blocked, false);
  assert.equal(plan.reason, 'cap');
});

test('a full set of active leases is not reaped so the turn can finish', () => {
  const plan = planMcpChildReaps({
    nowMs: NOW,
    targetLive: 1,
    entries: [
      entry('one', { activeLeases: 1, lastUsedAt: NOW - 600_000 }),
      entry('two', { activeLeases: 1, lastUsedAt: NOW - 600_000 }),
    ],
  });
  assert.deepEqual(plan.reapKeys, []);
  assert.equal(plan.blocked, true);
  assert.equal(plan.reason, 'sweep');
  assert.equal(plan.liveAfter, 2);
});

test('idle expiry and the cap can both fire, and equal ages break ties by key', () => {
  const plan = planMcpChildReaps({
    nowMs: NOW,
    targetLive: 1,
    entries: [
      entry('b', { lastUsedAt: NOW - 1_000 }),
      entry('a', { lastUsedAt: NOW - 1_000 }),
      entry('old', { lastUsedAt: NOW - 600_000 }),
    ],
  });
  assert.deepEqual(plan.reapKeys, ['old', 'a']);
  assert.equal(plan.idleCount, 1);
  assert.equal(plan.capCount, 1);
  assert.equal(plan.reason, 'idle+cap');
  assert.equal(plan.liveAfter, 1);
  assert.equal(plan.blocked, false);
});

test('the runtime being replaced is kept for the caller that already holds it', () => {
  const plan = planMcpChildReaps({
    nowMs: NOW,
    targetLive: 0,
    keepKeys: ['held'],
    entries: [
      entry('held', { lastUsedAt: NOW - 600_000 }),
      entry('other', { lastUsedAt: NOW - 700_000 }),
    ],
  });
  assert.deepEqual(plan.reapKeys, ['other']);
  assert.equal(plan.reapKeys.includes('held'), false);
});

test('the log line names the live runtime count, the reaps, and the reason', () => {
  assert.equal(
    mcpChildLogLine(3, 2, 'idle+cap'),
    'bundle-mcp: children live=3 reaped=2 reason=idle+cap',
  );
  assert.equal(
    mcpChildLogLine(4, 0, 'cap-saturated'),
    'bundle-mcp: children live=4 reaped=0 reason=cap-saturated',
  );
});
