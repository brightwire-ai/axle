/**
 * PageForge 2.0 object-store repository (D03).
 *
 * Logical folders live in `<prefix>folders/index.json` (CAS-updated via ifMatch).
 * Asset URLs are stable ID-based paths (`/pageforge/diagrams/<id>`, `/pageforge/mermaid/<id>`):
 * moving an asset between folders never changes its URL.
 *
 * Revisions are immutable, create-only blobs (`ifNoneMatch: true`).
 * The mutable `current.json` pointer is updated strictly with `ifMatch: expectedVersion`
 * (or `ifNoneMatch: true` on creation). When a concurrent writer wins the race, the
 * losing call leaves its immutable revision blob intact and throws `ConflictError` (409)
 * so no work is ever lost and no false-success audit event is emitted.
 */
import { randomBytes } from 'node:crypto';
import { getConfig } from '../config';
import { getAssetsBucket, isPreconditionFailed, type ObjectBucket } from '../objects';

export const PAGEFORGE_ID_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;
export const PAGEFORGE_REV_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/;
export const PAGEFORGE_FOLDER_ID_RE = /^(root|[a-z0-9][a-z0-9-]{1,62})$/;
export const MAX_DRAWIO_BYTES = 2 * 1024 * 1024;
export const MAX_MERMAID_BYTES = 256 * 1024;
export const RETENTION_MAX_REVISIONS = 50;
export const RETENTION_MAX_AGE_DAYS = 90;

export type AssetKind = 'diagrams' | 'mermaid';

export interface FolderEntry {
  id: string;
  name: string;
  parentId: string;
  createdAt: string;
  updatedAt: string;
}

export interface FolderIndex {
  folders: FolderEntry[];
}

export interface RevisionEntry {
  revId: string;
  createdAt: string;
  createdBy: string;
  bytes: number;
  note?: string;
  hasPng?: boolean;
  hasSvg?: boolean;
  restoredFrom?: string;
}

export interface AssetPointer {
  id: string;
  kind: AssetKind;
  title: string;
  folderId: string;
  currentRevId: string;
  updatedAt: string;
  updatedBy: string;
  revisions: RevisionEntry[];
}

export interface Versioned<T> {
  value: T;
  version: string;
}

export class PageforgeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PageforgeError';
  }
}

export class ConflictError extends PageforgeError {
  constructor(message: string, details: { currentRevId?: string; savedRevId?: string }) {
    super(409, 'conflict', message, details);
    this.name = 'ConflictError';
  }
}

export function normalizePrefix(raw?: string): string {
  const cleaned = (raw ?? 'pageforge/').trim().replace(/^\/+/, '');
  if (!cleaned) return 'pageforge/';
  return cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
}

export function validateAssetId(id: string): string {
  const trimmed = (id ?? '').trim();
  if (!PAGEFORGE_ID_RE.test(trimmed)) {
    throw new PageforgeError(400, 'invalid_id', 'Invalid PageForge asset id');
  }
  return trimmed;
}

export function validateRevId(revId: string): string {
  const trimmed = (revId ?? '').trim();
  if (!PAGEFORGE_REV_RE.test(trimmed)) {
    throw new PageforgeError(400, 'invalid_revision', 'Invalid PageForge revision id');
  }
  return trimmed;
}

export function validateFolderId(id: string): string {
  const trimmed = (id ?? 'root').trim();
  if (!PAGEFORGE_FOLDER_ID_RE.test(trimmed)) {
    throw new PageforgeError(400, 'invalid_folder', 'Invalid PageForge folder id');
  }
  return trimmed;
}

export function validateTitle(title: unknown, fallback = 'Untitled'): string {
  if (typeof title !== 'string') return fallback;
  const cleaned = title
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

export function slugifyId(seed: string): string {
  const base = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = randomBytes(4).toString('hex');
  return base && base.length >= 2 ? `${base}-${suffix}` : `asset-${suffix}`;
}

export function newRevId(nowMs = Date.now()): string {
  const stamp = new Date(nowMs)
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 17);
  return `r${stamp}-${randomBytes(3).toString('hex')}`;
}

