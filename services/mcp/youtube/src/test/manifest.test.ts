/** Every registered tool has a risk tier in tools.yaml and vice versa (PRD 14); gateway header contract. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';

const here = dirname(fileURLToPath(import.meta.url));
const manifest = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
const TIERS = new Set(['read', 'write', 'destructive', 'financial', 'identity']);

test('tools.yaml lists the one read tool and declares no secret', () => {
  const entries = [...manifest.matchAll(/^\s+- name: (\S+)\n\s+tier: (\S+)$/gm)].map((match) => ({
    name: match[1] ?? '',
    tier: match[2] ?? '',
  }));
  assert.deepEqual(entries.map((entry) => entry.name).sort(), [...TOOL_NAMES].sort());
  for (const entry of entries)
    assert.ok(TIERS.has(entry.tier), `${entry.name} has tier ${entry.tier}`);
  assert.ok(entries.every((entry) => entry.tier === 'read'));
  assert.match(manifest, /keys: \[\]/);
  assert.match(manifest, /www\.youtube\.com/);
  assert.doesNotMatch(manifest, /secretPattern|API_KEY|API_TOKEN|apify/i);
});

test("the MCP server registers exactly the manifest's tools", () => {
  const mcp = buildMcpServer('alpha', async () => {
    throw new Error('upstream must not be called while listing tools');
  }) as unknown as { _registeredTools?: Record<string, unknown> };
  assert.deepEqual(Object.keys(mcp._registeredTools ?? {}).sort(), [...TOOL_NAMES].sort());
});

test('POST /mcp without a tenant header is 401; with one, tools/list works and healthz reports no credentials', async () => {
  const { app } = createApp({} as NodeJS.ProcessEnv, async () => {
    throw new Error('upstream must not be called for tools/list');
  });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => srv.once('listening', resolve));
  const address = srv.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  const port = address.port;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const post = (body: unknown, extra: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify(body),
    });
  try {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { credentials?: string; service?: string };
    assert.equal(healthBody.service, 'mcp-youtube');
    assert.equal(healthBody.credentials, 'none');
    const anon = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.equal(anon.status, 401);
    const bad = await post(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      {
        'x-axle-tenant': 'Bad Slug',
      },
    );
    assert.equal(bad.status, 401);
    const res = await post(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { 'x-axle-tenant': 'alpha' },
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    for (const name of TOOL_NAMES)
      assert.ok(text.includes(`"${name}"`), `tools/list includes ${name}`);
    const denied = await fetch(`http://127.0.0.1:${port}/mcp`);
    assert.equal(denied.status, 405);
  } finally {
    await new Promise<void>((resolve, reject) =>
      srv.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
