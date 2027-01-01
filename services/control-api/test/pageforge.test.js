import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { actorOf, createAuthenticator, mcpPageforgeRouteScope, sha256Hex } from '../src/auth.js';
import { parseObjectUrl } from '../src/cloud/objects/url.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { MAX_EXPORT_BYTES, PageforgeService } from '../src/pageforge.js';

const XML_A =
  '<mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="SecretNode" vertex="1" parent="1"><mxGeometry x="10" y="10" width="80" height="40" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>';
const XML_B = XML_A.replace('SecretNode', 'UpdatedNode');
const XML_C = XML_A.replace('SecretNode', 'CompetingNode');

class MemoryObjects {
  constructor() {
    this.seq = 1;
    this.items = new Map();
  }
  async put(url, body, opts = {}) {
    const existing = this.items.get(url);
    if (opts.ifNoneMatch && existing) {
      const err = new Error('BlobAlreadyExists');
      err.status = 409;
      err.code = 'BlobAlreadyExists';
      throw err;
    }
    if (opts.ifMatch !== undefined && existing?.version !== String(opts.ifMatch)) {
      const err = new Error('PreconditionFailed');
      err.status = 412;
      throw err;
    }
    const version = String(this.seq++);
    const data = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(String(body));
    this.items.set(url, { data, version, contentType: opts.contentType || '' });
    return { url, version };
  }
  async get(url) {
    const hit = this.items.get(url);
    return hit ? { data: hit.data, contentType: hit.contentType, size: hit.data.length } : null;
  }
  async head(url) {
    const hit = this.items.get(url);
    return hit
      ? { size: hit.data.length, contentType: hit.contentType, version: hit.version }
      : null;
  }
  async list(prefixUrl) {
    const out = [];
    for (const [url, v] of this.items.entries()) {
      if (url.startsWith(prefixUrl)) {
        out.push({
          url,
          key: url.slice(prefixUrl.length),
          size: v.data.length,
          version: v.version,
        });
      }
    }
    return out;
  }
}

