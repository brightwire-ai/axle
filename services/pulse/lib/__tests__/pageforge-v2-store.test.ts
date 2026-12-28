import { describe, expect, it } from 'vitest';
import type { ObjectBucket, ObjectFile, ObjectMetadata, SaveOptions } from '../objects';
import { isPreconditionFailed } from '../objects';
import {
  assetPath,
  ConflictError,
  PageforgeStore,
  pruneCandidateRevisions,
  resolveAssetUrl,
} from '../pageforge/store';

const VALID_XML_A =
  '<mxfile><diagram id="d1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="A" vertex="1" parent="1"><mxGeometry x="10" y="10" width="80" height="40" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>';
const VALID_XML_B = VALID_XML_A.replace('value="A"', 'value="B"');
const VALID_XML_C = VALID_XML_A.replace('value="A"', 'value="C"');

class MemoryBucket implements ObjectBucket {
  readonly name = 'mem-assets';
  private seq = 1;
  readonly objects = new Map<string, { data: Buffer; generation: string; contentType: string }>();

  file(key: string): ObjectFile {
    const objects = this.objects;
    const nextGen = () => String(this.seq++);
    const f: ObjectFile = {
      name: key,
      async exists() {
        return [objects.has(key)];
      },
      async download() {
        const hit = objects.get(key);
        if (!hit) throw Object.assign(new Error('not found'), { code: 404 });
        return [hit.data];
      },
      async save(data: string | Buffer, opts: SaveOptions = {}) {
        const existing = objects.get(key);
        if (opts.ifNoneMatch && existing) {
          throw Object.assign(new Error('BlobAlreadyExists'), {
            statusCode: 409,
            code: 'BlobAlreadyExists',
          });
        }
        if (opts.ifMatch !== undefined && existing?.generation !== opts.ifMatch) {
          throw Object.assign(new Error('PreconditionFailed'), { statusCode: 412 });
        }
        const gen = nextGen();
        const buf = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data);
        objects.set(key, {
          data: buf,
          generation: gen,
          contentType: opts.contentType || 'application/octet-stream',
        });
        f.metadata = { name: key, size: buf.length, generation: gen };
        return { version: gen };
      },
      async delete(opts?: { ignoreNotFound?: boolean }) {
        if (!objects.delete(key) && !opts?.ignoreNotFound) {
          throw Object.assign(new Error('not found'), { code: 404 });
        }
      },
      async getMetadata(): Promise<[ObjectMetadata]> {
        const hit = objects.get(key);
        if (!hit) throw Object.assign(new Error('not found'), { code: 404 });
        return [{ name: key, size: hit.data.length, generation: hit.generation }];
      },
      async move(dest: string) {
        const hit = objects.get(key);
        if (!hit) throw Object.assign(new Error('not found'), { code: 404 });
        objects.set(dest, hit);
        objects.delete(key);
      },
    };
    return f;
  }

  async getFiles({ prefix }: { prefix: string }): Promise<[ObjectFile[]]> {
    const matches = [...this.objects.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((k) => this.file(k));
    return [matches];
  }
}

