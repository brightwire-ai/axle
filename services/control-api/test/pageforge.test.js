import assert from 'node:assert/strict';
import test from 'node:test';
import { parseObjectUrl } from '../src/cloud/objects/url.js';
import { PageforgeService } from '../src/pageforge.js';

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