test('PageforgeService creates, moves with stable URL, resolves URL, handles 409 race, and audits content-free', async () => {
  const objects = new MemoryObjects();
  const events = [];
  const svc = new PageforgeService({
    objects,
    bucketTemplate: 'az://stexample/{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
    audit: { append: async (ev) => events.push(ev) },
  });

  const { folder } = await svc.createFolder('acme', { name: 'Marketing' }, 'tenant:acme/pageforge');
  const created = await svc.createDiagram(
    'acme',
    { title: 'Reference Arch', xml: XML_A, folderId: 'root' },
    'tenant:acme/pageforge',
  );
  assert.equal(
    created.diagram.url,
    `https://acme-pulse.example.com/pageforge/diagrams/${created.diagram.id}`,
  );

  const moved = await svc.moveAsset(
    'acme',
    { kind: 'diagrams', id: created.diagram.id, folderId: folder.id },
    'tenant:acme/pageforge',
  );
  assert.equal(moved.asset.folderId, folder.id);
  assert.equal(moved.asset.url, created.diagram.url);

  const resolved = svc.resolveUrl('acme', created.diagram.url);
  assert.deepEqual(resolved, {
    kind: 'diagrams',
    id: created.diagram.id,
    path: `/pageforge/diagrams/${created.diagram.id}`,
    url: created.diagram.url,
  });
  assert.throws(
    () =>
      svc.resolveUrl(
        'acme',
        `https://globex-pulse.example.com/pageforge/diagrams/${created.diagram.id}`,
      ),
    (e) => e.status === 403,
  );

  // Concurrent save race against the latest version after move: 1 winner, 1 recoverable 409 preserving draft blob.
  const latest = await svc.getDiagram('acme', created.diagram.id);
  const auditBefore = events.length;
  const results = await Promise.allSettled([
    svc.saveDiagram(
      'acme',
      created.diagram.id,
      { xml: XML_B, expectedVersion: latest.version },
      'tab1',
    ),
    svc.saveDiagram(
      'acme',
      created.diagram.id,
      { xml: XML_C, expectedVersion: latest.version },
      'tab2',
    ),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const loser = results.find((r) => r.status === 'rejected');
  assert.equal(loser.reason.status, 409);
  const savedRevId = loser.reason.details.savedRevId;
  assert.ok(
    objects.items.has(
      `az://stexample/acme-docs/pageforge/diagrams/${created.diagram.id}/revisions/${savedRevId}.drawio`,
    ),
  );
  assert.equal(events.length, auditBefore + 1, 'only the winning write emits an audit row');
  assert.doesNotMatch(JSON.stringify(events), /SecretNode|UpdatedNode|CompetingNode|mxGraphModel/);

  // DTD/XXE refused
  await assert.rejects(
    () => svc.createDiagram('acme', { title: 'Bad', xml: '<!DOCTYPE x><mxfile/>' }, 'a'),
    (e) => e.status === 400,
  );
});

test('PageforgeService normalizes bare GCS bucket templates and trailing-slash object URLs', async () => {
  const listPrefixes = [];
  const headCalls = [];
  const putCalls = [];
  const getCalls = [];
  const base = new MemoryObjects();
  const strictObjects = {
    async put(url, body, opts) {
      parseObjectUrl(url);
      putCalls.push(url);
      return base.put(url, body, opts);
    },
    async get(url) {
      parseObjectUrl(url);
      getCalls.push(url);
      return base.get(url);
    },
    async head(url) {
      parseObjectUrl(url);
      headCalls.push(url);
      return base.head(url);
    },
    async list(prefixUrl, opts) {
      parseObjectUrl(prefixUrl);
      listPrefixes.push(prefixUrl);
      return base.list(prefixUrl, opts);
    },
  };

  const svc = new PageforgeService({
    objects: strictObjects,
    bucketTemplate: 'proj-{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
  });

  const mmdSource = 'flowchart LR\nA-->B';
  assert.deepEqual(await svc.getFolders('acme'), { folders: [], version: '' });
  const { folder } = await svc.createFolder('acme', { name: 'Arch' }, 'actor');
  const createdDiag = await svc.createDiagram(
    'acme',
    { title: 'Bare Bucket Diagram', xml: XML_A, folderId: 'root' },
    'actor',
  );
  const createdMmd = await svc.createMermaid(
    'acme',
    { title: 'Bare Bucket Flow', source: mmdSource, folderId: 'root' },
    'actor',
  );
  const gotDiag = await svc.getDiagram('acme', createdDiag.diagram.id);
  const gotMmd = await svc.getMermaid('acme', createdMmd.mermaid.id);
  assert.equal(gotDiag.xml, XML_A);
  assert.equal(gotMmd.source, mmdSource);
  await svc.moveAsset(
    'acme',
    { kind: 'diagrams', id: createdDiag.diagram.id, folderId: folder.id },
    'actor',
  );
  const listed = await svc.listAssets('acme');
  assert.equal(listed.assets.length, 2);
  for (const url of [...putCalls, ...getCalls, ...headCalls]) {
    assert.ok(url.startsWith('gs://proj-acme-docs/pageforge/'), `unexpected url: ${url}`);
  }
  assert.deepEqual(listPrefixes, [
    'gs://proj-acme-docs/pageforge/diagrams/',
    'gs://proj-acme-docs/pageforge/mermaid/',
  ]);
  const acmePtr = `gs://proj-acme-docs/pageforge/diagrams/${createdDiag.diagram.id}/current.json`;
  assert.ok(
    headCalls.includes('gs://proj-acme-docs/pageforge/folders/index.json'),
    'expected head() on folders/index.json',
  );
  assert.ok(headCalls.includes(acmePtr), 'expected head() on diagram current.json');
  assert.ok(getCalls.includes(acmePtr), 'expected get() on diagram current.json');

  putCalls.length = 0;
  getCalls.length = 0;
  headCalls.length = 0;
  listPrefixes.length = 0;
  const gsSvc = new PageforgeService({
    objects: strictObjects,
    bucketTemplate: 'gs://proj-{slug}-docs/',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
  });
  const gsFolder = await gsSvc.createFolder('globex', { name: 'Ops' }, 'actor');
  const gsDiag = await gsSvc.createDiagram(
    'globex',
    { title: 'Trailing Slash Diagram', xml: XML_A, folderId: gsFolder.folder.id },
    'actor',
  );
  const gotGsDiag = await gsSvc.getDiagram('globex', gsDiag.diagram.id);
  assert.equal(gotGsDiag.xml, XML_A);
  const gsListed = await gsSvc.listAssets('globex');
  assert.equal(gsListed.assets.length, 1);
  for (const url of [...putCalls, ...getCalls, ...headCalls]) {
    assert.ok(url.startsWith('gs://proj-globex-docs/pageforge/'), `unexpected url: ${url}`);
  }
  assert.deepEqual(listPrefixes, [
    'gs://proj-globex-docs/pageforge/diagrams/',
    'gs://proj-globex-docs/pageforge/mermaid/',
  ]);
  const globexPtr = `gs://proj-globex-docs/pageforge/diagrams/${gsDiag.diagram.id}/current.json`;
  assert.ok(
    headCalls.includes('gs://proj-globex-docs/pageforge/folders/index.json'),
    'expected head() on trailing-slash folders/index.json',
  );
  assert.ok(headCalls.includes(globexPtr), 'expected head() on trailing-slash current.json');
  assert.ok(getCalls.includes(globexPtr), 'expected get() on trailing-slash current.json');
});

test('PageforgeService auto-renders Mermaid SVG and PNG when callers omit media', async () => {
  const objects = new MemoryObjects();
  let renderCalls = 0;
  const fakeRenders = {
    enabled: true,
    async diagram(slug, body) {
      renderCalls += 1;
      assert.equal(slug, 'acme');
      assert.equal(body.format, 'svg');
      assert.equal(body.scale, 2);
      return {
        artifact: {
          mimeType: 'image/svg+xml',
          base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64'),
        },
        preview: {
          mimeType: 'image/png',
          base64: Buffer.from('PNGDATA').toString('base64'),
        },
      };
    },
  };
  const svc = new PageforgeService({
    objects,
    bucketTemplate: 'gs://proj-{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
    renders: fakeRenders,
  });

  const created = await svc.createMermaid(
    'acme',
    { title: 'Auto Media', source: 'flowchart LR\nA-->B', folderId: 'root' },
    'actor',
  );
  assert.equal(renderCalls, 1);
  assert.equal(created.mermaid.revisions[0].hasSvg, true);
  assert.equal(created.mermaid.revisions[0].hasPng, true);
  const base = `gs://proj-acme-docs/pageforge/mermaid/${created.mermaid.id}/revisions`;
  const svgKey = `${base}/${created.revId}.svg`;
  const pngKey = `${base}/${created.revId}.png`;
  assert.equal(
    objects.items.get(svgKey).data.toString(),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  assert.equal(objects.items.get(pngKey).data.toString(), 'PNGDATA');

  const updated = await svc.saveMermaid(
    'acme',
    created.mermaid.id,
    { source: 'flowchart LR\nA-->C', expectedVersion: created.version },
    'actor',
  );
  assert.equal(renderCalls, 2);
  assert.equal(updated.mermaid.revisions[0].hasSvg, true);
  assert.equal(updated.mermaid.revisions[0].hasPng, true);
});

test('PageforgeService Mermaid save is resilient and skips render when PNG supplied', async () => {
  const objects = new MemoryObjects();
  let renderCalls = 0;
  const svc = new PageforgeService({
    objects,
    bucketTemplate: 'gs://proj-{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
    renders: {
      enabled: true,
      async diagram() {
        renderCalls += 1;
        throw new Error('render unavailable');
      },
    },
  });

  const fallback = await svc.createMermaid(
    'acme',
    { title: 'Fallback', source: 'flowchart LR\nA-->B', folderId: 'root' },
    'actor',
  );
  assert.equal(renderCalls, 1);
  assert.equal(fallback.mermaid.revisions[0].hasPng, undefined);

  const explicit = await svc.createMermaid(
    'acme',
    {
      title: 'Explicit',
      source: 'flowchart LR\nA-->B',
      folderId: 'root',
      pngBase64: Buffer.from('CUSTOM').toString('base64'),
    },
    'actor',
  );
  assert.equal(renderCalls, 1);
  assert.equal(explicit.mermaid.revisions[0].hasPng, true);
});

test('app registers POST save aliases for pageforge diagrams and mermaid with atomic 409 semantics', async () => {
  const { readFileSync } = await import('node:fs');
  const appSrc = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /r\.add\(\s*'POST',\s*'\/api\/tenants\/:slug\/pageforge\/diagrams\/:id'/);
  assert.match(appSrc, /r\.add\(\s*'POST',\s*'\/api\/tenants\/:slug\/pageforge\/mermaid\/:id'/);
});

const HUB_TOKEN = 'H'.repeat(48);
const GATEWAY_AUDIT_TOKEN = 'G'.repeat(48);
const MCP_GITHUB_TOKEN = 'R'.repeat(48);
const MCP_PLANKA_TOKEN = 'P'.repeat(48);
const MCP_PAGEFORGE_TOKEN = 'F'.repeat(48);
const TENANT_ALPHA_TOKEN = `axt_alpha_${'a'.repeat(43)}`;

function baseConfigEnv(overrides = {}) {
  return {
    HUB_TOKEN,
    DB_HOST: 'db.internal',
    DB_PASSWORD: 'test-password',
    ...overrides,
  };
}

test('mcpPageforgeRouteScope strictly allows tenant pageforge and drawio/diagram render routes', () => {
  assert.deepEqual(mcpPageforgeRouteScope('/api/tenants/alpha/pageforge'), {
    scope: 'pageforge',
    slug: 'alpha',
  });
  assert.deepEqual(mcpPageforgeRouteScope('/api/tenants/alpha/pageforge/diagrams/abc-123/export'), {
    scope: 'pageforge',
    slug: 'alpha',
  });
  assert.deepEqual(mcpPageforgeRouteScope('/api/tenants/alpha/pageforge/folders'), {
    scope: 'pageforge',
    slug: 'alpha',
  });
  assert.deepEqual(mcpPageforgeRouteScope('/api/tenants/alpha/render/drawio'), {
    scope: 'render',
    slug: 'alpha',
    kind: 'drawio',
  });
  assert.deepEqual(mcpPageforgeRouteScope('/api/tenants/alpha/render/diagram/'), {
    scope: 'render',
    slug: 'alpha',
    kind: 'diagram',
  });

  // Denied routes fail closed with null.
  for (const denied of [
    '/api/tenants/alpha/render/html',
    '/api/tenants/alpha/pageforgefoo',
    '/api/tenants/alpha/pageforge/../directives',
    '/api/tenants/alpha/directives',
    '/api/tenants/alpha/specialists',
    '/api/repos',
    '/api/tenants',
    '/api/tenants/%E0%A4%A/pageforge/folders',
  ]) {
    assert.equal(mcpPageforgeRouteScope(denied), null, `must deny ${denied}`);
  }
});

test('loadConfig validates MCP_PAGEFORGE_TOKEN and MCP_PAGEFORGE_TOKEN_FILE fail-closed', () => {
  assert.equal(loadConfig(baseConfigEnv()).mcpPageforgeToken, '');
  assert.equal(
    loadConfig(baseConfigEnv({ MCP_PAGEFORGE_TOKEN: MCP_PAGEFORGE_TOKEN })).mcpPageforgeToken,
    MCP_PAGEFORGE_TOKEN,
  );

  const dir = mkdtempSync(join(tmpdir(), 'pf-tok-'));
  try {
    const tokenFile = join(dir, 'mcp-pageforge-token');
    writeFileSync(tokenFile, `${MCP_PAGEFORGE_TOKEN}\n`, 'utf8');
    assert.equal(
      loadConfig(baseConfigEnv({ MCP_PAGEFORGE_TOKEN_FILE: tokenFile })).mcpPageforgeToken,
      MCP_PAGEFORGE_TOKEN,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Short, reserved prefix, and reused credentials must fail startup config validation.
  assert.throws(() => loadConfig(baseConfigEnv({ MCP_PAGEFORGE_TOKEN: 'short' })), ConfigError);
  assert.throws(
    () => loadConfig(baseConfigEnv({ MCP_PAGEFORGE_TOKEN: `axh_main_${'z'.repeat(40)}` })),
    ConfigError,
  );
  assert.throws(() => loadConfig(baseConfigEnv({ MCP_PAGEFORGE_TOKEN: HUB_TOKEN })), ConfigError);
  assert.throws(
    () =>
      loadConfig(
        baseConfigEnv({
          GATEWAY_AUDIT_TOKEN,
          MCP_PAGEFORGE_TOKEN: GATEWAY_AUDIT_TOKEN,
        }),
      ),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig(
        baseConfigEnv({
          MCP_GITHUB_TOKEN,
          MCP_PAGEFORGE_TOKEN: MCP_GITHUB_TOKEN,
        }),
      ),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig(
        baseConfigEnv({
          MCP_PLANKA_TOKEN,
          MCP_PAGEFORGE_TOKEN: MCP_PLANKA_TOKEN,
        }),
      ),
    ConfigError,
  );
});

test('actorOf formats mcp-pageforge principals with and without persona', () => {
  assert.equal(
    actorOf({ kind: 'mcp-pageforge', slug: 'alpha', persona: '' }),
    'mcp-pageforge:alpha',
  );
  assert.equal(
    actorOf({ kind: 'mcp-pageforge', slug: 'alpha', persona: 'pageforge' }),
    'mcp-pageforge:alpha/pageforge',
  );
});

test('PageforgeService.exportAsset serves cached PNG/SVG, renders on demand with race tolerance, enforces 2 MiB cap, and 404s when missing without renderer', async () => {
  const objects = new MemoryObjects();
  let drawioCalls = 0;
  let mermaidCalls = 0;
  const fakePng = Buffer.from('FAKEPNG2X');
  const fakeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>ok</text></svg>');
  const fakeRenders = {
    enabled: true,
    async drawio(slug, body) {
      drawioCalls += 1;
      assert.equal(slug, 'alpha');
      if (body.format === 'svg') {
        return { artifact: { mimeType: 'image/svg+xml', base64: fakeSvg.toString('base64') } };
      }
      assert.equal(body.format, 'png');
      return { artifact: { mimeType: 'image/png', base64: fakePng.toString('base64') } };
    },
    async diagram(slug, body) {
      mermaidCalls += 1;
      assert.equal(slug, 'alpha');
      if (body.format === 'svg') {
        return { artifact: { mimeType: 'image/svg+xml', base64: fakeSvg.toString('base64') } };
      }
      return { artifact: { mimeType: 'image/png', base64: fakePng.toString('base64') } };
    },
  };

  const svcNoRender = new PageforgeService({
    objects,
    bucketTemplate: 'gs://proj-{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
  });
  const diag = await svcNoRender.createDiagram(
    'alpha',
    { title: 'Human Edited', xml: XML_A, folderId: 'root' },
    'human:pulse',
  );
  // Missing cached PNG and no render service -> 404.
  await assert.rejects(
    () => svcNoRender.exportAsset('alpha', 'diagrams', diag.diagram.id, { format: 'png' }),
    (e) => e.status === 404 && /render/i.test(e.message),
  );

  // Validation errors.
  await assert.rejects(
    () => svcNoRender.exportAsset('alpha', 'other', diag.diagram.id, { format: 'png' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => svcNoRender.exportAsset('alpha', 'diagrams', diag.diagram.id, { format: 'gif' }),
    (e) => e.status === 400,
  );

  // With renderer: renders on demand, caches under revisions/<revId>.png, second call hits cache.
  const svc = new PageforgeService({
    objects,
    bucketTemplate: 'gs://proj-{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
    renders: fakeRenders,
  });
  const firstExport = await svc.exportAsset('alpha', 'diagrams', diag.diagram.id, {
    format: 'png',
    actor: 'mcp-pageforge:alpha/main',
  });
  assert.equal(drawioCalls, 1);
  assert.deepEqual(firstExport, {
    kind: 'diagrams',
    id: diag.diagram.id,
    revId: diag.revId,
    format: 'png',
    contentType: 'image/png',
    bytes: fakePng.length,
    canonicalUrl: `https://alpha-pulse.example.com/pageforge/diagrams/${diag.diagram.id}`,
    path: `/pageforge/diagrams/${diag.diagram.id}`,
    dataBase64: fakePng.toString('base64'),
  });
  const cachedExport = await svc.exportAsset('alpha', 'diagrams', diag.diagram.id, {
    format: 'png',
  });
  assert.equal(drawioCalls, 1, 'second export should read cached PNG');
  assert.equal(cachedExport.dataBase64, fakePng.toString('base64'));

  // Diagrams also export SVG on demand and cache it.
  const diagSvgExport = await svc.exportAsset('alpha', 'diagrams', diag.diagram.id, {
    format: 'svg',
  });
  assert.equal(drawioCalls, 2);
  assert.equal(diagSvgExport.contentType, 'image/svg+xml');
  assert.equal(diagSvgExport.dataBase64, fakeSvg.toString('base64'));
  const diagSvgCached = await svc.exportAsset('alpha', 'diagrams', diag.diagram.id, {
    format: 'svg',
  });
  assert.equal(drawioCalls, 2, 'second diagram SVG export should read cached SVG');
  assert.equal(diagSvgCached.dataBase64, fakeSvg.toString('base64'));

  // Mermaid created without renderer -> export renders SVG and PNG on demand and caches both.
  const mmd = await svcNoRender.createMermaid(
    'alpha',
    { title: 'Flow', source: 'flowchart LR\nA-->B', folderId: 'root' },
    'human:pulse',
  );
  const svgExport = await svc.exportAsset('alpha', 'mermaid', mmd.mermaid.id, { format: 'svg' });
  assert.equal(mermaidCalls, 1);
  assert.equal(svgExport.contentType, 'image/svg+xml');
  assert.equal(svgExport.dataBase64, fakeSvg.toString('base64'));
  const pngExport = await svc.exportAsset('alpha', 'mermaid', mmd.mermaid.id, { format: 'png' });
  assert.equal(mermaidCalls, 2);
  assert.equal(pngExport.contentType, 'image/png');
  assert.equal(pngExport.dataBase64, fakePng.toString('base64'));

  // Concurrent 409/412 when caching on-demand render is tolerated cleanly.
  const raceDiag = await svcNoRender.createDiagram(
    'alpha',
    { title: 'Race', xml: XML_A, folderId: 'root' },
    'human:pulse',
  );
  const raceObjects = {
    get: (u) => objects.get(u),
    head: (u) => objects.head(u),
    list: (u, o) => objects.list(u, o),
    async put() {
      const err = new Error('PreconditionFailed');
      err.status = 412;
      throw err;
    },
  };
  const raceSvc = new PageforgeService({
    objects: raceObjects,
    bucketTemplate: 'gs://proj-{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
    renders: fakeRenders,
  });
  const raced = await raceSvc.exportAsset('alpha', 'diagrams', raceDiag.diagram.id, {
    format: 'png',
  });
  assert.equal(raced.dataBase64, fakePng.toString('base64'));

  // 2 MiB cap enforced on cached blobs.
  const bigBuf = Buffer.alloc(MAX_EXPORT_BYTES + 1, 0x41);
  const bigDiag = await svcNoRender.createDiagram(
    'alpha',
    {
      title: 'Huge',
      xml: XML_A,
      folderId: 'root',
      pngBase64: bigBuf.toString('base64'),
    },
    'human:pulse',
  );
  await assert.rejects(
    () => svc.exportAsset('alpha', 'diagrams', bigDiag.diagram.id, { format: 'png' }),
    (e) => e.status === 413,
  );

  // 2 MiB cap enforced on rendered blobs too.
  const bigRenderSvc = new PageforgeService({
    objects,
    bucketTemplate: 'gs://proj-{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
    renders: {
      enabled: true,
      async drawio() {
        return { artifact: { mimeType: 'image/png', base64: bigBuf.toString('base64') } };
      },
    },
  });
  const bigRenderDiag = await svcNoRender.createDiagram(
    'alpha',
    { title: 'Huge Render', xml: XML_A, folderId: 'root' },
    'human:pulse',
  );
  await assert.rejects(
    () =>
      bigRenderSvc.exportAsset('alpha', 'diagrams', bigRenderDiag.diagram.id, { format: 'png' }),
    (e) => e.status === 413,
  );
});

async function startPageforgeHttpHarness({
  specialistRows = [],
  withSpecialists = true,
  renderTenants = ['alpha'],
  renderDailyCap = 0,
} = {}) {
  const objects = new MemoryObjects();
  const events = [];
  const fakePng = Buffer.from('HTTPPNG');
  const fakeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
  const renders = {
    enabled: true,
    async drawio(slug, body) {
      const isSvg = body?.format === 'svg';
      return {
        summary: { ok: true, slug, format: body?.format || 'png' },
        artifact: {
          mimeType: isSvg ? 'image/svg+xml' : 'image/png',
          base64: (isSvg ? fakeSvg : fakePng).toString('base64'),
        },
      };
    },
    async diagram(slug, body) {
      const isSvg = body?.format === 'svg';
      return {
        summary: { ok: true, slug, format: body?.format || 'svg' },
        artifact: {
          mimeType: isSvg ? 'image/svg+xml' : 'image/png',
          base64: (isSvg ? fakeSvg : fakePng).toString('base64'),
        },
      };
    },
  };
  const pageforge = new PageforgeService({
    objects,
    bucketTemplate: 'gs://proj-{slug}-docs',
    pulseUrlTemplate: 'https://{slug}-pulse.example.com',
    renders,
    audit: { append: async (ev) => events.push(ev) },
  });
  let rows = specialistRows;
  const specialists = withSpecialists
    ? {
        repo: {
          list: async (slug) => (slug === 'alpha' ? rows : []),
        },
      }
    : null;
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    mcpPageforgeToken: MCP_PAGEFORGE_TOKEN,
    lookupTenantToken: async (hash) => {
      if (hash === sha256Hex(TENANT_ALPHA_TOKEN)) {
        return { id: 'tok-alpha', slug: 'alpha', kind: 'tenant', scopes: [] };
      }
      return null;
    },
  });
  const router = buildRouter({
    pool: { query: async () => ({ rows: [] }) },
    audit: { append: async (ev) => events.push(ev) },
    tenants: {
      mustExist: async (slug) => {
        if (slug !== 'alpha' && slug !== 'beta') {
          const err = new Error('tenant not found');
          err.status = 404;
          throw err;
        }
        return { slug };
      },
    },
    pageforge,
    renders,
    renderTenants,
    renderDailyCap,
    specialists,
  });
  const server = http.createServer(createHandler({ router, authenticator }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    events,
    fakePng,
    fakeSvg,
    setSpecialists: (next) => {
      rows = next;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

test('mcp-pageforge principal auth confinement, tenant binding, persona validation, and render access', async () => {
  const h = await startPageforgeHttpHarness();
  try {
    // 1. Confined away from unrelated routes and render/html.
    for (const [method, path] of [
      ['GET', '/api/tenants'],
      ['GET', '/api/tenants/alpha/directives'],
      ['POST', '/api/tenants/alpha/render/html'],
      ['GET', '/api/tenants/alpha/render/drawio'],
    ]) {
      const res = await fetch(`${h.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${MCP_PAGEFORGE_TOKEN}`,
          'x-axle-tenant': 'alpha',
          'x-axle-persona': 'pageforge',
          'content-type': 'application/json',
        },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      assert.equal(res.status, 403, `mcp-pageforge must be refused on ${method} ${path}`);
    }

    // 2. Tenant header mismatch -> 403.
    const mismatch = await fetch(`${h.base}/api/tenants/beta/pageforge/folders`, {
      headers: {
        authorization: `Bearer ${MCP_PAGEFORGE_TOKEN}`,
        'x-axle-tenant': 'alpha',
        'x-axle-persona': 'pageforge',
      },
    });
    assert.equal(mismatch.status, 403);

    // 3. Invalid X-Axle-Persona -> 400.
    const badPersona = await fetch(`${h.base}/api/tenants/alpha/pageforge/folders`, {
      headers: {
        authorization: `Bearer ${MCP_PAGEFORGE_TOKEN}`,
        'x-axle-tenant': 'alpha',
        'x-axle-persona': 'INVALID_PERSONA!',
      },
    });
    assert.equal(badPersona.status, 400);

    // 4. Own-tenant PageForge reads/writes and render/drawio + render/diagram succeed.
    const folders = await fetch(`${h.base}/api/tenants/alpha/pageforge/folders`, {
      headers: {
        authorization: `Bearer ${MCP_PAGEFORGE_TOKEN}`,
        'x-axle-tenant': 'alpha',
        'x-axle-persona': 'pageforge',
      },
    });
    assert.equal(folders.status, 200);

    for (const kind of ['drawio', 'diagram']) {
      const rendered = await fetch(`${h.base}/api/tenants/alpha/render/${kind}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${MCP_PAGEFORGE_TOKEN}`,
          'x-axle-tenant': 'alpha',
          'x-axle-persona': 'pageforge',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ format: 'png' }),
      });
      assert.equal(rendered.status, 200, `mcp-pageforge should render ${kind}`);
    }

    // 5. Unlisted tenant is denied by render.tenants even via mcp-pageforge.
    const unlistedRender = await fetch(`${h.base}/api/tenants/beta/render/drawio`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_PAGEFORGE_TOKEN}`,
        'x-axle-tenant': 'beta',
        'x-axle-persona': 'pageforge',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ format: 'png' }),
    });
    assert.equal(unlistedRender.status, 403);
  } finally {
    await h.close();
  }

  // 6. renderDailyCap applies to mcp-pageforge callers.
  const capped = await startPageforgeHttpHarness({ renderTenants: ['alpha'], renderDailyCap: 1 });
  try {
    const first = await fetch(`${capped.base}/api/tenants/alpha/render/drawio`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_PAGEFORGE_TOKEN}`,
        'x-axle-tenant': 'alpha',
        'x-axle-persona': 'pageforge',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ format: 'png' }),
    });
    assert.equal(first.status, 200);
    const second = await fetch(`${capped.base}/api/tenants/alpha/render/drawio`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_PAGEFORGE_TOKEN}`,
        'x-axle-tenant': 'alpha',
        'x-axle-persona': 'pageforge',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ format: 'png' }),
    });
    assert.equal(second.status, 429);
  } finally {
    await capped.close();
  }
});

test('PageForge write exclusivity enforces 403 redirect for non-owner spoke personas while allowing reads, owner, hub, and persona-less callers', async () => {
  const h = await startPageforgeHttpHarness({
    specialistRows: [
      { id: 'pageforge', status: 'active', spec: { exclusiveDomains: ['pageforge'] } },
    ],
  });
  try {
    const pfHeaders = (token, persona) => ({
      authorization: `Bearer ${token}`,
      'x-axle-tenant': 'alpha',
      ...(persona ? { 'x-axle-persona': persona } : {}),
      'content-type': 'application/json',
    });

    // Seed one diagram and one mermaid as the owning specialist.
    const createdDiagRes = await fetch(`${h.base}/api/tenants/alpha/pageforge/diagrams`, {
      method: 'POST',
      headers: pfHeaders(MCP_PAGEFORGE_TOKEN, 'pageforge'),
      body: JSON.stringify({ title: 'Owned Diag', xml: XML_A, folderId: 'root' }),
    });
    assert.equal(createdDiagRes.status, 200);
    const createdDiag = await createdDiagRes.json();

    const createdMmdRes = await fetch(`${h.base}/api/tenants/alpha/pageforge/mermaid`, {
      method: 'POST',
      headers: pfHeaders(MCP_PAGEFORGE_TOKEN, 'pageforge'),
      body: JSON.stringify({ title: 'Owned Mmd', source: 'flowchart LR\nA-->B', folderId: 'root' }),
    });
    assert.equal(createdMmdRes.status, 200);
    const createdMmd = await createdMmdRes.json();

    // Non-owner persona `main` is denied on EVERY mutating route for both tenant and mcp-pageforge tokens.
    const mutations = [
      ['POST', '/api/tenants/alpha/pageforge/folders', { name: 'Blocked' }],
      [
        'POST',
        '/api/tenants/alpha/pageforge/assets/move',
        { kind: 'diagrams', id: createdDiag.diagram.id, folderId: 'root' },
      ],
      ['POST', '/api/tenants/alpha/pageforge/diagrams', { title: 'Blocked', xml: XML_A }],
      [
        'PUT',
        `/api/tenants/alpha/pageforge/diagrams/${createdDiag.diagram.id}`,
        { xml: XML_B, expectedVersion: createdDiag.version },
      ],
      [
        'POST',
        `/api/tenants/alpha/pageforge/diagrams/${createdDiag.diagram.id}`,
        { xml: XML_B, expectedVersion: createdDiag.version },
      ],
      [
        'POST',
        '/api/tenants/alpha/pageforge/mermaid',
        { title: 'Blocked', source: 'flowchart LR\nA-->B' },
      ],
      [
        'PUT',
        `/api/tenants/alpha/pageforge/mermaid/${createdMmd.mermaid.id}`,
        { source: 'flowchart LR\nA-->C', expectedVersion: createdMmd.version },
      ],
      [
        'POST',
        `/api/tenants/alpha/pageforge/mermaid/${createdMmd.mermaid.id}`,
        { source: 'flowchart LR\nA-->C', expectedVersion: createdMmd.version },
      ],
    ];
    for (const token of [TENANT_ALPHA_TOKEN, MCP_PAGEFORGE_TOKEN]) {
      for (const [method, path, body] of mutations) {
        const res = await fetch(`${h.base}${path}`, {
          method,
          headers: pfHeaders(token, 'main'),
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 403, `expected 403 for main on ${method} ${path}`);
        const json = await res.json();
        assert.match(json.error, /delegate_to_specialist\(specialist="pageforge"/);
      }
    }

    // Reads and resolve-url remain 200 for `main`.
    for (const path of [
      '/api/tenants/alpha/pageforge/folders',
      '/api/tenants/alpha/pageforge/assets',
      `/api/tenants/alpha/pageforge/diagrams/${createdDiag.diagram.id}`,
      `/api/tenants/alpha/pageforge/mermaid/${createdMmd.mermaid.id}`,
    ]) {
      const res = await fetch(`${h.base}${path}`, {
        headers: pfHeaders(TENANT_ALPHA_TOKEN, 'main'),
      });
      assert.equal(res.status, 200, `read ${path} must succeed for main`);
    }
    const resolveRes = await fetch(`${h.base}/api/tenants/alpha/pageforge/resolve-url`, {
      method: 'POST',
      headers: pfHeaders(TENANT_ALPHA_TOKEN, 'main'),
      body: JSON.stringify({ url: createdDiag.diagram.url }),
    });
    assert.equal(resolveRes.status, 200);

    // Hub and persona-less tenant (Pulse) writes still succeed.
    const hubFolder = await fetch(`${h.base}/api/tenants/alpha/pageforge/folders`, {
      method: 'POST',
      headers: { authorization: `Bearer ${HUB_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hub Folder' }),
    });
    assert.equal(hubFolder.status, 200);

    const pulseFolder = await fetch(`${h.base}/api/tenants/alpha/pageforge/folders`, {
      method: 'POST',
      headers: pfHeaders(TENANT_ALPHA_TOKEN, ''),
      body: JSON.stringify({ name: 'Pulse Folder' }),
    });
    assert.equal(pulseFolder.status, 200);

    // Export route supports JSON mode, ?raw=1, and Accept preferring image/*.
    const exportJsonRes = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/diagrams/${createdDiag.diagram.id}/export`,
      { headers: pfHeaders(TENANT_ALPHA_TOKEN, 'main') },
    );
    assert.equal(exportJsonRes.status, 200);
    const exportJson = await exportJsonRes.json();
    assert.equal(exportJson.format, 'png');
    assert.equal(exportJson.contentType, 'image/png');
    assert.equal(exportJson.dataBase64, h.fakePng.toString('base64'));

    const exportRawRes = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/diagrams/${createdDiag.diagram.id}/export?raw=1`,
      { headers: pfHeaders(TENANT_ALPHA_TOKEN, 'main') },
    );
    assert.equal(exportRawRes.status, 200);
    assert.equal(exportRawRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await exportRawRes.arrayBuffer()), h.fakePng);

    const exportAcceptRes = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/mermaid/${createdMmd.mermaid.id}/export?format=svg`,
      {
        headers: {
          ...pfHeaders(TENANT_ALPHA_TOKEN, 'main'),
          accept: 'image/svg+xml, application/json;q=0.5',
        },
      },
    );
    assert.equal(exportAcceptRes.status, 200);
    assert.equal(exportAcceptRes.headers.get('content-type'), 'image/svg+xml');
    assert.deepEqual(Buffer.from(await exportAcceptRes.arrayBuffer()), h.fakeSvg);
    assert.equal(exportAcceptRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(exportAcceptRes.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(
      exportAcceptRes.headers.get('content-security-policy'),
      "default-src 'none'; sandbox",
    );

    const exportSvgRaw = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/mermaid/${createdMmd.mermaid.id}/export?format=svg&raw=1`,
      { headers: pfHeaders(TENANT_ALPHA_TOKEN, 'main') },
    );
    assert.equal(exportSvgRaw.status, 200);
    assert.equal(exportSvgRaw.headers.get('content-type'), 'image/svg+xml');
    assert.equal(exportSvgRaw.headers.get('x-content-type-options'), 'nosniff');
    assert.match(exportSvgRaw.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(
      exportSvgRaw.headers.get('content-security-policy'),
      "default-src 'none'; sandbox",
    );

    // Equal q-values keep JSON response.
    const exportEqualQ = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/mermaid/${createdMmd.mermaid.id}/export?format=svg`,
      {
        headers: {
          ...pfHeaders(TENANT_ALPHA_TOKEN, 'main'),
          accept: 'image/svg+xml, application/json',
        },
      },
    );
    assert.equal(exportEqualQ.status, 200);
    assert.match(exportEqualQ.headers.get('content-type') || '', /application\/json/);

    // Custom specialist owning exclusiveDomains=['pageforge'] redirects to that owner id.
    h.setSpecialists([
      { id: 'diagram-owner', status: 'active', spec: { exclusiveDomains: ['pageforge'] } },
    ]);
    const deniedOld = await fetch(`${h.base}/api/tenants/alpha/pageforge/folders`, {
      method: 'POST',
      headers: pfHeaders(MCP_PAGEFORGE_TOKEN, 'pageforge'),
      body: JSON.stringify({ name: 'Should Fail' }),
    });
    assert.equal(deniedOld.status, 403);
    assert.match(
      (await deniedOld.json()).error,
      /delegate_to_specialist\(specialist="diagram-owner"/,
    );
    const allowedNew = await fetch(`${h.base}/api/tenants/alpha/pageforge/folders`, {
      method: 'POST',
      headers: pfHeaders(MCP_PAGEFORGE_TOKEN, 'diagram-owner'),
      body: JSON.stringify({ name: 'Owner Allowed' }),
    });
    assert.equal(allowedNew.status, 200);

    // Retired specialist lifts write restriction.
    h.setSpecialists([{ id: 'pageforge', status: 'retired', spec: { exclusiveDomains: [] } }]);
    const allowedRetired = await fetch(`${h.base}/api/tenants/alpha/pageforge/folders`, {
      method: 'POST',
      headers: pfHeaders(TENANT_ALPHA_TOKEN, 'main'),
      body: JSON.stringify({ name: 'After Retire' }),
    });
    assert.equal(allowedRetired.status, 200);
  } finally {
    await h.close();
  }
});

test('PageForge routes work without crashing when specialists store is absent', async () => {
  const h = await startPageforgeHttpHarness({ withSpecialists: false });
  try {
    const res = await fetch(`${h.base}/api/tenants/alpha/pageforge/folders`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TENANT_ALPHA_TOKEN}`,
        'x-axle-persona': 'main',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'No Specialists Store' }),
    });
    assert.equal(res.status, 200);
  } finally {
    await h.close();
  }
});

