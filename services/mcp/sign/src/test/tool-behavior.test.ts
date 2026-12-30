import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildMcpServer } from '../server.js';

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

test('sign tools accept list defaults and reject an invalid recipient email', async () => {
  const mcp = buildMcpServer(
    () =>
      ({
        call: async () => ({ ok: true }),
      }) as never,
  );
  await withClient(mcp, async (client) => {
    const accepted = await client.callTool({ name: 'sign_list_documents', arguments: {} });
    assert.equal(accepted.isError, undefined);
    assert.match(JSON.stringify(accepted), /ok/);

    const rejected = await client.callTool({
      name: 'sign_add_recipient',
      arguments: {
        documentId: 42,
        recipient: { email: 'not-an-email', name: 'Signer', role: 'SIGNER' },
        confirmed: true,
      },
    });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected), /Input validation error/);
  });
});