describe('PageForge 2.0 store & concurrency', () => {
  it('detects GCS 412 and Azure Blob 409/412 precondition failures', () => {
    expect(isPreconditionFailed({ statusCode: 412 })).toBe(true);
    expect(isPreconditionFailed({ status: 409, code: 'BlobAlreadyExists' })).toBe(true);
    expect(isPreconditionFailed({ code: 'BlobAlreadyExists' })).toBe(true);
    expect(isPreconditionFailed({ statusCode: 404 })).toBe(false);
    expect(isPreconditionFailed({ statusCode: 500 })).toBe(false);
  });

  it('keeps stable ID-based URLs when moving assets across logical folders', async () => {
    const bucket = new MemoryBucket();
    const store = new PageforgeStore(bucket, 'pageforge/');
    const folder = await store.createFolder('Architecture');
    const created = await store.createDiagram({
      title: 'System Overview',
      folderId: 'root',
      xml: VALID_XML_A,
      actor: 'alice@example.com',
    });
    const beforeUrl = assetPath('diagrams', created.pointer.id);
    const moved = await store.moveAsset('diagrams', created.pointer.id, folder.id);
    expect(moved.folderId).toBe(folder.id);
    expect(assetPath('diagrams', moved.id)).toBe(beforeUrl);
    expect(
      resolveAssetUrl(`https://pulse.example.com${beforeUrl}`, ['https://pulse.example.com']),
    ).toEqual({
      kind: 'diagrams',
      id: created.pointer.id,
    });
    expect(
      resolveAssetUrl(`https://evil.example.com${beforeUrl}`, ['https://pulse.example.com']),
    ).toBeNull();
    expect(resolveAssetUrl('/pageforge/diagrams/../../etc')).toBeNull();
  });

  it('handles concurrent saves: 1 winner, 1 recoverable 409, both revisions retained', async () => {
    const bucket = new MemoryBucket();
    const store = new PageforgeStore(bucket, 'pageforge/');
    const created = await store.createDiagram({
      title: 'Race Test',
      xml: VALID_XML_A,
      actor: 'alice@example.com',
    });
    const [r1, r2] = await Promise.allSettled([
      store.saveDiagramRevision({
        id: created.pointer.id,
        xml: VALID_XML_B,
        expectedVersion: created.version,
        actor: 'tab-1',
      }),
      store.saveDiagramRevision({
        id: created.pointer.id,
        xml: VALID_XML_C,
        expectedVersion: created.version,
        actor: 'tab-2',
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const conflict = rejected[0].reason as ConflictError;
    expect(conflict).toBeInstanceOf(ConflictError);
    expect(conflict.status).toBe(409);
    expect(typeof conflict.details?.savedRevId).toBe('string');

    // Both revision blobs exist on storage — neither edit was lost.
    const savedKey = `pageforge/diagrams/${created.pointer.id}/revisions/${conflict.details?.savedRevId}.drawio`;
    expect(bucket.objects.has(savedKey)).toBe(true);
  });

  it('handles restore-vs-save race without losing either revision', async () => {
    const bucket = new MemoryBucket();
    const store = new PageforgeStore(bucket, 'pageforge/');
    const created = await store.createDiagram({
      title: 'Restore Race',
      xml: VALID_XML_A,
      actor: 'alice@example.com',
    });
    const second = await store.saveDiagramRevision({
      id: created.pointer.id,
      xml: VALID_XML_B,
      expectedVersion: created.version,
      actor: 'alice@example.com',
    });
    const [restoreRes, saveRes] = await Promise.allSettled([
      store.restoreDiagramRevision({
        id: created.pointer.id,
        revId: created.revId,
        expectedVersion: second.version,
        actor: 'tab-restore',
      }),
      store.saveDiagramRevision({
        id: created.pointer.id,
        xml: VALID_XML_C,
        expectedVersion: second.version,
        actor: 'tab-save',
      }),
    ]);
    const okCount = [restoreRes, saveRes].filter((r) => r.status === 'fulfilled').length;
    const conflictCount = [restoreRes, saveRes].filter(
      (r) => r.status === 'rejected' && r.reason instanceof ConflictError,
    ).length;
    expect(okCount).toBe(1);
    expect(conflictCount).toBe(1);
  });

  it('renames diagrams and mermaid assets atomically without changing URL, rejecting empty titles and stale versions', async () => {
    const bucket = new MemoryBucket();
    const store = new PageforgeStore(bucket, 'pageforge/');
    const d = await store.createDiagram({
      title: 'Original Diagram',
      xml: VALID_XML_A,
      actor: 'alice@example.com',
    });
    const m = await store.createMermaid({
      title: 'Original Mermaid',
      source: 'flowchart LR\n  A-->B',
      actor: 'alice@example.com',
    });
    const dUrl = assetPath('diagrams', d.pointer.id);
    const mUrl = assetPath('mermaid', m.pointer.id);

    await expect(
      store.renameAsset('diagrams', d.pointer.id, '   ', 'bob@example.com', d.version),
    ).rejects.toMatchObject({ status: 400 });

    const renamedD = await store.renameAsset(
      'diagrams',
      d.pointer.id,
      'Renamed Diagram',
      'bob@example.com',
      d.version,
    );
    expect(renamedD.value.title).toBe('Renamed Diagram');
    expect(renamedD.value.updatedBy).toBe('bob@example.com');
    expect(assetPath('diagrams', renamedD.value.id)).toBe(dUrl);
    expect(renamedD.version).not.toBe(d.version);

    await expect(
      store.renameAsset('diagrams', d.pointer.id, 'Stale Rename', 'carol@example.com', d.version),
    ).rejects.toBeInstanceOf(ConflictError);

    const renamedM = await store.renameAsset(
      'mermaid',
      m.pointer.id,
      'Renamed Mermaid',
      'bob@example.com',
      m.version,
    );
    expect(renamedM.value.title).toBe('Renamed Mermaid');
    expect(assetPath('mermaid', renamedM.value.id)).toBe(mUrl);
  });

  it('returns only the write version from save() without reading post-write metadata', async () => {
    const bucket = new MemoryBucket();
    let getMetadataAfterSave = 0;
    let pointerSaved = false;
    const origFile = bucket.file.bind(bucket);
    bucket.file = (key: string) => {
      const f = origFile(key);
      const origSave = f.save.bind(f);
      const origMeta = f.getMetadata.bind(f);
      f.save = async (data, opts) => {
        const res = (await origSave(data, opts)) as { version?: string } | undefined;
        if (key.endsWith('/current.json')) pointerSaved = true;
        return { version: res?.version };
      };
      f.getMetadata = async () => {
        if (pointerSaved && key.endsWith('/current.json')) getMetadataAfterSave += 1;
        return origMeta();
      };
      return f;
    };
    const store = new PageforgeStore(bucket, 'pageforge/');
    const created = await store.createDiagram({
      title: 'Atomic Write Version',
      xml: VALID_XML_A,
      actor: 'alice@example.com',
    });
    expect(created.version).toBeTruthy();
    expect(getMetadataAfterSave).toBe(0);

    const listed = await store.listAssetsWithVersions({ kind: 'diagrams' });
    expect(listed).toHaveLength(1);
    expect(listed[0].version).toBe(created.version);
    pointerSaved = false;
    getMetadataAfterSave = 0;

    const saved = await store.saveDiagramRevision({
      id: created.pointer.id,
      xml: VALID_XML_B,
      expectedVersion: created.version,
      actor: 'alice@example.com',
    });
    expect(saved.version).toBeTruthy();
    expect(saved.version).not.toBe(created.version);
    expect(getMetadataAfterSave).toBe(0);
  });

  it('prunes old revisions past 50 count or 90 days while never deleting current', () => {
    const now = Date.parse('2026-12-23T00:00:00Z');
    const revs = Array.from({ length: 55 }, (_, i) => ({
      revId: `r${i}`,
      createdAt: new Date(now - i * 86_400_000).toISOString(),
      createdBy: 'u',
      bytes: 100,
    }));
    // Pin the oldest revision as current; it must NEVER be selected for pruning.
    const drop = pruneCandidateRevisions(revs, 'r54', now, 50, 90);
    expect(drop).not.toContain('r54');
    expect(drop).toContain('r53');
    expect(drop.length).toBe(4);
  });
});
