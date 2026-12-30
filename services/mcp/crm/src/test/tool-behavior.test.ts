import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertSupportedSdkVersion, installedSdkVersion } from '../compat-json-schema.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';
import { WriteModePolicy } from '../writemode.js';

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

test('compat shim accepts the installed MCP SDK and rejects another version', () => {
  assert.equal(installedSdkVersion(), '1.32.3');
  assertSupportedSdkVersion('1.32.3');
  assert.throws(() => assertSupportedSdkVersion('1.33.0'), /1\.32\.x/);
});

test('crm tools accept a field map and reject a non-object data value', async () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({}), undefined),
    new WriteModePolicy({}),
  );
  await withClient(mcp, async (client) => {
    const accepted = await client.callTool({
      name: 'crm_create_record',
      arguments: { object: 'people', data: { name: 'Ada' } },
    });
    const acceptedText = JSON.stringify(accepted);
    assert.equal(acceptedText.includes('Input validation error'), false);

    const rejected = await client.callTool({
      name: 'crm_create_record',
      arguments: { object: 'people', data: ['not', 'a', 'map'] },
    });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /Input validation error/);
  });
});
