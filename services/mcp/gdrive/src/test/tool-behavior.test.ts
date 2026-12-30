import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadGdrivePolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

async function withClient(mcp: McpServer, run: (client: Client) => Promise<void>): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'tool-behavior-test', version: '1' });
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await run(client);
  } finally {
    await client.close();
    await mcp.close();
  }
}

test('gdrive tools accept a status call and reject a missing file id', async () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({})),
    loadGdrivePolicy({}),
  );
  await withClient(mcp, async (client) => {
    const accepted = await client.callTool({ name: 'gdrive_status', arguments: {} });
    assert.equal(accepted.isError, undefined);
    assert.match(JSON.stringify(accepted), /gdrive/);

    const rejected = await client.callTool({ name: 'gdrive_get_file', arguments: {} });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /Input validation error/);
  });
});
