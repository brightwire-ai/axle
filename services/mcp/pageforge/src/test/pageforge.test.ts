import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ControlApiClient, scrubText } from '../control-client.js';
import { DrawioClient } from '../drawio-client.js';
import { MAX_FIX_ITERATIONS, RenderFixCap } from '../fix-cap.js';
import { createApp, TOOL_NAMES } from '../server.js';
import { TenantHeader } from '../tenant-header.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUB_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function signGatewayHeaders(
  slug: string,
  requestId: string,
  persona: string | null = null,
  ts = Date.now(),
): Record<string, string> {
  const tsStr = String(ts);
  const payload = persona
    ? `${slug}\n${persona}\n${requestId}\n${tsStr}`
    : `${slug}\n${requestId}\n${tsStr}`;
  const sig = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64url');
  const version = persona ? 'v2' : 'v1';
  const headers: Record<string, string> = {
    'x-axle-tenant': slug,
    'x-axle-request-id': requestId,
    'x-axle-tenant-signature': `${version}.${tsStr}.${sig}`,
  };
  if (persona) headers['x-axle-persona'] = persona;
  return headers;
}

async function startServer(
  app: ReturnType<typeof createApp>['app'],
): Promise<{ server: Server; url: string }> {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function callMcp(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{
  status: number;
  json: {
    result?: {
      isError?: boolean;
      tools?: Array<{ name: string }>;
      content?: Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
    };
    error?: { message?: string };
  };
}> {
  const res = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      ...headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const dataLine = text
      .split(/\r?\n/)
      .find((l) => l.startsWith('data:'))
      ?.slice(5)
      .trim();
    return { status: res.status, json: dataLine ? JSON.parse(dataLine) : {} };
  }
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

function parseToolsYamlNames(filePath: string): string[] {
  const raw = readFileSync(filePath, 'utf8');
  return [...raw.matchAll(/^\s*-\s*name:\s*(\S+)\s*$/gm)].map((m) => m[1] as string);
}

test('tools.yaml lists the exact 14 tools matching server TOOL_NAMES', () => {
  const yamlNames = parseToolsYamlNames(join(process.cwd(), 'tools.yaml'));
  assert.equal(yamlNames.length, 14);
  assert.deepEqual(yamlNames, [...TOOL_NAMES]);
});

test('TenantHeader verifies v1/v2 Ed25519 signatures and refuses mismatches', () => {
  const now = 1_700_000_000_000;
  const verifier = new TenantHeader({ publicKeyPem: PUB_PEM, now: () => now });
  const v1 = signGatewayHeaders('alpha', 'req-1', null, now);
  assert.deepEqual(verifier.resolve(v1), { slug: 'alpha', persona: null, requestId: 'req-1' });

  const v2 = signGatewayHeaders('alpha', 'req-2', 'pageforge', now);
  assert.deepEqual(verifier.resolve(v2), {
    slug: 'alpha',
    persona: 'pageforge',
    requestId: 'req-2',
  });

  // Persona added onto a v1 signature must fail.
  assert.equal(verifier.resolve({ ...v1, 'x-axle-persona': 'pageforge' }), null);
  // Tampered tenant must fail.
  assert.equal(verifier.resolve({ ...v2, 'x-axle-tenant': 'beta' }), null);
  // Expired signature must fail.
  assert.equal(verifier.resolve(signGatewayHeaders('alpha', 'req-3', null, now - 600_000)), null);
});

test('scrubText redacts bearer tokens, JWTs, PEM blocks, and configured secrets', () => {
  const syntheticJwt = [
    Buffer.from('{"alg":"HS256"}').toString('base64url'),
    Buffer.from('{"sub":"12345"}').toString('base64url'),
    Buffer.from('signature').toString('base64url'),
  ].join('.');
  const raw = `failed with Bearer super-secret-tok and ${syntheticJwt} and mysecretvalue123`;
  const cleaned = scrubText(raw, 400, ['mysecretvalue123']);
  assert.ok(!cleaned.includes('super-secret-tok'));
  assert.ok(!cleaned.includes(syntheticJwt));
  assert.ok(!cleaned.includes(syntheticJwt.slice(0, 12)));
  assert.ok(!cleaned.includes('mysecretvalue123'));
  assert.ok(cleaned.includes('[REDACTED]'));
});

test('RenderFixCap enforces 3-iteration cap, resets on pass, and expires via TTL', () => {
  let clock = 1_000_000;
  const cap = new RenderFixCap({
    maxIterations: MAX_FIX_ITERATIONS,
    ttlMs: 10_000,
    now: () => clock,
  });

  assert.equal(cap.check('alpha', 'diagrams:a1').blocked, false);
  assert.equal(cap.recordFailure('alpha', 'diagrams:a1', ['overlap']).iteration, 1);
  assert.equal(cap.recordFailure('alpha', 'diagrams:a1', ['clip']).iteration, 2);
  assert.equal(cap.recordFailure('alpha', 'diagrams:a1', ['overlap', 'tiny_font']).iteration, 3);

  const blocked = cap.check('alpha', 'diagrams:a1');
  assert.equal(blocked.blocked, true);
  if (blocked.blocked) {
    assert.equal(blocked.verdict, 'ESCALATE');
    assert.equal(blocked.iteration, 4);
    assert.equal(blocked.maxIterations, 3);
    assert.deepEqual(blocked.defectCodes, ['overlap', 'tiny_font']);
  }

  // Different tenant or asset is unaffected.
  assert.equal(cap.check('beta', 'diagrams:a1').blocked, false);
  assert.equal(cap.check('alpha', 'diagrams:a2').blocked, false);

  // TTL expiry resets the cap.
  clock += 11_000;
  assert.equal(cap.check('alpha', 'diagrams:a1').blocked, false);

  // Passing render resets consecutive failures.
  cap.recordFailure('alpha', 'diagrams:a1', ['x']);
  cap.recordFailure('alpha', 'diagrams:a1', ['y']);
  assert.equal(cap.recordPass('alpha', 'diagrams:a1').verdict, 'PASS');
  assert.equal(cap.recordFailure('alpha', 'diagrams:a1', ['z']).iteration, 1);
});

test('MCP server exposes 14 tools, rejects invalid auth, forwards Control API token/headers, and scrubs token errors', async () => {
  const secretToken = 'ctrl-tok-alpha-999999';
  const dir = mkdtempSync(join(tmpdir(), 'mcp-pageforge-test-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${secretToken}\n`, 'utf8');

  const seenControl: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
  const controlClient = new ControlApiClient({
    baseUrl: 'http://control-api.internal:8080',
    tokenFile,
    fetchImpl: async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : '';
      seenControl.push({ url, method: init?.method ?? 'GET', headers, body });

      if (url.endsWith('/pageforge/folders')) {
        return new Response(JSON.stringify({ folders: [{ id: 'root', name: 'Root' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/pageforge/assets/move')) {
        return new Response(JSON.stringify({ asset: { id: 'arch-1234', folderId: 'ops-12' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/pageforge/assets')) {
        return new Response(
          JSON.stringify({ error: `boom token=${secretToken} Bearer ${secretToken}` }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/pageforge/resolve-url')) {
        return new Response(
          JSON.stringify({
            kind: 'diagrams',
            id: 'arch-1234',
            path: '/pageforge/diagrams/arch-1234',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/pageforge/diagrams/arch-1234') && init?.method === 'GET') {
        return new Response(
          JSON.stringify({ diagram: { id: 'arch-1234' }, version: 'v1', xml: '<mxfile/>' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/pageforge/mermaid/flow-1234') && init?.method === 'GET') {
        return new Response(
          JSON.stringify({ mermaid: { id: 'flow-1234' }, version: 'm1', source: 'graph LR;A-->B' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/pageforge/diagrams/arch-1234') && init?.method === 'PUT') {
        return new Response(
          JSON.stringify({
            error: 'diagram was modified concurrently',
            code: 'conflict',
            currentRevId: 'r-current',
            savedRevId: 'r-draft',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/pageforge/mermaid/flow-1234') && init?.method === 'PUT') {
        return new Response(
          JSON.stringify({
            mermaid: { id: 'flow-1234' },
            version: 'm2',
            revId: 'r-m2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected route' }), { status: 404 });
    },
  });

  const seenDrawio: Array<{ headers: Headers; body: Record<string, unknown> }> = [];
  const drawioClient = new DrawioClient({
    url: 'http://mcp-drawio.internal:8080/mcp',
    fetchImpl: async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenDrawio.push({ headers, body });
      return new Response(
        'event: message\ndata: ' +
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
          }) +
          '\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });

  const { app } = createApp({ AXLE_TENANT_PUBLIC_KEY: PUB_PEM }, { controlClient, drawioClient });
  const { server, url } = await startServer(app);
  try {
    // Missing auth -> 401.
    const unauth = await callMcp(url, {}, 'tools/list');
    assert.equal(unauth.status, 401);

    // Spoofing x-axle-persona: pageforge with a valid main-signed v2 signature -> 401, no Control API call.
    const countBeforeSpoof = seenControl.length;
    const spoofHeaders = {
      ...signGatewayHeaders('alpha', 'req-spoof', 'main'),
      'x-axle-persona': 'pageforge',
    };
    const spoofed = await callMcp(url, spoofHeaders, 'tools/call', {
      name: 'pageforge_diagram_save',
      arguments: { title: 'Spoofed', xml: '<mxfile/>', allowUnverifiedDraft: true },
    });
    assert.equal(spoofed.status, 401);
    assert.equal(seenControl.length, countBeforeSpoof);

    // Healthz never leaks token.
    const health = await (await fetch(`${url}/healthz`)).text();
    assert.ok(!health.includes(secretToken));

    const gwHeaders = signGatewayHeaders('alpha', 'req-10', 'pageforge');
    const listed = await callMcp(url, gwHeaders, 'tools/list');
    assert.equal(listed.status, 200);
    const names = (listed.json.result?.tools ?? []).map((t) => t.name).sort();
    assert.deepEqual(names, [...TOOL_NAMES].sort());

    // Read folders forwards Authorization, X-Axle-Tenant, X-Axle-Persona, X-Axle-Request-Id.
    const folders = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_list_folders',
      arguments: {},
    });
    assert.equal(folders.json.result?.isError, undefined);
    const req0 = seenControl[0];
    assert.ok(req0);
    assert.equal(req0.headers.get('authorization'), `Bearer ${secretToken}`);
    assert.equal(req0.headers.get('x-axle-tenant'), 'alpha');
    assert.equal(req0.headers.get('x-axle-persona'), 'pageforge');
    assert.equal(req0.headers.get('x-axle-request-id'), 'req-10');

    // Control API error scrubs token strings.
    const errCall = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_list_assets',
      arguments: { kind: 'diagrams' },
    });
    assert.equal(errCall.json.result?.isError, true);
    const errText = errCall.json.result?.content?.[0]?.text ?? '';
    assert.ok(!errText.includes(secretToken));
    assert.ok(errText.includes('[REDACTED]'));

    // Updating existing diagram without expectedVersion fails locally before calling Control API.
    const countBefore = seenControl.length;
    const missingVer = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_diagram_save',
      arguments: { id: 'arch-1234', xml: '<mxfile/>' },
    });
    assert.equal(missingVer.json.result?.isError, true);
    assert.equal(seenControl.length, countBefore);

    // 409 Conflict passes through code, currentRevId, and savedRevId cleanly.
    const conflict = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_diagram_save',
      arguments: {
        id: 'arch-1234',
        xml: '<mxfile/>',
        expectedVersion: 'stale-v1',
        allowUnverifiedDraft: true,
        note: 'color tweak',
      },
    });
    assert.equal(conflict.json.result?.isError, true);
    const conflictBody = JSON.parse(conflict.json.result?.content?.[0]?.text ?? '{}');
    assert.equal(conflictBody.status, 409);
    assert.equal(conflictBody.code, 'conflict');
    assert.equal(conflictBody.currentRevId, 'r-current');
    assert.equal(conflictBody.savedRevId, 'r-draft');

    // Mermaid save update passes through expectedVersion and optional flags.
    const savedMermaid = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_mermaid_save',
      arguments: {
        id: 'flow-1234',
        source: 'graph LR;A-->B',
        expectedVersion: 'm1',
        pngBase64: 'iVBORw0KGgo=',
        note: 'updated',
        folderId: 'root',
        title: 'Flow',
        allowUnverifiedDraft: false,
      },
    });
    assert.equal(savedMermaid.json.result?.isError, undefined);

    // draw.io proxy tools forward the exact raw signed gateway headers (and parse SSE responses).
    await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_drawio_reference',
      arguments: { topic: 'xml-essentials' },
    });
    await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_drawio_search_shapes',
      arguments: { query: 'database', limit: 5 },
    });
    await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_drawio_validate',
      arguments: { xml: '<mxfile/>' },
    });
    assert.equal(seenDrawio.length, 3);
    for (const d of seenDrawio) {
      assert.equal(d.headers.get('x-axle-tenant'), gwHeaders['x-axle-tenant']);
      assert.equal(d.headers.get('x-axle-persona'), gwHeaders['x-axle-persona']);
      assert.equal(d.headers.get('x-axle-request-id'), gwHeaders['x-axle-request-id']);
      assert.equal(d.headers.get('x-axle-tenant-signature'), gwHeaders['x-axle-tenant-signature']);
      assert.equal(d.headers.get('authorization'), null);
    }

    // Remaining read/write tools route cleanly.
    const resolved = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_resolve_url',
      arguments: { url: '/pageforge/diagrams/arch-1234' },
    });
    assert.equal(resolved.json.result?.isError, undefined);
    const readD = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_diagram_read',
      arguments: { id: 'arch-1234' },
    });
    assert.equal(readD.json.result?.isError, undefined);
    const readM = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_mermaid_read',
      arguments: { id: 'flow-1234' },
    });
    assert.equal(readM.json.result?.isError, undefined);
    const moved = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_move_asset',
      arguments: { kind: 'diagrams', id: 'arch-1234', folderId: 'ops-12' },
    });
    assert.equal(moved.json.result?.isError, undefined);
  } finally {
    await closeServer(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('render tools return compact stripped JSON + native PNG image block and escalate on iteration 4', async () => {
  const fakePng =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  let calls = 0;
  let shouldFail = true;

  const controlClient = new ControlApiClient({
    baseUrl: 'http://control-api.internal:8080',
    token: 'unit-test-token',
    fetchImpl: async (input, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.equal(body.includePreview, true);
      assert.equal(body.includeArtifact, false);
      const isMermaid = String(input).endsWith('/render/diagram');
      if (isMermaid && shouldFail) {
        return new Response(JSON.stringify({ error: 'syntax error', code: 'parse_error' }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          summary: { errors: shouldFail ? 1 : 0, warnings: 0 },
          checks: shouldFail
            ? [{ code: 'node_overlap', severity: 'error', ok: false, message: 'A overlaps B' }]
            : [{ code: 'bounds', severity: 'info', ok: true }],
          artifact: { mimeType: 'image/png', bytes: 1234, base64: 'SHOULD_BE_STRIPPED' },
          preview: { mimeType: 'image/png', width: 100, height: 60, base64: fakePng },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const { app } = createApp({ AXLE_TENANT_PUBLIC_KEY: PUB_PEM }, { controlClient });
  const { server, url } = await startServer(app);
  try {
    const gwHeaders = signGatewayHeaders('alpha', 'req-render', 'pageforge');

    for (let i = 1; i <= 3; i += 1) {
      const res = await callMcp(url, gwHeaders, 'tools/call', {
        name: 'pageforge_diagram_render',
        arguments: { xml: '<mxfile/>', assetKey: 'hero-diagram' },
      });
      assert.equal(res.json.result?.isError, undefined);
      const content = res.json.result?.content ?? [];
      assert.equal(content.length, 2);
      const textBlock = content[0];
      const imgBlock = content[1];
      assert.equal(textBlock?.type, 'text');
      assert.ok(!textBlock?.text?.includes(fakePng), 'base64 PNG must not appear in JSON text');
      assert.ok(!textBlock?.text?.includes('SHOULD_BE_STRIPPED'));
      const meta = JSON.parse(textBlock?.text ?? '{}');
      assert.equal(meta.iteration, i);
      assert.equal(meta.maxIterations, 3);
      assert.equal(meta.verdict, 'FIX');
      assert.deepEqual(meta.defectCodes, ['node_overlap']);
      assert.deepEqual(imgBlock, { type: 'image', mimeType: 'image/png', data: fakePng });
    }
    assert.equal(calls, 3);

    // Attempt 4 must block locally without calling Control API.
    const escalated = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_diagram_render',
      arguments: { xml: '<mxfile/>', assetKey: 'hero-diagram' },
    });
    assert.equal(calls, 3);
    assert.equal(escalated.json.result?.isError, true);
    const escMeta = JSON.parse(escalated.json.result?.content?.[0]?.text ?? '{}');
    assert.equal(escMeta.verdict, 'ESCALATE');
    assert.equal(escMeta.iteration, 4);
    assert.equal(escMeta.maxIterations, 3);
    assert.deepEqual(escMeta.defectCodes, ['node_overlap']);

    // Mermaid HTTP 422 counts as a failure, and passing resets the cap.
    const m1 = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_mermaid_render',
      arguments: { source: 'bad', id: 'flow-99' },
    });
    assert.equal(m1.json.result?.isError, true);
    const m1Meta = JSON.parse(m1.json.result?.content?.[0]?.text ?? '{}');
    assert.equal(m1Meta.iteration, 1);
    assert.equal(m1Meta.verdict, 'FIX');
    assert.deepEqual(m1Meta.defectCodes, ['parse_error']);

    shouldFail = false;
    const m2 = await callMcp(url, gwHeaders, 'tools/call', {
      name: 'pageforge_mermaid_render',
      arguments: { source: 'graph LR;A-->B', id: 'flow-99' },
    });
    assert.equal(m2.json.result?.isError, undefined);
    const m2Content = m2.json.result?.content ?? [];
    assert.equal(m2Content.length, 2);
    const m2Meta = JSON.parse(m2Content[0]?.text ?? '{}');
    assert.equal(m2Meta.verdict, 'PASS');
    assert.deepEqual(m2Content[1], { type: 'image', mimeType: 'image/png', data: fakePng });
  } finally {
    await closeServer(server);
  }
});
