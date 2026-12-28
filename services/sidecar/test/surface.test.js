import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeSurface } from '../src/gateway.js';

test('summarizeSurface keeps roster, plugins, connected channels and cron errors', () => {
  const surface = summarizeSurface(
    {
      plugins: ['policy-engine', { id: 'control-api' }],
      channels: {
        mattermost: [
          { accountId: 'main', connected: true },
          { accountId: 'other', status: 'stopped' },
        ],
      },
    },
    [{ id: 'main', name: 'Carlos' }, { agentId: 'engineering' }],
    {
      jobs: [
        { id: 'wiki', state: { consecutiveErrors: 3 } },
        { name: 'quiet', consecutiveErrors: 0 },
      ],
    },
  );
  assert.deepEqual(surface.plugins, ['policy-engine', 'control-api']);
  assert.deepEqual(surface.channels, [
    { channel: 'mattermost', account: 'main', connected: true },
    { channel: 'mattermost', account: 'other', connected: false },
  ]);
  assert.deepEqual(
    surface.agents.map((a) => a.id),
    ['main', 'engineering'],
  );
  assert.deepEqual(surface.cron, [
    { id: 'wiki', consecutiveErrors: 3 },
    { id: 'quiet', consecutiveErrors: 0 },
  ]);
});

test('summarizeSurface reads the gateway health plugin object', () => {
  const surface = summarizeSurface(
    { plugins: { loaded: ['policy-engine', 'control-api'], errors: [], unavailable: [] } },
    [],
    [],
  );
  assert.deepEqual(surface.plugins, ['policy-engine', 'control-api']);
});

test('summarizeSurface tolerates an empty health payload', () => {
  const surface = summarizeSurface(null, null, null);
  assert.deepEqual(surface, { agents: [], plugins: [], channels: [], cron: [] });
});
