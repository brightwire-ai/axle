// Image smoke test (build.yaml): the real Chromium, mermaid-cli and fonts, offline. Mints a throwaway Ed25519 key,
// serves the API on loopback with the HTML engine stubbed out (Gotenberg is a separate container), and checks:
// a render works and returns an artifact, a preview and checks; a defect is flagged; a cross-tenant body and a
// wrong audience are refused. Prints "selftest ok".

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { renderMermaid } from '@mermaid-js/mermaid-cli';
import puppeteer from 'puppeteer';
import { createAuditLog } from './audit.js';
import { RenderAuth } from './auth.js';
import { DrawioEngine } from './drawio.js';
import { BrowserHost, MermaidEngine } from './mermaid.js';
import { FairScheduler } from './scheduler.js';
import { createRenderServer } from './server.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(claims) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'EdDSA', typ: 'JWT' });
  const body = b64({
    iss: 'axle-control-api',
    aud: 'axle-render',
    sub: 'tenant:selftest',
    slug: 'selftest',
    caller: 'agent',
    actor: 'selftest',
    iat: now,
    exp: now + 120,
    jti: 'x',
    ...claims,
  });
  return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}

const host = new BrowserHost({
  launch: (o) => puppeteer.launch(o),
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
});
const lines = [];
const server = createRenderServer({
  auth: new RenderAuth({ keys: [publicKey] }),
  scheduler: new FairScheduler({ concurrency: 1 }),
  mermaid: new MermaidEngine({ host, renderMermaid, timeoutMs: 60_000 }),
  drawio: new DrawioEngine({ host, timeoutMs: 60_000 }),
  html: {
    render: async () => {
      throw new Error('html engine not in the smoke test');
    },
  },
  audit: createAuditLog((l) => lines.push(l)),
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const post = (body, tok = token({})) =>
  fetch(`${base}/v1/mermaid`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

try {
  const ok = await post({
    tenant: 'selftest',
    source: 'flowchart LR\n  api[API] -->|calls| db[(Database)]\n  api --> cache[Cache]',
    format: 'png',
    scale: 2,
  });
  const body = await ok.json();
  assert.equal(ok.status, 200, JSON.stringify(body).slice(0, 300));
  assert.equal(body.artifact.mimeType, 'image/png');
  assert.ok(Buffer.from(body.artifact.base64, 'base64').subarray(1, 4).toString() === 'PNG');
  assert.ok(body.preview.width <= 1200 && body.preview.height <= 1200);
  assert.ok(Array.isArray(body.checks));
  assert.equal(body.summary.nodes, 3);

  const svg = await (
    await post({ tenant: 'selftest', source: 'flowchart TD\n  a --> b', format: 'svg' })
  ).json();
  const text = Buffer.from(svg.artifact.base64, 'base64').toString('utf8');
  assert.ok(text.startsWith('<svg') && !/<script/i.test(text));

  const parse = await post({ tenant: 'selftest', source: 'flowchart TD\n  a-->>>b(' });
  assert.equal((await parse.json()).code, 'parse_error');

  const cross = await post({ tenant: 'other-tenant', source: 'flowchart TD\n  a --> b' });
  assert.equal(cross.status, 403);
  assert.equal((await cross.json()).code, 'tenant_mismatch');

  const aud = await post(
    { tenant: 'selftest', source: 'flowchart TD\n  a --> b' },
    token({ aud: 'axle-governed-gateway' }),
  );
  assert.equal(aud.status, 401);

  assert.ok(
    lines.some((l) => l.includes('"render.performed"')) &&
      !lines.some((l) => l.includes('Database')),
    'audit lines carry no content',
  );

  const drawioRes = await fetch(`${base}/v1/drawio`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token({})}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      tenant: 'selftest',
      scale: 2,
      xml: '<mxfile><diagram name="P1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="Client" style="rounded=1;fillColor=#e2e8f0;" vertex="1" parent="1"><mxGeometry x="20" y="20" width="120" height="60" as="geometry"/></mxCell><mxCell id="b" value="Service" style="rounded=1;fillColor=#dbeafe;" vertex="1" parent="1"><mxGeometry x="220" y="20" width="120" height="60" as="geometry"/></mxCell><mxCell id="e1" value="HTTPS" style="edgeStyle=orthogonalEdgeStyle;" edge="1" source="a" target="b" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>',
    }),
  });
  const drawioBody = await drawioRes.json();
  assert.equal(drawioRes.status, 200, JSON.stringify(drawioBody).slice(0, 300));
  assert.equal(drawioBody.artifact.mimeType, 'image/png');
  assert.ok(Buffer.from(drawioBody.artifact.base64, 'base64').subarray(1, 4).toString() === 'PNG');
  assert.equal(drawioBody.summary.status, 'pass');
  assert.equal(drawioBody.summary.errors, 0);
  process.stdout.write('selftest ok\n');
} finally {
  server.close();
  await host.close();
}
