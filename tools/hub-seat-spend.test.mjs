import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatHubSeatReadout } from './hub-seat-spend.mjs';

test('formatHubSeatReadout prints seat x model and job x seat', () => {
  const text = formatHubSeatReadout({
    window: '48h',
    since: '2026-10-07T09:30:00.000Z',
    until: '2026-10-09T09:30:00.000Z',
    source: 'spend-logs',
    truncated: false,
    notes: { persona: '48h reads spend logs' },
    seats: [
      {
        tenant: 'hub',
        persona: 'main',
        spendUsd: 1.5,
        requests: 2,
        tokens: 100,
        models: [{ model: 'kimi', spendUsd: 1.5, requests: 2, tokens: 100 }],
      },
      {
        tenant: 'acme',
        persona: 'sophia-marketing',
        spendUsd: 0.2,
        requests: 1,
        tokens: 10,
        models: [{ model: 'default', spendUsd: 0.2, requests: 1, tokens: 10 }],
      },
    ],
    jobs: [
      {
        tenant: 'hub',
        job: 'axle.hub.fleet-health',
        persona: 'mateo-reliability',
        spendUsd: 0.4,
        requests: 1,
        tokens: 20,
      },
    ],
  });
  assert.match(text, /\| hub \| main \| kimi \| 1\.500000 \| 2 \| 100 \|/);
  assert.match(text, /\| acme \| sophia-marketing \| default \| 0\.200000 \| 1 \| 10 \|/);
  assert.match(
    text,
    /\| hub \| axle.hub.fleet-health \| mateo-reliability \| 0\.400000 \| 1 \| 20 \|/,
  );
  assert.match(text, /source: spend-logs/);
});
