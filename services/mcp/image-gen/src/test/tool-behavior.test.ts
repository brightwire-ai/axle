import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../server.js';

test('image_generate accepts a prompt and rejects a missing prompt', async () => {
  const mcp = buildMcpServer(
    { slug: 'alpha', persona: 'designer' },
    {},
    { proxyUrl: 'http://proxy:4000', key: 'test-secret', handoffs: {} },
    new Set(),
    async () => {
      throw new Error('upstream must not be called for schema checks');
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'tool-behavior-test', version: '1' });
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const accepted = await client.callTool({
      name: 'image_generate',
      arguments: { prompt: 'a red square' },
    });
    assert.equal(JSON.stringify(accepted).includes('Input validation error'), false);

    const rejected = await client.callTool({ name: 'image_generate', arguments: {} });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /Input validation error/);
  } finally {
    await client.close();
    await mcp.close();
  }
});
