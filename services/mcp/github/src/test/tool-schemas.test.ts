import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ControlApiClient } from '../control-api.js';
import { buildMcpServer } from '../server.js';

function buildServer(): McpServer {
  return buildMcpServer(
    {
      slug: 'alpha',
      persona: 'engineering',
      actorKind: 'autonomous',
      human: null,
      requestId: 'req-1',
    },
    {
      client: new ControlApiClient({ baseUrl: 'http://127.0.0.1:1' }),
      policy: { writesEnabled: false, destructiveEnabled: false },
    },
  );
}

async function listPublishedToolSchemas(mcp: McpServer): Promise<Record<string, unknown>> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'tool-schema-test', version: '1' });
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const listed = await client.listTools();
    const out: Record<string, unknown> = {};
    for (const tool of [...listed.tools].sort((a, b) => a.name.localeCompare(b.name))) {
      out[tool.name] = tool.inputSchema;
    }
    return out;
  } finally {
    await client.close();
    await mcp.close();
  }
}

const here = dirname(fileURLToPath(import.meta.url));

function packageRoot(start: string): string {
  let dir = start;
  while (!existsSync(join(dir, 'package.json'))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error('package.json not found');
    dir = parent;
  }
  return dir;
}

const snapshotPath = join(packageRoot(here), 'src', 'test', 'tool-schemas.snap.json');

test('published tool schemas stay compatible with the Zod 3 wire shape', async () => {
  const actual = await listPublishedToolSchemas(buildServer());
  const encoded = JSON.stringify(actual);
  assert.equal(encoded.includes('propertyNames'), false);
  if (process.env.UPDATE_TOOL_SCHEMAS === '1') {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(snapshotPath, `${JSON.stringify(actual, null, 2)}\n`);
    return;
  }
  const expected = JSON.parse(readFileSync(snapshotPath, 'utf8')) as unknown;
  assert.deepEqual(actual, expected);
});
