// Tenant-scoped PageForge 2.0 object-store service (D05).
//
// Shares the exact key layout and optimistic-concurrency semantics as Pulse
// (services/pulse/lib/pageforge/store.ts):
//   <prefix>folders/index.json                          (CAS ifMatch)
//   <prefix>diagrams/<id>/revisions/<revId>.drawio      (create-only ifNoneMatch)
//   <prefix>diagrams/<id>/revisions/<revId>.png         (optional preview, create-only)
//   <prefix>diagrams/<id>/current.json                  (CAS ifMatch / ifNoneMatch on create)
//   <prefix>mermaid/<id>/revisions/<revId>.{mmd,svg,png}(create-only ifNoneMatch)
//   <prefix>mermaid/<id>/current.json                   (CAS ifMatch / ifNoneMatch on create)
//
// On a lost ifMatch precondition (409/412), the newly uploaded immutable revision blob is
// kept intact and HTTP 409 is returned with { code: 'conflict', currentRevId, savedRevId }.
// Audit events are content-free and emitted strictly after a successful store write.

import { randomBytes } from 'node:crypto';
import { isPreconditionFailed } from './cloud/objects/objects.js';
import { fillObjectUrl } from './cloud/objects/url.js';
import { HttpError } from './http.js';

export const PAGEFORGE_ID_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;
export const PAGEFORGE_REV_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/;
export const PAGEFORGE_FOLDER_ID_RE = /^(root|[a-z0-9][a-z0-9-]{1,62})$/;
export const MAX_DRAWIO_BYTES = 2 * 1024 * 1024;
export const MAX_MERMAID_BYTES = 256 * 1024;
export const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
export const RETENTION_MAX_REVISIONS = 50;

function normalizePrefix(raw) {
  const cleaned = String(raw || 'pageforge/')
    .trim()
    .replace(/^\/+/, '');
  if (!cleaned) return 'pageforge/';
  return cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
}

function slugifyId(seed) {
  const base = String(seed || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = randomBytes(4).toString('hex');
  return base.length >= 2 ? `${base}-${suffix}` : `asset-${suffix}`;
}

function newRevId() {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 17);
  return `r${stamp}-${randomBytes(3).toString('hex')}`;
}

function validateId(id) {
  const s = String(id || '').trim();
  if (!PAGEFORGE_ID_RE.test(s)) throw new HttpError(400, 'invalid PageForge asset id');
  return s;
}

function validateRevId(revId) {
  const s = String(revId || '').trim();
  if (!PAGEFORGE_REV_RE.test(s)) throw new HttpError(400, 'invalid PageForge revision id');
  return s;
}

function validateFolderId(id) {
  const s = String(id || 'root').trim();
  if (!PAGEFORGE_FOLDER_ID_RE.test(s)) throw new HttpError(400, 'invalid PageForge folder id');
  return s;
}

function validateTitle(title, fallback = 'Untitled') {
  if (typeof title !== 'string') return fallback;
  const cleaned = title
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

function validateDrawioXml(xml) {
  if (typeof xml !== 'string' || !xml.trim()) {
    throw new HttpError(400, 'diagram XML is required');
  }
  if (Buffer.byteLength(xml, 'utf8') > MAX_DRAWIO_BYTES) {
    throw new HttpError(413, `diagram XML exceeds ${MAX_DRAWIO_BYTES} bytes`);
  }
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
    throw new HttpError(400, 'DTD/ENTITY declarations are not allowed');
  }
  if (!/<(?:mxfile|mxGraphModel)[\s>]/i.test(xml)) {
    throw new HttpError(400, 'expected mxfile or mxGraphModel XML');
  }
  return xml;
}

function validateMermaidSource(source) {
  if (typeof source !== 'string' || !source.trim()) {
    throw new HttpError(400, 'Mermaid source is required');
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_MERMAID_BYTES) {
    throw new HttpError(413, `Mermaid source exceeds ${MAX_MERMAID_BYTES} bytes`);
  }
  return source;
}