export function validateDrawioXml(xml: unknown): string {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new PageforgeError(400, 'invalid_xml', 'Diagram XML is required');
  }
  if (Buffer.byteLength(xml, 'utf8') > MAX_DRAWIO_BYTES) {
    throw new PageforgeError(413, 'too_large', `Diagram XML exceeds ${MAX_DRAWIO_BYTES} bytes`);
  }
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new PageforgeError(400, 'invalid_xml', 'DTD/ENTITY declarations are not allowed');
  }
  if (!/<(?:mxfile|mxGraphModel)[\s>]/i.test(xml)) {
    throw new PageforgeError(400, 'invalid_xml', 'Expected mxfile or mxGraphModel XML');
  }
  return xml;
}

export function validateMermaidSource(source: unknown): string {
  if (typeof source !== 'string' || !source.trim()) {
    throw new PageforgeError(400, 'invalid_mermaid', 'Mermaid source is required');
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_MERMAID_BYTES) {
    throw new PageforgeError(413, 'too_large', `Mermaid source exceeds ${MAX_MERMAID_BYTES} bytes`);
  }
  return source;
}

/** Resolve a canonical `/pageforge/<kind>/<id>` path or full Pulse URL to `{ kind, id }`. */
export function resolveAssetUrl(
  input: string,
  allowedOrigins: string[] = [],
): { kind: AssetKind; id: string } | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;
  let pathname = raw;
  if (/^https?:\/\//i.test(raw)) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (allowedOrigins.length && !allowedOrigins.includes(parsed.origin)) return null;
    pathname = parsed.pathname;
  }
  const match = pathname.match(/^\/pageforge\/(diagrams|mermaid)\/([a-z0-9][a-z0-9-]{2,62})\/?$/);
  if (!match) return null;
  return { kind: match[1] as AssetKind, id: match[2] };
}

export function assetPath(kind: AssetKind, id: string): string {
  return `/pageforge/${kind}/${id}`;
}

/** Revisions eligible for pruning (> maxCount or > maxAgeDays), NEVER including `currentRevId`. */
export function pruneCandidateRevisions(
  revisions: RevisionEntry[],
  currentRevId: string,
  nowMs = Date.now(),
  maxCount = RETENTION_MAX_REVISIONS,
  maxAgeDays = RETENTION_MAX_AGE_DAYS,
): string[] {
  const cutoff = nowMs - maxAgeDays * 86_400_000;
  const sorted = [...revisions].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const drop: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const rev = sorted[i];
    if (rev.revId === currentRevId) continue;
    const ts = Date.parse(rev.createdAt);
    if (i >= maxCount || (Number.isFinite(ts) && ts < cutoff)) {
      drop.push(rev.revId);
    }
  }
  return drop;
}

function isNotFound(err: unknown): boolean {
  const e = err as { code?: string | number; statusCode?: number; status?: number } | undefined;
  return (
    e?.code === 404 || e?.statusCode === 404 || e?.status === 404 || e?.code === 'BlobNotFound'
  );
}

export class PageforgeStore {
  readonly prefix: string;

  constructor(
    private readonly bucket: ObjectBucket,
    prefix = 'pageforge/',
  ) {
    this.prefix = normalizePrefix(prefix);
  }

  private foldersKey() {
    return `${this.prefix}folders/index.json`;
  }

  private pointerKey(kind: AssetKind, id: string) {
    return `${this.prefix}${kind}/${id}/current.json`;
  }

  private revisionKey(kind: AssetKind, id: string, revId: string, ext: string) {
    return `${this.prefix}${kind}/${id}/revisions/${revId}.${ext}`;
  }

