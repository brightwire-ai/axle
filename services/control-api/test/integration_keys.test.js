// INTEGRATION_KEYS (secret entry rule (b)) is a copy of `spec.credentials.keys` in every MCP server manifest; this
// test reads services/mcp/<server>/tools.yaml and fails when the two drift.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { INTEGRATION_KEYS, isIntegrationKey } from '../src/integration-keys.js';

const MCP_DIR = new URL('../../mcp/', import.meta.url);

test('INTEGRATION_KEYS equals the credential keys declared by every MCP server manifest', () => {
  const declared = {};
  for (const server of readdirSync(MCP_DIR).sort()) {
    const file = new URL(`${server}/tools.yaml`, MCP_DIR);
    if (!existsSync(file)) continue;
    const keys = parse(readFileSync(file, 'utf8'))?.spec?.credentials?.keys;
    if (Array.isArray(keys) && keys.length) declared[server] = keys.map(String);
  }
  assert.ok(Object.keys(declared).length >= 10, 'manifests were found');
  assert.deepEqual(
    Object.fromEntries(Object.entries(INTEGRATION_KEYS).map(([k, v]) => [k, [...v]])),
    declared,
  );
});

test('isIntegrationKey: declared keys only; persona keys and prototype names are not keys', () => {
  assert.ok(isIntegrationKey('outlook', 'CLIENT_SECRET'));
  assert.ok(!isIntegrationKey('outlook', 'API_KEY'));
  assert.ok(!isIntegrationKey('planka', 'MAIN_API_KEY'));
  assert.ok(!isIntegrationKey('__proto__', 'API_KEY'));
  assert.ok(!isIntegrationKey('nope', 'API_KEY'));
});