export class PageforgeService {
  constructor({
    objects = null,
    bucketTemplate = '',
    pulseUrlTemplate = '',
    prefix = 'pageforge/',
    renders = null,
    audit = null,
  } = {}) {
    this.objects = objects;
    this.bucketTemplate = String(bucketTemplate || '');
    this.pulseUrlTemplate = String(pulseUrlTemplate || '');
    this.prefix = normalizePrefix(prefix);
    this.renders = renders;
    this.audit = audit;
  }

  get enabled() {
    return Boolean(this.objects && this.bucketTemplate.includes('{slug}'));
  }

  #bucketUrl(slug) {
    if (!this.enabled) {
      throw new HttpError(503, 'PageForge storage is not configured (SITE_BUCKET_TEMPLATE)');
    }
    return fillObjectUrl(this.bucketTemplate, { slug }).replace(/\/+$/, '');
  }

  #key(slug, rel) {
    return `${this.#bucketUrl(slug)}/${this.prefix}${rel}`;
  }

  #pulseOrigin(slug) {
    if (!this.pulseUrlTemplate?.includes('{slug}')) return '';
    return this.pulseUrlTemplate.replaceAll('{slug}', slug).replace(/\/+$/, '');
  }

  #links(slug, kind, id) {
    const path = `/pageforge/${kind}/${id}`;
    const origin = this.#pulseOrigin(slug);
    return { path, url: origin ? `${origin}${path}` : path };
  }

  async #readJsonVersioned(url) {
    const head = await this.objects.head(url);
    if (!head) return null;
    const got = await this.objects.get(url);
    if (!got) return null;
    return {
      value: JSON.parse(got.data.toString('utf8')),
      version: head.version !== null && head.version !== undefined ? String(head.version) : '',
    };
  }

  async #audit(slug, action, kind, actor, assetId, revId) {
    await this.audit?.append({
      slug,
      event: 'pageforge.write',
      actor,
      subject: kind,
      data: {
        action,
        kind,
        ...(assetId ? { assetId } : {}),
        ...(revId ? { revId } : {}),
      },
    });
  }

  async getFolders(slug) {
    const found = await this.#readJsonVersioned(this.#key(slug, 'folders/index.json'));
    if (found) return { folders: found.value.folders || [], version: found.version };
    return { folders: [], version: '' };
  }

  async createFolder(slug, body, actor) {
    const name = validateTitle(body?.name, '');
    if (!name) throw new HttpError(400, 'folder name is required');
    const parentId = validateFolderId(body?.parentId || 'root');
    const cur = await this.getFolders(slug);
    if (parentId !== 'root' && !cur.folders.some((f) => f.id === parentId)) {
      throw new HttpError(404, 'parent folder not found');
    }
    const now = new Date().toISOString();
    const folder = { id: slugifyId(name), name, parentId, createdAt: now, updatedAt: now };
    const next = { folders: [...cur.folders, folder] };
    try {
      await this.objects.put(this.#key(slug, 'folders/index.json'), JSON.stringify(next, null, 2), {
        contentType: 'application/json',
        ...(cur.version ? { ifMatch: cur.version } : { ifNoneMatch: true }),
      });
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new HttpError(409, 'folders were updated concurrently; please retry', {
          code: 'conflict',
        });
      }
      throw err;
    }
    await this.#audit(slug, 'folder.create', 'folders', actor, folder.id);
    return { folder };
  }

  async listAssets(slug, { folderId, kind, q } = {}) {
    if (kind && kind !== 'diagrams' && kind !== 'mermaid') {
      throw new HttpError(400, 'kind must be diagrams or mermaid');
    }
    const kinds = kind ? [kind] : ['diagrams', 'mermaid'];
    const out = [];
    for (const k of kinds) {
      const prefixUrl = this.#key(slug, `${k}/`);
      const items = await this.objects.list(prefixUrl, { limit: 500 });
      for (const item of items) {
        if (!item.key.endsWith('/current.json')) continue;
        const got = await this.objects.get(item.url);
        if (!got) continue;
        const ptr = JSON.parse(got.data.toString('utf8'));
        out.push({ ...ptr, ...this.#links(slug, k, ptr.id) });
      }
    }
    const needle = String(q || '')
      .trim()
      .toLowerCase();
    const assets = out
      .filter((a) => (folderId ? a.folderId === folderId : true))
      .filter((a) =>
        needle ? a.title.toLowerCase().includes(needle) || a.id.includes(needle) : true,
      )
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return { assets };
  }

  async moveAsset(slug, body, actor) {
    const kind = String(body?.kind || '');
    if (kind !== 'diagrams' && kind !== 'mermaid') {
      throw new HttpError(400, 'kind must be diagrams or mermaid');
    }
    const id = validateId(body?.id);
    const folderId = validateFolderId(body?.folderId || 'root');
    if (folderId !== 'root') {
      const { folders } = await this.getFolders(slug);
      if (!folders.some((f) => f.id === folderId)) {
        throw new HttpError(404, 'target folder not found');
      }
    }
    const ptrUrl = this.#key(slug, `${kind}/${id}/current.json`);
    const current = await this.#readJsonVersioned(ptrUrl);
    if (!current) throw new HttpError(404, `${kind} asset ${id} not found`);
    const next = { ...current.value, folderId, updatedAt: new Date().toISOString() };
    try {
      await this.objects.put(ptrUrl, JSON.stringify(next, null, 2), {
        contentType: 'application/json',
        ifMatch:
          typeof body?.expectedVersion === 'string' && body.expectedVersion
            ? body.expectedVersion
            : current.version,
      });
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new HttpError(409, 'asset was updated concurrently; please retry move', {
          code: 'conflict',
          currentRevId: current.value.currentRevId,
        });
      }
      throw err;
    }
    await this.#audit(slug, 'asset.move', kind, actor, id, next.currentRevId);
    return { asset: { ...next, ...this.#links(slug, kind, id) } };
  }

  async getDiagram(slug, idRaw) {
    const id = validateId(idRaw);
    const found = await this.#readJsonVersioned(this.#key(slug, `diagrams/${id}/current.json`));
    if (!found) throw new HttpError(404, `diagram ${id} not found`);
    const xmlGot = await this.objects.get(
      this.#key(slug, `diagrams/${id}/revisions/${validateRevId(found.value.currentRevId)}.drawio`),
    );
    if (!xmlGot) throw new HttpError(404, 'current diagram revision not found');
    return {
      diagram: { ...found.value, ...this.#links(slug, 'diagrams', id) },
      version: found.version,
      xml: xmlGot.data.toString('utf8'),
    };
  }

  async createDiagram(slug, body, actor) {
    const xml = validateDrawioXml(body?.xml);
    const title = validateTitle(body?.title, 'Untitled diagram');
    const folderId = validateFolderId(body?.folderId || 'root');
    const id = slugifyId(title);
    const revId = newRevId();
    const now = new Date().toISOString();
    const xmlBuf = Buffer.from(xml, 'utf8');
    const pngBuf =
      typeof body?.pngBase64 === 'string' && body.pngBase64
        ? Buffer.from(body.pngBase64, 'base64')
        : null;

    await this.objects.put(this.#key(slug, `diagrams/${id}/revisions/${revId}.drawio`), xmlBuf, {
      contentType: 'application/xml',
      ifNoneMatch: true,
    });
    if (pngBuf?.length) {
      await this.objects.put(this.#key(slug, `diagrams/${id}/revisions/${revId}.png`), pngBuf, {
        contentType: 'image/png',
        ifNoneMatch: true,
      });
    }
    const pointer = {
      id,
      kind: 'diagrams',
      title,
      folderId,
      currentRevId: revId,
      updatedAt: now,
      updatedBy: actor,
      revisions: [
        {
          revId,
          createdAt: now,
          createdBy: actor,
          bytes: xmlBuf.length,
          ...(typeof body?.note === 'string' && body.note ? { note: body.note.slice(0, 200) } : {}),
          ...(pngBuf?.length ? { hasPng: true } : {}),
        },
      ],
    };
    const put = await this.objects.put(
      this.#key(slug, `diagrams/${id}/current.json`),
      JSON.stringify(pointer, null, 2),
      { contentType: 'application/json', ifNoneMatch: true },
    );
    await this.#audit(slug, 'diagram.create', 'diagrams', actor, id, revId);
    return {
      diagram: { ...pointer, ...this.#links(slug, 'diagrams', id) },
      version: put?.version !== null && put?.version !== undefined ? String(put.version) : '',
      revId,
    };
  }

  async saveDiagram(slug, idRaw, body, actor) {
    const id = validateId(idRaw);
    const xml = validateDrawioXml(body?.xml);
    const expectedVersion = typeof body?.expectedVersion === 'string' ? body.expectedVersion : '';
    if (!expectedVersion) {
      throw new HttpError(400, 'expectedVersion is required for atomic save');
    }
    const revId = newRevId();
    const now = new Date().toISOString();
    const xmlBuf = Buffer.from(xml, 'utf8');
    const pngBuf =
      typeof body?.pngBase64 === 'string' && body.pngBase64
        ? Buffer.from(body.pngBase64, 'base64')
        : null;

    await this.objects.put(this.#key(slug, `diagrams/${id}/revisions/${revId}.drawio`), xmlBuf, {
      contentType: 'application/xml',
      ifNoneMatch: true,
    });
    if (pngBuf?.length) {
      await this.objects.put(this.#key(slug, `diagrams/${id}/revisions/${revId}.png`), pngBuf, {
        contentType: 'image/png',
        ifNoneMatch: true,
      });
    }
    const ptrUrl = this.#key(slug, `diagrams/${id}/current.json`);
    const current = await this.#readJsonVersioned(ptrUrl);
    if (!current) throw new HttpError(404, `diagram ${id} not found`);

    const next = {
      ...current.value,
      title:
        typeof body?.title === 'string'
          ? validateTitle(body.title, current.value.title)
          : current.value.title,
      currentRevId: revId,
      updatedAt: now,
      updatedBy: actor,
      revisions: [
        {
          revId,
          createdAt: now,
          createdBy: actor,
          bytes: xmlBuf.length,
          ...(typeof body?.note === 'string' && body.note ? { note: body.note.slice(0, 200) } : {}),
          ...(pngBuf?.length ? { hasPng: true } : {}),
        },
        ...(current.value.revisions || []),
      ].slice(0, RETENTION_MAX_REVISIONS),
    };
    let put;
    try {
      put = await this.objects.put(ptrUrl, JSON.stringify(next, null, 2), {
        contentType: 'application/json',
        ifMatch: expectedVersion,
      });
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new HttpError(
          409,
          'diagram was modified concurrently; your draft revision was preserved',
          { code: 'conflict', currentRevId: current.value.currentRevId, savedRevId: revId },
        );
      }
      throw err;
    }
    await this.#audit(slug, 'diagram.save', 'diagrams', actor, id, revId);
    return {
      diagram: { ...next, ...this.#links(slug, 'diagrams', id) },
      version: put?.version !== null && put?.version !== undefined ? String(put.version) : '',
      revId,
    };
  }

  async getMermaid(slug, idRaw) {
    const id = validateId(idRaw);
    const found = await this.#readJsonVersioned(this.#key(slug, `mermaid/${id}/current.json`));
    if (!found) throw new HttpError(404, `mermaid asset ${id} not found`);
    const srcGot = await this.objects.get(
      this.#key(slug, `mermaid/${id}/revisions/${validateRevId(found.value.currentRevId)}.mmd`),
    );
    if (!srcGot) throw new HttpError(404, 'current mermaid revision not found');
    return {
      mermaid: { ...found.value, ...this.#links(slug, 'mermaid', id) },
      version: found.version,
      source: srcGot.data.toString('utf8'),
    };
  }

  async #renderMermaidMedia(slug, source, actor, { svgBuf, pngBuf }) {
    if (pngBuf?.length || !this.renders?.enabled) return { svgBuf, pngBuf };
    try {
      const res = await this.renders.diagram(
        slug,
        { source, format: 'svg', scale: 2, includeArtifact: true, includePreview: true },
        { actor, caller: 'agent' },
      );
      if (
        !svgBuf?.length &&
        res?.artifact?.mimeType === 'image/svg+xml' &&
        typeof res.artifact.base64 === 'string'
      ) {
        svgBuf = Buffer.from(res.artifact.base64, 'base64');
      }
      if (
        !pngBuf?.length &&
        res?.preview?.mimeType === 'image/png' &&
        typeof res.preview.base64 === 'string'
      ) {
        pngBuf = Buffer.from(res.preview.base64, 'base64');
      } else if (
        !pngBuf?.length &&
        res?.artifact?.mimeType === 'image/png' &&
        typeof res.artifact.base64 === 'string'
      ) {
        pngBuf = Buffer.from(res.artifact.base64, 'base64');
      }
      return { svgBuf, pngBuf };
    } catch {
      return { svgBuf, pngBuf };
    }
  }

  async createMermaid(slug, body, actor) {
    const source = validateMermaidSource(body?.source);
    const title = validateTitle(body?.title, 'Untitled Mermaid diagram');
    const folderId = validateFolderId(body?.folderId || 'root');
    const id = slugifyId(title);
    const revId = newRevId();
    const now = new Date().toISOString();
    const srcBuf = Buffer.from(source, 'utf8');
    let svgBuf = typeof body?.svg === 'string' && body.svg ? Buffer.from(body.svg, 'utf8') : null;
    let pngBuf =
      typeof body?.pngBase64 === 'string' && body.pngBase64
        ? Buffer.from(body.pngBase64, 'base64')
        : null;
    ({ svgBuf, pngBuf } = await this.#renderMermaidMedia(slug, source, actor, { svgBuf, pngBuf }));

    await this.objects.put(this.#key(slug, `mermaid/${id}/revisions/${revId}.mmd`), srcBuf, {
      contentType: 'text/plain; charset=utf-8',
      ifNoneMatch: true,
    });
    if (svgBuf?.length) {
      await this.objects.put(this.#key(slug, `mermaid/${id}/revisions/${revId}.svg`), svgBuf, {
        contentType: 'image/svg+xml',
        ifNoneMatch: true,
      });
    }
    if (pngBuf?.length) {
      await this.objects.put(this.#key(slug, `mermaid/${id}/revisions/${revId}.png`), pngBuf, {
        contentType: 'image/png',
        ifNoneMatch: true,
      });
    }
    const pointer = {
      id,
      kind: 'mermaid',
      title,
      folderId,
      currentRevId: revId,
      updatedAt: now,
      updatedBy: actor,
      revisions: [
        {
          revId,
          createdAt: now,
          createdBy: actor,
          bytes: srcBuf.length,
          ...(typeof body?.note === 'string' && body.note ? { note: body.note.slice(0, 200) } : {}),
          ...(svgBuf?.length ? { hasSvg: true } : {}),
          ...(pngBuf?.length ? { hasPng: true } : {}),
        },
      ],
    };
    const put = await this.objects.put(
      this.#key(slug, `mermaid/${id}/current.json`),
      JSON.stringify(pointer, null, 2),
      { contentType: 'application/json', ifNoneMatch: true },
    );
    await this.#audit(slug, 'mermaid.create', 'mermaid', actor, id, revId);
    return {
      mermaid: { ...pointer, ...this.#links(slug, 'mermaid', id) },
      version: put?.version !== null && put?.version !== undefined ? String(put.version) : '',
      revId,
    };
  }

  async saveMermaid(slug, idRaw, body, actor) {
    const id = validateId(idRaw);
    const source = validateMermaidSource(body?.source);
    const expectedVersion = typeof body?.expectedVersion === 'string' ? body.expectedVersion : '';
    if (!expectedVersion) {
      throw new HttpError(400, 'expectedVersion is required for atomic save');
    }
    const revId = newRevId();
    const now = new Date().toISOString();
    const srcBuf = Buffer.from(source, 'utf8');
    let svgBuf = typeof body?.svg === 'string' && body.svg ? Buffer.from(body.svg, 'utf8') : null;
    let pngBuf =
      typeof body?.pngBase64 === 'string' && body.pngBase64
        ? Buffer.from(body.pngBase64, 'base64')
        : null;
    ({ svgBuf, pngBuf } = await this.#renderMermaidMedia(slug, source, actor, { svgBuf, pngBuf }));

    await this.objects.put(this.#key(slug, `mermaid/${id}/revisions/${revId}.mmd`), srcBuf, {
      contentType: 'text/plain; charset=utf-8',
      ifNoneMatch: true,
    });
    if (svgBuf?.length) {
      await this.objects.put(this.#key(slug, `mermaid/${id}/revisions/${revId}.svg`), svgBuf, {
        contentType: 'image/svg+xml',
        ifNoneMatch: true,
      });
    }
    if (pngBuf?.length) {
      await this.objects.put(this.#key(slug, `mermaid/${id}/revisions/${revId}.png`), pngBuf, {
        contentType: 'image/png',
        ifNoneMatch: true,
      });
    }
    const ptrUrl = this.#key(slug, `mermaid/${id}/current.json`);
    const current = await this.#readJsonVersioned(ptrUrl);
    if (!current) throw new HttpError(404, `mermaid asset ${id} not found`);

    const next = {
      ...current.value,
      title:
        typeof body?.title === 'string'
          ? validateTitle(body.title, current.value.title)
          : current.value.title,
      currentRevId: revId,
      updatedAt: now,
      updatedBy: actor,
      revisions: [
        {
          revId,
          createdAt: now,
          createdBy: actor,
          bytes: srcBuf.length,
          ...(typeof body?.note === 'string' && body.note ? { note: body.note.slice(0, 200) } : {}),
          ...(svgBuf?.length ? { hasSvg: true } : {}),
          ...(pngBuf?.length ? { hasPng: true } : {}),
        },
        ...(current.value.revisions || []),
      ].slice(0, RETENTION_MAX_REVISIONS),
    };
    let put;
    try {
      put = await this.objects.put(ptrUrl, JSON.stringify(next, null, 2), {
        contentType: 'application/json',
        ifMatch: expectedVersion,
      });
    } catch (err) {
      if (isPreconditionFailed(err)) {
        throw new HttpError(
          409,
          'mermaid diagram was modified concurrently; your draft revision was preserved',
          { code: 'conflict', currentRevId: current.value.currentRevId, savedRevId: revId },
        );
      }
      throw err;
    }
    await this.#audit(slug, 'mermaid.save', 'mermaid', actor, id, revId);
    return {
      mermaid: { ...next, ...this.#links(slug, 'mermaid', id) },
      version: put?.version !== null && put?.version !== undefined ? String(put.version) : '',
      revId,
    };
  }

  async exportAsset(
    slug,
    kindRaw,
    idRaw,
    { format: formatRaw = 'png', actor = 'system', render = null } = {},
  ) {
    const kind = String(kindRaw || '').trim();
    if (kind !== 'diagrams' && kind !== 'mermaid') {
      throw new HttpError(400, 'kind must be diagrams or mermaid');
    }
    const id = validateId(idRaw);
    const format = String(formatRaw || 'png')
      .trim()
      .toLowerCase();
    if (format !== 'png' && format !== 'svg') {
      throw new HttpError(400, `${kind} export only supports format=png or format=svg`);
    }
    const ptrUrl = this.#key(slug, `${kind}/${id}/current.json`);
    const found = await this.#readJsonVersioned(ptrUrl);
    if (!found) throw new HttpError(404, `${kind} asset ${id} not found`);
    const revId = validateRevId(found.value.currentRevId);
    const contentType = format === 'svg' ? 'image/svg+xml' : 'image/png';
    const mediaKey = this.#key(slug, `${kind}/${id}/revisions/${revId}.${format}`);
    const existing = await this.objects.get(mediaKey);
    let buf = existing?.data ? Buffer.from(existing.data) : null;

    if (!buf?.length) {
      if (!render && !this.renders?.enabled) {
        throw new HttpError(
          404,
          `exported ${format.toUpperCase()} for ${kind}/${id} revision ${revId} is missing and render service is not configured`,
        );
      }
      const sourceExt = kind === 'diagrams' ? 'drawio' : 'mmd';
      const sourceGot = await this.objects.get(
        this.#key(slug, `${kind}/${id}/revisions/${revId}.${sourceExt}`),
      );
      if (!sourceGot) {
        throw new HttpError(404, `current ${kind} revision ${revId} source not found`);
      }
      const sourceText = sourceGot.data.toString('utf8');
      const renderKind = kind === 'diagrams' ? 'drawio' : 'diagram';
      const renderBody =
        kind === 'diagrams'
          ? {
              xml: sourceText,
              format,
              scale: 2,
              includeArtifact: true,
              includePreview: false,
            }
          : {
              source: sourceText,
              format,
              scale: 2,
              includeArtifact: true,
              includePreview: format === 'svg',
            };
      const rendered = render
        ? await render(renderKind, renderBody)
        : await this.renders[renderKind](slug, renderBody, { actor, caller: 'agent' });
      const artifactBase64 =
        rendered?.artifact?.mimeType === contentType && typeof rendered.artifact.base64 === 'string'
          ? rendered.artifact.base64
          : null;
      const previewBase64 =
        format === 'png' &&
        rendered?.preview?.mimeType === 'image/png' &&
        typeof rendered.preview.base64 === 'string'
          ? rendered.preview.base64
          : null;
      const base64 = artifactBase64 || previewBase64;
      if (!base64) {
        throw new HttpError(502, `render service returned no ${format.toUpperCase()} output`);
      }
      buf = Buffer.from(base64, 'base64');
      if (!buf.length) {
        throw new HttpError(502, `render service returned empty ${format.toUpperCase()} output`);
      }
      if (buf.length > MAX_EXPORT_BYTES) {
        throw new HttpError(
          413,
          `exported ${format.toUpperCase()} exceeds ${MAX_EXPORT_BYTES} bytes`,
        );
      }
      try {
        await this.objects.put(mediaKey, buf, { contentType, ifNoneMatch: true });
      } catch (err) {
        if (!isPreconditionFailed(err)) throw err;
      }
    }

    if (buf.length > MAX_EXPORT_BYTES) {
      throw new HttpError(
        413,
        `exported ${format.toUpperCase()} exceeds ${MAX_EXPORT_BYTES} bytes`,
      );
    }
    const { path, url: canonicalUrl } = this.#links(slug, kind, id);
    return {
      kind,
      id,
      revId,
      format,
      contentType,
      bytes: buf.length,
      canonicalUrl,
      path,
      dataBase64: buf.toString('base64'),
    };
  }

  resolveUrl(slug, input) {
    const raw = String(input || '').trim();
    if (!raw) throw new HttpError(400, 'url is required');
    let pathname = raw;
    if (/^https?:\/\//i.test(raw)) {
      let parsed;
      try {
        parsed = new URL(raw);
      } catch {
        throw new HttpError(400, 'invalid URL');
      }
      const expectedOrigin = this.#pulseOrigin(slug);
      if (expectedOrigin && parsed.origin !== new URL(expectedOrigin).origin) {
        throw new HttpError(403, 'URL does not belong to this tenant Pulse origin');
      }
      pathname = parsed.pathname;
    }
    const m = /^\/pageforge\/(diagrams|mermaid)\/([a-z0-9][a-z0-9-]{2,62})\/?$/.exec(pathname);
    if (!m) throw new HttpError(400, 'not a recognized PageForge asset URL');
    return { kind: m[1], id: m[2], ...this.#links(slug, m[1], m[2]) };
  }
}