  async readJsonVersioned<T>(key: string): Promise<Versioned<T> | null> {
    const file = this.bucket.file(key);
    try {
      const [exists] = await file.exists();
      if (!exists) return null;
      const [meta] = await file.getMetadata();
      const [buf] = await file.download();
      const value = JSON.parse(buf.toString('utf8')) as T;
      return { value, version: String(meta.generation ?? '') };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async getFolders(): Promise<Versioned<FolderIndex>> {
    const found = await this.readJsonVersioned<FolderIndex>(this.foldersKey());
    if (found) return found;
    return { value: { folders: [] }, version: '' };
  }

  async createFolder(nameRaw: string, parentIdRaw = 'root'): Promise<FolderEntry> {
    const name = validateTitle(nameRaw, '');
    if (!name) throw new PageforgeError(400, 'invalid_folder', 'Folder name is required');
    const parentId = validateFolderId(parentIdRaw);
    const now = new Date().toISOString();
    const id = slugifyId(name);
    const entry: FolderEntry = { id, name, parentId, createdAt: now, updatedAt: now };

    const cur = await this.getFolders();
    if (parentId !== 'root' && !cur.value.folders.some((f) => f.id === parentId)) {
      throw new PageforgeError(404, 'folder_not_found', 'Parent folder not found');
    }
    const next: FolderIndex = { folders: [...cur.value.folders, entry] };
    await this.writeFolders(next, cur.version);
    return entry;
  }

  async renameFolder(folderIdRaw: string, nameRaw: string): Promise<FolderEntry> {
    const folderId = validateFolderId(folderIdRaw);
    if (folderId === 'root') throw new PageforgeError(400, 'invalid_folder', 'Cannot rename root');
    const name = validateTitle(nameRaw, '');
    if (!name) throw new PageforgeError(400, 'invalid_folder', 'Folder name is required');
    const cur = await this.getFolders();
    const idx = cur.value.folders.findIndex((f) => f.id === folderId);
    if (idx === -1) throw new PageforgeError(404, 'folder_not_found', 'Folder not found');
    const updated = { ...cur.value.folders[idx], name, updatedAt: new Date().toISOString() };
    const folders = [...cur.value.folders];
    folders[idx] = updated;
    await this.writeFolders({ folders }, cur.version);
    return updated;
  }

  async deleteEmptyFolder(folderIdRaw: string): Promise<void> {
    const folderId = validateFolderId(folderIdRaw);
    if (folderId === 'root') throw new PageforgeError(400, 'invalid_folder', 'Cannot delete root');
    const cur = await this.getFolders();
    if (!cur.value.folders.some((f) => f.id === folderId)) {
      throw new PageforgeError(404, 'folder_not_found', 'Folder not found');
    }
    if (cur.value.folders.some((f) => f.parentId === folderId)) {
      throw new PageforgeError(409, 'folder_not_empty', 'Folder contains subfolders');
    }
    const assets = await this.listAssets();
    if (assets.some((a) => a.folderId === folderId)) {
      throw new PageforgeError(409, 'folder_not_empty', 'Folder still contains assets');
    }
    await this.writeFolders(
      { folders: cur.value.folders.filter((f) => f.id !== folderId) },
      cur.version,
    );
  }

  private async writeFolders(next: FolderIndex, expectedVersion: string): Promise<void> {
    const file = this.bucket.file(this.foldersKey());
    const body = JSON.stringify(next, null, 2);
    try {
      await file.save(body, {
        contentType: 'application/json',
        ...(expectedVersion ? { ifMatch: expectedVersion } : { ifNoneMatch: true }),
      });
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new ConflictError('Folders were updated concurrently; please retry', {});
      }
      throw err;
    }
  }

  async listAssets(
    opts: { folderId?: string; kind?: AssetKind; q?: string } = {},
  ): Promise<AssetPointer[]> {
    const kinds: AssetKind[] = opts.kind ? [opts.kind] : ['diagrams', 'mermaid'];
    const items: AssetPointer[] = [];
    for (const kind of kinds) {
      const [files] = await this.bucket.getFiles({ prefix: `${this.prefix}${kind}/` });
      const pointers = files.filter((f) => f.name.endsWith('/current.json'));
      for (const f of pointers) {
        try {
          const [buf] = await f.download();
          const ptr = JSON.parse(buf.toString('utf8')) as AssetPointer;
          items.push(ptr);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
      }
    }
    const q = (opts.q ?? '').trim().toLowerCase();
    return items
      .filter((a) => (opts.folderId ? a.folderId === opts.folderId : true))
      .filter((a) => (q ? a.title.toLowerCase().includes(q) || a.id.includes(q) : true))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async listAssetsWithVersions(
    opts: { folderId?: string; kind?: AssetKind; q?: string } = {},
  ): Promise<Versioned<AssetPointer>[]> {
    const kinds: AssetKind[] = opts.kind ? [opts.kind] : ['diagrams', 'mermaid'];
    const items: Versioned<AssetPointer>[] = [];
    for (const kind of kinds) {
      const [files] = await this.bucket.getFiles({ prefix: `${this.prefix}${kind}/` });
      const pointers = files.filter((f) => f.name.endsWith('/current.json'));
      for (const f of pointers) {
        try {
          const [meta] = await f.getMetadata();
          const [buf] = await f.download();
          const value = JSON.parse(buf.toString('utf8')) as AssetPointer;
          items.push({ value, version: String(meta.generation ?? '') });
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
      }
    }
    const q = (opts.q ?? '').trim().toLowerCase();
    return items
      .filter((a) => (opts.folderId ? a.value.folderId === opts.folderId : true))
      .filter((a) => (q ? a.value.title.toLowerCase().includes(q) || a.value.id.includes(q) : true))
      .sort((a, b) => b.value.updatedAt.localeCompare(a.value.updatedAt));
  }

  async getPointer(kind: AssetKind, idRaw: string): Promise<Versioned<AssetPointer>> {
    const id = validateAssetId(idRaw);
    const found = await this.readJsonVersioned<AssetPointer>(this.pointerKey(kind, id));
    if (!found) throw new PageforgeError(404, 'not_found', `${kind} asset ${id} not found`);
    return found;
  }

  async readRevisionBlob(
    kind: AssetKind,
    idRaw: string,
    revIdRaw: string,
    ext: string,
  ): Promise<Buffer> {
    const id = validateAssetId(idRaw);
    const revId = validateRevId(revIdRaw);
    const file = this.bucket.file(this.revisionKey(kind, id, revId, ext));
    try {
      const [buf] = await file.download();
      return buf;
    } catch (err) {
      if (isNotFound(err)) throw new PageforgeError(404, 'not_found', 'Revision file not found');
      throw err;
    }
  }

  async createDiagram(input: {
    title: string;
    folderId?: string;
    xml: string;
    actor: string;
    png?: Buffer;
    note?: string;
  }): Promise<{ pointer: AssetPointer; version: string; revId: string }> {
    const xml = validateDrawioXml(input.xml);
    const title = validateTitle(input.title, 'Untitled diagram');
    const folderId = validateFolderId(input.folderId ?? 'root');
    const id = slugifyId(title);
    const revId = newRevId();
    const now = new Date().toISOString();
    const xmlBuf = Buffer.from(xml, 'utf8');

    await this.bucket.file(this.revisionKey('diagrams', id, revId, 'drawio')).save(xmlBuf, {
      contentType: 'application/xml',
      ifNoneMatch: true,
    });
    if (input.png?.length) {
      await this.bucket.file(this.revisionKey('diagrams', id, revId, 'png')).save(input.png, {
        contentType: 'image/png',
        ifNoneMatch: true,
      });
    }

    const pointer: AssetPointer = {
      id,
      kind: 'diagrams',
      title,
      folderId,
      currentRevId: revId,
      updatedAt: now,
      updatedBy: input.actor,
      revisions: [
        {
          revId,
          createdAt: now,
          createdBy: input.actor,
          bytes: xmlBuf.length,
          ...(input.note ? { note: input.note.slice(0, 200) } : {}),
          ...(input.png?.length ? { hasPng: true } : {}),
        },
      ],
    };

    const pointerFile = this.bucket.file(this.pointerKey('diagrams', id));
    const res = (await pointerFile.save(JSON.stringify(pointer, null, 2), {
      contentType: 'application/json',
      ifNoneMatch: true,
    })) as { version?: string } | undefined;
    return { pointer, version: res?.version ?? '', revId };
  }

  async saveDiagramRevision(input: {
    id: string;
    xml: string;
    expectedVersion: string;
    actor: string;
    title?: string;
    png?: Buffer;
    note?: string;
  }): Promise<{ pointer: AssetPointer; version: string; revId: string }> {
    const id = validateAssetId(input.id);
    const xml = validateDrawioXml(input.xml);
    if (!input.expectedVersion) {
      throw new PageforgeError(
        400,
        'missing_version',
        'expectedVersion is required for atomic save',
      );
    }
    const revId = newRevId();
    const now = new Date().toISOString();
    const xmlBuf = Buffer.from(xml, 'utf8');

    // Step 1: always write the immutable revision blob first (create-only).
    await this.bucket.file(this.revisionKey('diagrams', id, revId, 'drawio')).save(xmlBuf, {
      contentType: 'application/xml',
      ifNoneMatch: true,
    });
    if (input.png?.length) {
      await this.bucket.file(this.revisionKey('diagrams', id, revId, 'png')).save(input.png, {
        contentType: 'image/png',
        ifNoneMatch: true,
      });
    }

    // Step 2: load current pointer and update atomically via ifMatch.
    const current = await this.getPointer('diagrams', id);
    const next: AssetPointer = {
      ...current.value,
      title:
        input.title !== undefined
          ? validateTitle(input.title, current.value.title)
          : current.value.title,
      currentRevId: revId,
      updatedAt: now,
      updatedBy: input.actor,
      revisions: [
        {
          revId,
          createdAt: now,
          createdBy: input.actor,
          bytes: xmlBuf.length,
          ...(input.note ? { note: input.note.slice(0, 200) } : {}),
          ...(input.png?.length ? { hasPng: true } : {}),
        },
        ...current.value.revisions,
      ].slice(0, RETENTION_MAX_REVISIONS),
    };

    try {
      const pointerFile = this.bucket.file(this.pointerKey('diagrams', id));
      const res = (await pointerFile.save(JSON.stringify(next, null, 2), {
        contentType: 'application/json',
        ifMatch: input.expectedVersion,
      })) as { version?: string } | undefined;
      return { pointer: next, version: res?.version ?? '', revId };
    } catch (err) {
      if (isPreconditionFailed(err)) {
        // Leave the immutable revision blob intact so the user's draft is never lost.
        throw new ConflictError(
          'Diagram was modified concurrently; your draft revision was preserved',
          { currentRevId: current.value.currentRevId, savedRevId: revId },
        );
      }
      throw err;
    }
  }

  async restoreDiagramRevision(input: {
    id: string;
    revId: string;
    expectedVersion: string;
    actor: string;
  }): Promise<{ pointer: AssetPointer; version: string; revId: string }> {
    const id = validateAssetId(input.id);
    const sourceRevId = validateRevId(input.revId);
    const xmlBuf = await this.readRevisionBlob('diagrams', id, sourceRevId, 'drawio');
    return this.saveDiagramRevision({
      id,
      xml: xmlBuf.toString('utf8'),
      expectedVersion: input.expectedVersion,
      actor: input.actor,
      note: `Restored from ${sourceRevId}`,
    });
  }

  async createMermaid(input: {
    title: string;
    folderId?: string;
    source: string;
    svg?: Buffer;
    png?: Buffer;
    actor: string;
    note?: string;
  }): Promise<{ pointer: AssetPointer; version: string; revId: string }> {
    const source = validateMermaidSource(input.source);
    const title = validateTitle(input.title, 'Untitled Mermaid diagram');
    const folderId = validateFolderId(input.folderId ?? 'root');
    const id = slugifyId(title);
    const revId = newRevId();
    const now = new Date().toISOString();
    const srcBuf = Buffer.from(source, 'utf8');

    await this.bucket.file(this.revisionKey('mermaid', id, revId, 'mmd')).save(srcBuf, {
      contentType: 'text/plain; charset=utf-8',
      ifNoneMatch: true,
    });
    if (input.svg?.length) {
      await this.bucket.file(this.revisionKey('mermaid', id, revId, 'svg')).save(input.svg, {
        contentType: 'image/svg+xml',
        ifNoneMatch: true,
      });
    }
    if (input.png?.length) {
      await this.bucket.file(this.revisionKey('mermaid', id, revId, 'png')).save(input.png, {
        contentType: 'image/png',
        ifNoneMatch: true,
      });
    }

    const pointer: AssetPointer = {
      id,
      kind: 'mermaid',
      title,
      folderId,
      currentRevId: revId,
      updatedAt: now,
      updatedBy: input.actor,
      revisions: [
        {
          revId,
          createdAt: now,
          createdBy: input.actor,
          bytes: srcBuf.length,
          ...(input.note ? { note: input.note.slice(0, 200) } : {}),
          ...(input.svg?.length ? { hasSvg: true } : {}),
          ...(input.png?.length ? { hasPng: true } : {}),
        },
      ],
    };

    const pointerFile = this.bucket.file(this.pointerKey('mermaid', id));
    const res = (await pointerFile.save(JSON.stringify(pointer, null, 2), {
      contentType: 'application/json',
      ifNoneMatch: true,
    })) as { version?: string } | undefined;
    return { pointer, version: res?.version ?? '', revId };
  }

  async saveMermaidRevision(input: {
    id: string;
    source: string;
    expectedVersion: string;
    actor: string;
    title?: string;
    svg?: Buffer;
    png?: Buffer;
    note?: string;
  }): Promise<{ pointer: AssetPointer; version: string; revId: string }> {
    const id = validateAssetId(input.id);
    const source = validateMermaidSource(input.source);
    if (!input.expectedVersion) {
      throw new PageforgeError(
        400,
        'missing_version',
        'expectedVersion is required for atomic save',
      );
    }
    const revId = newRevId();
    const now = new Date().toISOString();
    const srcBuf = Buffer.from(source, 'utf8');

    await this.bucket.file(this.revisionKey('mermaid', id, revId, 'mmd')).save(srcBuf, {
      contentType: 'text/plain; charset=utf-8',
      ifNoneMatch: true,
    });
    if (input.svg?.length) {
      await this.bucket.file(this.revisionKey('mermaid', id, revId, 'svg')).save(input.svg, {
        contentType: 'image/svg+xml',
        ifNoneMatch: true,
      });
    }
    if (input.png?.length) {
      await this.bucket.file(this.revisionKey('mermaid', id, revId, 'png')).save(input.png, {
        contentType: 'image/png',
        ifNoneMatch: true,
      });
    }

    const current = await this.getPointer('mermaid', id);
    const next: AssetPointer = {
      ...current.value,
      title:
        input.title !== undefined
          ? validateTitle(input.title, current.value.title)
          : current.value.title,
      currentRevId: revId,
      updatedAt: now,
      updatedBy: input.actor,
      revisions: [
        {
          revId,
          createdAt: now,
          createdBy: input.actor,
          bytes: srcBuf.length,
          ...(input.note ? { note: input.note.slice(0, 200) } : {}),
          ...(input.svg?.length ? { hasSvg: true } : {}),
          ...(input.png?.length ? { hasPng: true } : {}),
        },
        ...current.value.revisions,
      ].slice(0, RETENTION_MAX_REVISIONS),
    };

    try {
      const pointerFile = this.bucket.file(this.pointerKey('mermaid', id));
      const res = (await pointerFile.save(JSON.stringify(next, null, 2), {
        contentType: 'application/json',
        ifMatch: input.expectedVersion,
      })) as { version?: string } | undefined;
      return { pointer: next, version: res?.version ?? '', revId };
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new ConflictError(
          'Mermaid diagram was modified concurrently; your draft revision was preserved',
          { currentRevId: current.value.currentRevId, savedRevId: revId },
        );
      }
      throw err;
    }
  }

  async renameAsset(
    kind: AssetKind,
    idRaw: string,
    titleRaw: string,
    actor: string,
    expectedVersion?: string,
  ): Promise<Versioned<AssetPointer>> {
    const id = validateAssetId(idRaw);
    const title = validateTitle(titleRaw, '');
    if (!title) {
      throw new PageforgeError(400, 'invalid_title', 'Asset title is required');
    }
    const current = await this.getPointer(kind, id);
    const next: AssetPointer = {
      ...current.value,
      title,
      updatedAt: new Date().toISOString(),
      updatedBy: actor,
    };
    const pointerFile = this.bucket.file(this.pointerKey(kind, id));
    try {
      const res = (await pointerFile.save(JSON.stringify(next, null, 2), {
        contentType: 'application/json',
        ifMatch: expectedVersion || current.version,
      })) as { version?: string } | undefined;
      return { value: next, version: res?.version ?? '' };
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new ConflictError('Asset was updated concurrently; please retry rename', {
          currentRevId: current.value.currentRevId,
        });
      }
      throw err;
    }
  }

  async moveAsset(
    kind: AssetKind,
    idRaw: string,
    targetFolderRaw: string,
    expectedVersion?: string,
  ): Promise<AssetPointer> {
    const id = validateAssetId(idRaw);
    const targetFolder = validateFolderId(targetFolderRaw);
    if (targetFolder !== 'root') {
      const folders = await this.getFolders();
      if (!folders.value.folders.some((f) => f.id === targetFolder)) {
        throw new PageforgeError(404, 'folder_not_found', 'Target folder not found');
      }
    }
    const current = await this.getPointer(kind, id);
    const next: AssetPointer = {
      ...current.value,
      folderId: targetFolder,
      updatedAt: new Date().toISOString(),
    };
    try {
      await this.bucket.file(this.pointerKey(kind, id)).save(JSON.stringify(next, null, 2), {
        contentType: 'application/json',
        ifMatch: expectedVersion || current.version,
      });
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new ConflictError('Asset was updated concurrently; please retry move', {
          currentRevId: current.value.currentRevId,
        });
      }
      throw err;
    }
    return next;
  }
}

export function getPageforgeStore(): PageforgeStore {
  const cfg = getConfig();
  return new PageforgeStore(getAssetsBucket(), cfg.pageforge?.prefix);
}