test('on-demand export enforces render.tenants, renderDailyCap, cached bypass, SVG export, and persona-less mcp-pageforge fail-closed', async () => {
  const pfHeaders = (slug, token, persona) => ({
    authorization: `Bearer ${token}`,
    'x-axle-tenant': slug,
    ...(persona ? { 'x-axle-persona': persona } : {}),
    'content-type': 'application/json',
  });

  // 1. Persona-less mcp-pageforge write fails closed when an active pageforge specialist exists.
  const h = await startPageforgeHttpHarness({
    specialistRows: [
      { id: 'pageforge', status: 'active', spec: { exclusiveDomains: ['pageforge'] } },
    ],
    renderTenants: ['alpha'],
    renderDailyCap: 1,
  });
  try {
    const noPersonaWrite = await fetch(`${h.base}/api/tenants/alpha/pageforge/diagrams`, {
      method: 'POST',
      headers: pfHeaders('alpha', MCP_PAGEFORGE_TOKEN, ''),
      body: JSON.stringify({ title: 'No Persona', xml: XML_A, folderId: 'root' }),
    });
    assert.equal(noPersonaWrite.status, 403);
    assert.match(
      (await noPersonaWrite.json()).error,
      /delegate_to_specialist\(specialist="pageforge"/,
    );

    // Seed an uncached diagram in beta (not on render.tenants) via hub token.
    const betaDiagRes = await fetch(`${h.base}/api/tenants/beta/pageforge/diagrams`, {
      method: 'POST',
      headers: { authorization: `Bearer ${HUB_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Beta Diag', xml: XML_A, folderId: 'root' }),
    });
    assert.equal(betaDiagRes.status, 200);
    const betaDiag = await betaDiagRes.json();

    // 2. Uncached export via mcp-pageforge for tenant NOT in render.tenants -> 403.
    const unlistedExport = await fetch(
      `${h.base}/api/tenants/beta/pageforge/diagrams/${betaDiag.diagram.id}/export`,
      { headers: pfHeaders('beta', MCP_PAGEFORGE_TOKEN, 'pageforge') },
    );
    assert.equal(unlistedExport.status, 403);

    // Populate the cache for beta via hub token, then verify mcp-pageforge STILL gets 403.
    const hubBetaCache = await fetch(
      `${h.base}/api/tenants/beta/pageforge/diagrams/${betaDiag.diagram.id}/export`,
      { headers: { authorization: `Bearer ${HUB_TOKEN}` } },
    );
    assert.equal(hubBetaCache.status, 200);
    const unlistedCachedExport = await fetch(
      `${h.base}/api/tenants/beta/pageforge/diagrams/${betaDiag.diagram.id}/export`,
      { headers: pfHeaders('beta', MCP_PAGEFORGE_TOKEN, 'pageforge') },
    );
    assert.equal(unlistedCachedExport.status, 403);
    assert.match((await unlistedCachedExport.json()).error, /render\.tenants/);

    // Seed two uncached diagrams in alpha (on render.tenants, dailyCap=1).
    const d1Res = await fetch(`${h.base}/api/tenants/alpha/pageforge/diagrams`, {
      method: 'POST',
      headers: pfHeaders('alpha', MCP_PAGEFORGE_TOKEN, 'pageforge'),
      body: JSON.stringify({ title: 'Cap Diag 1', xml: XML_A, folderId: 'root' }),
    });
    assert.equal(d1Res.status, 200);
    const d1 = await d1Res.json();

    const d2Res = await fetch(`${h.base}/api/tenants/alpha/pageforge/diagrams`, {
      method: 'POST',
      headers: pfHeaders('alpha', MCP_PAGEFORGE_TOKEN, 'pageforge'),
      body: JSON.stringify({ title: 'Cap Diag 2', xml: XML_A, folderId: 'root' }),
    });
    assert.equal(d2Res.status, 200);
    const d2 = await d2Res.json();

    // 3. First uncached export succeeds and consumes daily quota.
    const firstExport = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/diagrams/${d1.diagram.id}/export`,
      { headers: pfHeaders('alpha', MCP_PAGEFORGE_TOKEN, 'pageforge') },
    );
    assert.equal(firstExport.status, 200);
    const firstJson = await firstExport.json();
    assert.equal(firstJson.contentType, 'image/png');

    // 4. Subsequent cached export returns 200 without consuming quota.
    const cachedExport = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/diagrams/${d1.diagram.id}/export`,
      { headers: pfHeaders('alpha', MCP_PAGEFORGE_TOKEN, 'pageforge') },
    );
    assert.equal(cachedExport.status, 200);

    // 5. Uncached export when renderDailyCap is exhausted -> 429 (code: 'quota').
    const overCap = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/diagrams/${d2.diagram.id}/export`,
      { headers: pfHeaders('alpha', MCP_PAGEFORGE_TOKEN, 'pageforge') },
    );
    assert.equal(overCap.status, 429);
    const overCapJson = await overCap.json();
    assert.equal(overCapJson.code, 'quota');

    // 6. Diagram SVG export works via HTTP route (hub token bypasses tenant daily cap).
    const svgExport = await fetch(
      `${h.base}/api/tenants/alpha/pageforge/diagrams/${d1.diagram.id}/export?format=svg`,
      { headers: { authorization: `Bearer ${HUB_TOKEN}` } },
    );
    assert.equal(svgExport.status, 200);
    const svgJson = await svgExport.json();
    assert.equal(svgJson.format, 'svg');
    assert.equal(svgJson.contentType, 'image/svg+xml');
    assert.equal(svgJson.dataBase64, h.fakeSvg.toString('base64'));
  } finally {
    await h.close();
  }
});
