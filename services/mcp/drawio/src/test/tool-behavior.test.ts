import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../server.js';

test('drawio tools apply search defaults and reject an out-of-range limit', async () => {
  const mcp = buildMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'tool-behavior-test', version: '1' });
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const accepted = await client.callTool({ name: 'drawio_search_shapes', arguments: {} });
    assert.equal(accepted.isError, undefined);
    assert.match(JSON.stringify(accepted), /\[|\{/);

    const rejected = await client.callTool({
      name: 'drawio_search_shapes',
      arguments: { limit: 0 },
    });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /Input validation error/);
  } finally {
    await client.close();
    await mcp.close();
  }
});
