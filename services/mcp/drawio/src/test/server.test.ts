/** HTTP routing, signed identity, fail-closed tool errors, and input validation for mcp-drawio. */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp, TOOL_NAMES } from '../server.js';

const VALID_XML =
  '<mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="Client" style="rounded=1;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="120" height="60" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>';

function keys() {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKey: pair.privateKey,
    pem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function signedHeaders(
  privateKey: ReturnType<typeof keys>['privateKey'],
  tenant: string,
  requestId: string,
  persona?: string,
) {
  const now = Date.now();
  const payload = persona
    ? `${tenant}\n${persona}\n${requestId}\n${now}`
    : `${tenant}\n${requestId}\n${now}`;
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64url');
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-axle-tenant': tenant,
    'x-axle-request-id': requestId,
    'x-axle-tenant-signature': `${persona ? 'v2' : 'v1'}.${now}.${signature}`,
    ...(persona ? { 'x-axle-persona': persona } : {}),
  };
}

function mcpPayload(text: string): {
  result?: { content?: { text?: string }[]; isError?: boolean };
  error?: unknown;
} {
  const data = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .join('');
  return JSON.parse(data || text) as {
    result?: { content?: { text?: string }[]; isError?: boolean };
    error?: unknown;
  };
}

async function withServer(
  env: NodeJS.ProcessEnv,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const { app } = createApp(env);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  try {
    await fn(address.port);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test('createApp refuses to start without a gateway public key', () => {
  assert.throws(() => createApp({}), /AXLE_TENANT_PUBLIC_KEY is required/);
});

test('GET /healthz is unauthenticated; /mcp accepts only signed POST', async () => {
  const { privateKey, pem } = keys();
  await withServer(
    { AXLE_TENANT_PUBLIC_KEY: pem, DRAWIO_ICON_SERVICE_URL: 'off' },
    async (port) => {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true, service: 'mcp-drawio', offline: true });

      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      const unsigned = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-axle-tenant': 'alpha',
        },
        body,
      });
      assert.equal(unsigned.status, 401);
      assert.deepEqual(await unsigned.json(), { error: 'Invalid gateway identity' });

      const swapped = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { ...signedHeaders(privateKey, 'alpha', 'route-1'), 'x-axle-tenant': 'beta' },
        body,
      });
      assert.equal(swapped.status, 401);

      const listed = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: signedHeaders(privateKey, 'alpha', 'route-2'),
        body,
      });
      assert.equal(listed.status, 200);
      const listedText = await listed.text();
      for (const name of TOOL_NAMES) assert.ok(listedText.includes(`"${name}"`), name);

      assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`)).status, 405);
      assert.equal((await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'DELETE' })).status, 405);
      assert.equal((await fetch(`http://127.0.0.1:${port}/missing`)).status, 404);
    },
  );
});

test('public key file is accepted and a signed tool call stays bound to that identity', async () => {
  const { privateKey, pem } = keys();
  const dir = mkdtempSync(join(tmpdir(), 'drawio-key-'));
  const keyFile = join(dir, 'tenant.pub');
  writeFileSync(keyFile, pem);
  try {
    await withServer({ AXLE_TENANT_PUBLIC_KEY_FILE: keyFile }, async (port) => {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      assert.equal(((await health.json()) as { offline: boolean }).offline, false);

      const call = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: signedHeaders(privateKey, 'alpha', 'call-1', 'writer'),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'drawio_get_reference', arguments: { topic: 'xml-essentials' } },
        }),
      });
      assert.equal(call.status, 200);
      const payload = mcpPayload(await call.text());
      const text = payload.result?.content?.[0]?.text ?? '';
      assert.match(text, /mxGraphModel|XML rules/i);
      assert.equal(payload.result?.isError, undefined);
      assert.doesNotMatch(JSON.stringify(payload), /AXLE_TENANT_PUBLIC_KEY|BEGIN PUBLIC KEY/);

      const defaults = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: signedHeaders(privateKey, 'alpha', 'call-2', 'writer'),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'drawio_get_reference', arguments: {} },
        }),
      });
      assert.match(
        mcpPayload(await defaults.text()).result?.content?.[0]?.text ?? '',
        /XML rules/i,
      );

      const xmlRef = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: signedHeaders(privateKey, 'alpha', 'call-3', 'writer'),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'drawio_get_reference', arguments: { topic: 'xml-reference' } },
        }),
      });
      assert.ok((mcpPayload(await xmlRef.text()).result?.content?.[0]?.text ?? '').length > 100);

      const search = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: signedHeaders(privateKey, 'alpha', 'call-4', 'writer'),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: { name: 'drawio_search_shapes', arguments: { query: 'database', limit: 3 } },
        }),
      });
      const hits = JSON.parse(
        mcpPayload(await search.text()).result?.content?.[0]?.text ?? '[]',
      ) as {
        style: string;
      }[];
      assert.ok(hits.length >= 1);
      assert.ok(hits[0]?.style.includes('cylinder'));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tool input validation rejects unknown topics, oversized queries, and empty XML', async () => {
  const { privateKey, pem } = keys();
  await withServer({ AXLE_TENANT_PUBLIC_KEY: pem }, async (port) => {
    const post = (id: number, name: string, args: Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: signedHeaders(privateKey, 'alpha', `validate-${id}`),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });

    const rejected = async (id: number, name: string, args: Record<string, unknown>) => {
      const payload = mcpPayload(await (await post(id, name, args)).text());
      assert.ok(payload.error || payload.result?.isError, JSON.stringify(payload));
      return payload;
    };

    const badTopic = await rejected(3, 'drawio_get_reference', { topic: 'not-a-topic' });
    assert.doesNotMatch(JSON.stringify(badTopic), /xml-essentials\.md/);
    await rejected(4, 'drawio_search_shapes', { query: 'x'.repeat(121), limit: 8 });
    await rejected(5, 'drawio_search_shapes', { query: 'database', limit: 0 });
    await rejected(6, 'drawio_validate_and_repair', { xml: '' });
    await rejected(7, 'drawio_validate_and_repair', {});
  });
});

test('unsafe or malformed XML fails closed through the tool without succeeding', async () => {
  const { privateKey, pem } = keys();
  await withServer({ AXLE_TENANT_PUBLIC_KEY: pem }, async (port) => {
    const post = (id: number, xml: string) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: signedHeaders(privateKey, 'alpha', `xml-${id}`),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'drawio_validate_and_repair', arguments: { xml } },
        }),
      });

    const ok = mcpPayload(await (await post(8, VALID_XML)).text());
    assert.equal(ok.result?.isError, false);
    assert.equal(JSON.parse(ok.result?.content?.[0]?.text ?? '{}').ok, true);

    const dtd = mcpPayload(
      await (await post(9, '<!DOCTYPE foo [<!ENTITY x "y">]><mxfile/>')).text(),
    );
    assert.equal(dtd.result?.isError, true);
    assert.match(dtd.result?.content?.[0]?.text ?? '', /DTD|ENTITY/i);

    const broken = mcpPayload(await (await post(10, '<mxfile><diagram></mxfile>')).text());
    assert.equal(broken.result?.isError, true);
    const brokenBody = broken.result?.content?.[0]?.text ?? '';
    assert.ok(brokenBody.length > 0);
    assert.doesNotMatch(brokenBody, /BEGIN PUBLIC KEY|AXLE_TENANT_PUBLIC_KEY/);
  });
});
