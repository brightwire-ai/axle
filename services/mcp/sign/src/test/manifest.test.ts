/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14). */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildMcpServer } from '../server.js';
import { schemas } from '../sign.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);
const TOOL_NAMES = Object.keys(schemas);

test('tools.yaml lists every tool exactly once with a valid tier', () => {
  const entries = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((match) => ({
    name: match[1] ?? '',
    tier: match[2] ?? '',
  }));
  assert.deepEqual(entries.map((entry) => entry.name).sort(), [...TOOL_NAMES].sort());
  for (const entry of entries)
    assert.ok(TIERS.has(entry.tier), `${entry.name} has tier ${entry.tier}`);
  assert.equal(entries.find((entry) => entry.name === 'sign_list_documents')?.tier, 'read');
  assert.equal(entries.find((entry) => entry.name === 'sign_create_document')?.tier, 'write');
  assert.equal(entries.find((entry) => entry.name === 'sign_replace_pdf')?.tier, 'write');
  assert.equal(entries.find((entry) => entry.name === 'sign_add_field')?.tier, 'write');
  assert.equal(entries.find((entry) => entry.name === 'sign_add_recipient')?.tier, 'identity');
  assert.equal(entries.find((entry) => entry.name === 'sign_distribute')?.tier, 'identity');
});

test("the MCP server registers exactly the manifest's tools", () => {
  const mcp = buildMcpServer(() => {
    throw new Error('upstream must not be called while listing tools');
  }) as unknown as { _registeredTools?: Record<string, unknown> };
  assert.deepEqual(Object.keys(mcp._registeredTools ?? {}).sort(), [...TOOL_NAMES].sort());
});
