// Hub Pulse catalogue discovery (axle#1593): models.authStatus can be a healthy OAuth read with no
// model list, while models.list already marks the subscription's models available. The catalogue is
// those available rows. A list with no availability fact stays not-readable, and the image catalog
// is never copied in as the subscription list.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickerFields, readGatewayModels, subscriptionModels } from '../src/modelauth.js';

const NOW = Date.parse('2026-12-01T21:00:00Z');
const OPENAI = {
  provider: 'openai-codex',
  authProvider: 'openai',
  status: 'ok',
  profiles: [{ profileId: 'openai-codex:owner@example.com', type: 'oauth', status: 'ok' }],
};

const listed = [
  { provider: 'openai', id: 'gpt-6-astra', available: true },
  { provider: 'openai', id: 'gpt-5.6-sol', available: true },
  { provider: 'openai', id: 'gpt-4.1', available: false },
  { provider: 'litellm', id: 'default', available: true },
  'not-a-model',
];

test('a healthy OAuth read with no authStatus list takes the subscription catalogue from models.list available rows', async () => {
  assert.deepEqual(
    subscriptionModels(OPENAI, () => NOW),
    { error: 'not-readable' },
  );
  const gatewayModels = await readGatewayModels(async () => ({ models: listed }));
  const fields = pickerFields(OPENAI, {
    gatewayModels,
    defaults: { openai: 'openai/gpt-5.6-sol' },
    now: () => NOW,
  });
  assert.deepEqual(fields.models.ids, ['openai/gpt-6-astra', 'openai/gpt-5.6-sol']);
  assert.equal(fields.models.error, undefined);
  assert.deepEqual(fields.gatewayModels.ids, [
    'openai/gpt-6-astra',
    'openai/gpt-5.6-sol',
    'openai/gpt-4.1',
  ]);
  assert.equal(fields.gatewayModels.subscription, undefined);
  assert.equal(fields.defaultModel, 'openai/gpt-5.6-sol');
});

test('models.list without an availability fact stays not-readable and does not copy the image catalog', async () => {
  const gatewayModels = await readGatewayModels(async () => ({
    models: [
      { provider: 'openai', id: 'gpt-6-astra' },
      { provider: 'openai', id: 'gpt-5.6-sol' },
    ],
  }));
  const fields = pickerFields(OPENAI, { gatewayModels, now: () => NOW });
  assert.deepEqual(fields.models, { error: 'not-readable' });
  assert.deepEqual(fields.gatewayModels.ids, ['openai/gpt-6-astra', 'openai/gpt-5.6-sol']);
});

test('a failed models.list leaves both lists not-readable', async () => {
  const gatewayModels = await readGatewayModels(async () => {
    throw new Error('gateway down');
  });
  const fields = pickerFields(OPENAI, { gatewayModels, now: () => NOW });
  assert.deepEqual(fields.models, { error: 'not-readable' });
  assert.deepEqual(fields.gatewayModels, { error: 'not-readable' });
});

test('an explicit authStatus list wins, and an explicit empty available list is readable', async () => {
  const attached = {
    ...OPENAI,
    models: ['gpt-5.5'],
  };
  const gatewayModels = await readGatewayModels(async () => ({ models: listed }));
  const fields = pickerFields(attached, { gatewayModels, now: () => NOW });
  assert.deepEqual(fields.models.ids, ['openai/gpt-5.5']);

  const none = await readGatewayModels(async () => ({
    models: [{ provider: 'openai', id: 'gpt-4.1', available: false }],
  }));
  const empty = pickerFields(OPENAI, { gatewayModels: none, now: () => NOW });
  assert.deepEqual(empty.models.ids, []);
  assert.equal(empty.models.error, undefined);
  assert.deepEqual(empty.gatewayModels.ids, ['openai/gpt-4.1']);
});
