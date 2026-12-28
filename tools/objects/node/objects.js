// Object storage (plan unit A3): one interface over Cloud Storage and Azure Blob Storage, SDK-free.
//
//   const objects = createObjects({ token: (scope) => identity.token(scope) });
//   await objects.put('az://stax1/acme-audit/audit/x.jsonl', body, { contentType, ifNoneMatch: true });
//
// Every call takes an object URL (url.js: gs://<bucket>/<key> or az://<account>/<container>/<key>; a bare bucket
// name means gs://) and the scheme picks the implementation, so one process can hold both. Tokens come from the
// A2 identity provider's `token('objects')` (the metadata server or STS on GCP, Entra Workload Identity on Azure).
//
//   get(url, { range })            -> { data: Buffer, contentType, size } | null (404)
//   put(url, body, { contentType, cacheControl, ifNoneMatch, ifMatch })  -> { url, version }
//                                     ifNoneMatch: append-only (create, never overwrite); ifMatch: only over that
//                                     version (GCS generation, Blob ETag); a lost precondition is 409/412
//                                     (isPreconditionFailed)
//   putStream(url, source, { contentType, chunkBytes, retries }) -> { url, bytes, sha256, version }
//   delete(url, { ifMatch })       -> true | false (404)
//   list(prefixUrl, { limit })     -> [{ url, key, size, updated, contentType, md5, version }]
//   exists(url)                    -> boolean
//   head(url)                      -> { size, contentType, etag, updated, md5, version } | null
// `md5` is the base64 MD5 the store keeps (GCS md5Hash, Blob Content-MD5; absent for composed or block-list objects).
//
// gcs   Cloud Storage JSON API: media upload (ifGenerationMatch=0 for append-only), resumable upload sessions for
//       streams (chunks in multiples of 256 KiB, resend from the committed offset, cancel on a failed source).
// blob  Blob REST, x-ms-version 2024-11-04: Put Blob single-shot (<= 5000 MiB), Put Block + Put Block List for
//       streams (a failed source commits nothing; uncommitted blocks expire on their own), Get Blob with range,
//       Delete Blob, List Blobs (prefix + marker paging), If-None-Match: * for append-only writes.
// Canonical copy: tools/objects/node/objects.js; every service copy is byte-identical (tools/objects/test.sh).

import { createHash } from 'node:crypto';
import { parseObjectUrl } from './url.js';

export const BLOB_API_VERSION = '2024-11-04';
export const GCS_ENDPOINT = 'https://storage.googleapis.com';
export const BLOB_ENDPOINT_TEMPLATE = 'https://{account}.blob.core.windows.net';
/** GCS resumable uploads accept intermediate chunks only in multiples of 256 KiB. */
export const CHUNK_UNIT = 256 * 1024;
export const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
export const BLOB_MAX_PUT_BYTES = 5000 * 1024 * 1024;
export const BLOB_MAX_BLOCK_BYTES = 4000 * 1024 * 1024;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const retryable = (status) => status === 408 || status === 429 || status >= 500;
const backoff = (attempt) => Math.min(30_000, 1000 * 2 ** attempt);

/** True for a lost write/delete precondition: GCS 412, Blob 412 (If-Match) or 409 BlobAlreadyExists (If-None-Match). */
export function isPreconditionFailed(err) {
  return (
    err?.status === 412 || (err?.status === 409 && (!err.code || err.code === 'BlobAlreadyExists'))
  );
}

function storageError(message, status, code) {
  const err = new Error(message);
  if (status !== undefined) err.status = status;
  if (code) err.code = code;
  return err;
}

/** A response header; tolerant of fetch doubles without a Headers object. */
const header = (res, name) =>
  typeof res?.headers?.get === 'function' ? res.headers.get(name) : null;

async function snippet(res) {
  return (await res.text().catch(() => '')).slice(0, 200);
}

function toBuffer(body) {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(String(body ?? ''));
}

function rangeHeader(range) {
  if (!range) return null;
  const start = Number(range.start || 0);
  return range.end === undefined || range.end === null
    ? `bytes=${start}-`
    : `bytes=${start}-${Number(range.end)}`;
}

/** Re-chunks an async iterable of buffers into pieces of exactly `size` bytes (the last one may be shorter). */
async function* chunked(source, size, onBytes) {
  let pending = [];
  let pendingBytes = 0;
  for await (const piece of source) {
    const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
    onBytes(chunk);
    pending.push(chunk);
    pendingBytes += chunk.length;
    while (pendingBytes >= size) {
      const all = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      yield { body: all.subarray(0, size), last: false };
      const rest = all.subarray(size);
      pending = rest.length ? [rest] : [];
      pendingBytes = rest.length;
    }
  }
  yield {
    body: pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes),
    last: true,
  };
}

export class GcsObjects {
  constructor({ token, fetchImpl = fetch, endpoint = GCS_ENDPOINT, sleep = sleepMs } = {}) {
    this.token = token;
    this.fetch = fetchImpl;
    this.endpoint = String(endpoint || GCS_ENDPOINT).replace(/\/+$/, '');
    this.sleep = sleep;
  }

  objectUrl(p) {
    return `${this.endpoint}/storage/v1/b/${encodeURIComponent(p.bucket)}/o/${encodeURIComponent(p.key)}`;
  }

  async authed(url, init = {}) {
    const token = await this.token('objects');
    return this.fetch(url, {
      ...init,
      headers: { ...(init.headers || {}), authorization: `Bearer ${token}` },
    });
  }

  async put(
    url,
    body,
    {
      contentType = 'application/octet-stream',
      cacheControl = null,
      ifNoneMatch = false,
      ifMatch = null,
    } = {},
  ) {
    const p = parseObjectUrl(url);
    const buf = toBuffer(body);
    const cond = ifNoneMatch
      ? '&ifGenerationMatch=0'
      : ifMatch !== null && ifMatch !== undefined
        ? `&ifGenerationMatch=${encodeURIComponent(String(ifMatch))}`
        : '';
    let res;
    if (cacheControl) {
      // Object metadata (cacheControl) needs a multipart upload; media uploads carry only the body.
      const boundary = `axle${createHash('sha256').update(`${Date.now()}${Math.random()}`).digest('hex').slice(0, 24)}`;
      const meta = JSON.stringify({ name: p.key, contentType, cacheControl });
      const head = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
      );
      const tail = Buffer.from(`\r\n--${boundary}--`);
      const target = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(p.bucket)}/o?uploadType=multipart${cond}`;
      res = await this.authed(target, {
        method: 'POST',
        headers: { 'content-type': `multipart/related; boundary=${boundary}` },
        body: Buffer.concat([head, buf, tail]),
      });
    } else {
      const target = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(p.bucket)}/o?uploadType=media&name=${encodeURIComponent(p.key)}${cond}`;
      res = await this.authed(target, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: buf,
      });
    }
    if (!res.ok)
      throw storageError(
        `gcs put gs://${p.bucket}/${p.key} -> ${res.status} ${await snippet(res)}`.trim(),
        res.status,
      );
    const meta = await res.json().catch(() => ({}));
    return { url: `gs://${p.bucket}/${p.key}`, version: meta?.generation ?? null };
  }

  async get(url, { range = null } = {}) {
    const p = parseObjectUrl(url);
    const r = rangeHeader(range);
    const res = await this.authed(
      `${this.objectUrl(p)}?alt=media`,
      r ? { headers: { range: r } } : {},
    );
    if (res.status === 404) return null;
    if (!res.ok)
      throw storageError(`gcs get gs://${p.bucket}/${p.key} -> ${res.status}`, res.status);
    const data = Buffer.from(await res.arrayBuffer());
    return { data, contentType: header(res, 'content-type') || '', size: data.length };
  }

  async head(url) {
    const p = parseObjectUrl(url);
    const res = await this.authed(this.objectUrl(p));
    if (res.status === 404) return null;
    if (!res.ok)
      throw storageError(`gcs head gs://${p.bucket}/${p.key} -> ${res.status}`, res.status);
    const m = await res.json();
    return {
      size: Number(m.size || 0),
      contentType: m.contentType || '',
      etag: m.etag || null,
      updated: m.updated || null,
      md5: m.md5Hash || null,
      version: m.generation ?? null,
    };
  }

  async exists(url) {
    return (await this.head(url)) !== null;
  }

  async delete(url, { ifMatch = null } = {}) {
    const p = parseObjectUrl(url);
    const cond =
      ifMatch !== null && ifMatch !== undefined
        ? `?ifGenerationMatch=${encodeURIComponent(String(ifMatch))}`
        : '';
    const res = await this.authed(`${this.objectUrl(p)}${cond}`, { method: 'DELETE' });
    if (res.status === 404) return false;
    if (!res.ok)
      throw storageError(`gcs delete gs://${p.bucket}/${p.key} -> ${res.status}`, res.status);
    return true;
  }

  async list(prefixUrl, { limit = Infinity } = {}) {
    const p = parseObjectUrl(prefixUrl);
    const out = [];
    let pageToken = '';
    do {
      const q = new URLSearchParams({
        prefix: p.key,
        maxResults: String(Math.min(1000, Math.max(1, limit - out.length))),
      });
      if (pageToken) q.set('pageToken', pageToken);
      const res = await this.authed(
        `${this.endpoint}/storage/v1/b/${encodeURIComponent(p.bucket)}/o?${q}`,
      );
      if (!res.ok)
        throw storageError(`gcs list gs://${p.bucket}/${p.key} -> ${res.status}`, res.status);
      const body = await res.json();
      for (const it of body.items || []) {
        out.push({
          url: `gs://${p.bucket}/${it.name}`,
          key: it.name,
          size: Number(it.size || 0),
          updated: it.updated || null,
          contentType: it.contentType || '',
          md5: it.md5Hash || null,
          version: it.generation ?? null,
        });
        if (out.length >= limit) return out;
      }
      pageToken = body.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  /**
   * Stream an unknown-length body into GCS with a resumable upload
   * (https://cloud.google.com/storage/docs/performing-resumable-uploads):
   * one session, chunks of `chunkBytes` PUT with Content-Range, the last one
   * carrying the total. Only the current chunk is held in memory and nothing
   * touches disk. A transient failure (network, 408/429/5xx) re-queries the
   * session and resends from the committed offset; a 4xx is final. If the
   * source throws the session is cancelled and no object is ever finalized.
   */
  async putStream(
    url,
    source,
    {
      contentType = 'application/octet-stream',
      chunkBytes = DEFAULT_CHUNK_BYTES,
      retries = 5,
    } = {},
  ) {
    if (!Number.isInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes % CHUNK_UNIT !== 0) {
      throw new Error(
        `chunkBytes must be a positive multiple of ${CHUNK_UNIT} (got ${chunkBytes})`,
      );
    }
    const p = parseObjectUrl(url);
    const uri = `gs://${p.bucket}/${p.key}`;
    const token = await this.token('objects');
    const initUrl = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(p.bucket)}/o?uploadType=resumable&name=${encodeURIComponent(p.key)}`;
    const init = await this.fetch(initUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-type': contentType,
      },
      body: '{}',
    });
    if (!init.ok)
      throw storageError(
        `resumable upload ${uri} -> ${init.status} ${await snippet(init)}`,
        init.status,
      );
    const session = header(init, 'location');
    if (!session) throw new Error(`resumable upload ${uri}: no session URI`);

    const hash = createHash('sha256');
    let offset = 0;
    try {
      for await (const { body, last } of chunked(source, chunkBytes, (c) => hash.update(c))) {
        if (!last) {
          await this.putChunk(session, uri, body, offset, null, retries);
          offset += body.length;
          continue;
        }
        // The source has drained (and, for tar, exited cleanly): finalize with the total.
        const total = offset + body.length;
        const meta = await this.putChunk(session, uri, body, offset, total, retries);
        if (meta && meta.size !== undefined && Number(meta.size) !== total) {
          throw new Error(`resumable upload ${uri}: GCS reports ${meta.size} bytes, sent ${total}`);
        }
        return {
          url: uri,
          bytes: total,
          sha256: hash.digest('hex'),
          version: meta?.generation ?? null,
        };
      }
      throw new Error(`resumable upload ${uri}: the source ended without a final chunk`);
    } catch (err) {
      await this.cancelSession(session, token);
      throw err;
    }
  }

  /** PUT one chunk; `total === null` for intermediate chunks (expect 308), otherwise the final one (expect 200/201 + metadata). */
  async putChunk(session, uri, body, start, total, retries) {
    let buf = body;
    let at = start;
    for (let attempt = 0; ; attempt++) {
      const end = at + buf.length - 1;
      const range = buf.length ? `bytes ${at}-${end}/${total ?? '*'}` : `bytes */${total}`;
      let res;
      let failure;
      try {
        res = await this.fetch(session, {
          method: 'PUT',
          headers: { 'content-range': range, 'content-type': 'application/octet-stream' },
          body: buf,
        });
        if (total === null && res.status === 308) return null;
        if (total !== null && (res.status === 200 || res.status === 201))
          return await res.json().catch(() => ({}));
        failure = storageError(
          `resumable upload ${uri} chunk ${range} -> ${res.status} ${await snippet(res)}`,
          res.status,
        );
        if (!retryable(res.status) && res.status !== 308) throw failure;
      } catch (err) {
        if (err.status && !retryable(err.status) && err.status !== 308) throw err;
        failure = err;
      }
      if (attempt >= retries) throw failure;
      await this.sleep(backoff(attempt));
      const status = await this.queryStatus(session, uri);
      if (status.complete) {
        if (total === null)
          throw new Error(
            `resumable upload ${uri}: GCS finalized the object before the last chunk`,
          );
        return status.meta;
      }
      const committed = status.committed;
      if (committed >= at + buf.length) {
        if (total === null) return null;
        buf = buf.subarray(buf.length);
        at = committed;
        continue; // resend an empty final request with the total
      }
      if (committed < at)
        throw new Error(
          `resumable upload ${uri}: GCS committed ${committed} bytes, below chunk start ${at}; cannot resend`,
        );
      buf = buf.subarray(committed - at);
      at = committed;
    }
  }

  /** Ask GCS how much of the session it holds: { complete, committed, meta }. */
  async queryStatus(session, uri) {
    const res = await this.fetch(session, {
      method: 'PUT',
      headers: { 'content-range': 'bytes */*', 'content-length': '0' },
    });
    if (res.status === 200 || res.status === 201)
      return { complete: true, committed: null, meta: await res.json().catch(() => ({})) };
    if (res.status !== 308)
      throw storageError(`resumable upload ${uri} status -> ${res.status}`, res.status);
    const m = /bytes=0-(\d+)/.exec(header(res, 'range') || '');
    return { complete: false, committed: m ? Number(m[1]) + 1 : 0, meta: null };
  }

  async cancelSession(session, token) {
    try {
      await this.fetch(session, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}`, 'content-length': '0' },
      });
    } catch {
      /* best effort: an abandoned session expires on its own after a week and never becomes an object */
    }
  }
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s) =>
  String(s).replace(/&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g, (_, e) =>
    e[0] === '#'
      ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
      : XML_ENTITIES[e],
  );
const xmlTag = (xml, tag) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? unxml(m[1]) : '';
};

export class BlobObjects {
  constructor({
    token,
    fetchImpl = fetch,
    endpoint = BLOB_ENDPOINT_TEMPLATE,
    sleep = sleepMs,
    now = Date.now,
  } = {}) {
    this.token = token;
    this.fetch = fetchImpl;
    this.endpoint = String(endpoint || BLOB_ENDPOINT_TEMPLATE).replace(/\/+$/, '');
    this.sleep = sleep;
    this.now = now;
  }

  base(account) {
    return this.endpoint.includes('{account}')
      ? this.endpoint.replaceAll('{account}', account)
      : `${this.endpoint}/${account}`;
  }

  blobUrl(p) {
    return `${this.base(p.account)}/${p.container}/${p.key.split('/').map(encodeURIComponent).join('/')}`;
  }

  async req(method, url, { headers = {}, body } = {}) {
    const token = await this.token('objects');
    return this.fetch(url, {
      method,
      headers: {
        ...headers,
        authorization: `Bearer ${token}`,
        'x-ms-version': BLOB_API_VERSION,
        'x-ms-date': new Date(this.now()).toUTCString(),
      },
      ...(body !== undefined ? { body } : {}),
    });
  }

  async fail(op, url, res) {
    return storageError(
      `blob ${op} ${url} -> ${res.status} ${await snippet(res)}`.trim(),
      res.status,
      header(res, 'x-ms-error-code') || undefined,
    );
  }

  async put(
    url,
    body,
    {
      contentType = 'application/octet-stream',
      cacheControl = null,
      ifNoneMatch = false,
      ifMatch = null,
    } = {},
  ) {
    const p = parseObjectUrl(url);
    const buf = toBuffer(body);
    if (buf.length > BLOB_MAX_PUT_BYTES)
      throw new Error(
        `blob put ${url}: ${buf.length} bytes is over the single-shot limit; use putStream`,
      );
    const headers = { 'x-ms-blob-type': 'BlockBlob', 'content-type': contentType };
    if (cacheControl) headers['x-ms-blob-cache-control'] = cacheControl;
    if (ifNoneMatch) headers['if-none-match'] = '*';
    else if (ifMatch !== null && ifMatch !== undefined) headers['if-match'] = String(ifMatch);
    const res = await this.req('PUT', this.blobUrl(p), { headers, body: buf });
    if (res.status !== 201 && !res.ok) throw await this.fail('put', `${p.root}/${p.key}`, res);
    return { url: `${p.root}/${p.key}`, version: header(res, 'etag') || null };
  }

  async get(url, { range = null } = {}) {
    const p = parseObjectUrl(url);
    const r = rangeHeader(range);
    const res = await this.req('GET', this.blobUrl(p), { headers: r ? { 'x-ms-range': r } : {} });
    if (res.status === 404) return null;
    if (!res.ok) throw await this.fail('get', `${p.root}/${p.key}`, res);
    const data = Buffer.from(await res.arrayBuffer());
    return { data, contentType: header(res, 'content-type') || '', size: data.length };
  }

  async head(url) {
    const p = parseObjectUrl(url);
    const res = await this.req('HEAD', this.blobUrl(p));
    if (res.status === 404) return null;
    if (!res.ok) throw storageError(`blob head ${p.root}/${p.key} -> ${res.status}`, res.status);
    const lm = header(res, 'last-modified');
    const etag = header(res, 'etag') || null;
    return {
      size: Number(header(res, 'content-length') || 0),
      contentType: header(res, 'content-type') || '',
      etag,
      updated: lm ? new Date(lm).toISOString() : null,
      md5: header(res, 'content-md5') || null,
      version: etag,
    };
  }

  async exists(url) {
    return (await this.head(url)) !== null;
  }

  async delete(url, { ifMatch = null } = {}) {
    const p = parseObjectUrl(url);
    const res = await this.req(
      'DELETE',
      this.blobUrl(p),
      ifMatch !== null && ifMatch !== undefined ? { headers: { 'if-match': String(ifMatch) } } : {},
    );
    if (res.status === 404) return false;
    if (!res.ok) throw await this.fail('delete', `${p.root}/${p.key}`, res);
    return true;
  }

  async list(prefixUrl, { limit = Infinity } = {}) {
    const p = parseObjectUrl(prefixUrl);
    const out = [];
    let marker = '';
    do {
      const q = new URLSearchParams({
        restype: 'container',
        comp: 'list',
        prefix: p.key,
        maxresults: String(Math.min(5000, Math.max(1, limit - out.length))),
      });
      if (marker) q.set('marker', marker);
      const res = await this.req('GET', `${this.base(p.account)}/${p.container}?${q}`);
      if (!res.ok) throw await this.fail('list', `${p.root}/${p.key}`, res);
      const xml = await res.text();
      for (const [, blob] of xml.matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)) {
        const key = xmlTag(blob, 'Name');
        const lm = xmlTag(blob, 'Last-Modified');
        out.push({
          url: `${p.root}/${key}`,
          key,
          size: Number(xmlTag(blob, 'Content-Length') || 0),
          updated: lm ? new Date(lm).toISOString() : null,
          contentType: xmlTag(blob, 'Content-Type'),
          md5: xmlTag(blob, 'Content-MD5') || null,
          version: xmlTag(blob, 'Etag') || null,
        });
        if (out.length >= limit) return out;
      }
      marker = xmlTag(xml, 'NextMarker');
    } while (marker);
    return out;
  }

  /**
   * Stream an unknown-length body as a block blob: each `chunkBytes` piece is a Put Block (Content-MD5, retried on
   * network/408/429/5xx), then one Put Block List commits them in order. Nothing is visible until the commit; a
   * source that throws leaves only uncommitted blocks, which the service discards after seven days.
   */
  async putStream(
    url,
    source,
    {
      contentType = 'application/octet-stream',
      chunkBytes = DEFAULT_CHUNK_BYTES,
      retries = 5,
      ifNoneMatch = false,
    } = {},
  ) {
    if (!Number.isInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes > BLOB_MAX_BLOCK_BYTES) {
      throw new Error(
        `chunkBytes must be a positive integer up to ${BLOB_MAX_BLOCK_BYTES} (got ${chunkBytes})`,
      );
    }
    const p = parseObjectUrl(url);
    const uri = `${p.root}/${p.key}`;
    const target = this.blobUrl(p);
    const hash = createHash('sha256');
    const ids = [];
    let bytes = 0;
    for await (const { body, last } of chunked(source, chunkBytes, (c) => hash.update(c))) {
      if (last && !body.length) break; // an empty source commits an empty block list (an empty blob)
      const id = Buffer.from(`axle-block-${String(ids.length).padStart(8, '0')}`).toString(
        'base64',
      );
      const md5 = createHash('md5').update(body).digest('base64');
      await this.withRetry(`put block ${ids.length}`, uri, retries, () =>
        this.req('PUT', `${target}?comp=block&blockid=${encodeURIComponent(id)}`, {
          headers: { 'content-md5': md5 },
          body,
        }),
      );
      ids.push(id);
      bytes += body.length;
    }
    const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map((id) => `<Latest>${id}</Latest>`).join('')}</BlockList>`;
    const headers = { 'content-type': 'application/xml', 'x-ms-blob-content-type': contentType };
    if (ifNoneMatch) headers['if-none-match'] = '*';
    const res = await this.withRetry('put block list', uri, retries, () =>
      this.req('PUT', `${target}?comp=blocklist`, { headers, body: xml }),
    );
    return { url: uri, bytes, sha256: hash.digest('hex'), version: header(res, 'etag') || null };
  }

  async withRetry(op, uri, retries, send) {
    for (let attempt = 0; ; attempt++) {
      let failure;
      try {
        const res = await send();
        if (res.ok) return res;
        failure = await this.fail(op, uri, res);
        if (!retryable(res.status)) throw failure;
      } catch (err) {
        if (err.status && !retryable(err.status)) throw err;
        failure = err;
      }
      if (attempt >= retries) throw failure;
      await this.sleep(backoff(attempt));
    }
  }
}

/** Dispatches by URL scheme: gs:// to Cloud Storage, az:// to Blob Storage. */
export class Objects {
  /**
   * @param {object} o
   * @param {(scope: string) => Promise<string>} o.token the identity provider's token(scope)
   * @param {string} [o.gcsEndpoint] Cloud Storage endpoint (tests)
   * @param {string} [o.blobEndpoint] Blob endpoint; `{account}` is replaced (sovereign clouds, private DNS, tests)
   */
  constructor({
    token,
    fetchImpl = fetch,
    gcsEndpoint = GCS_ENDPOINT,
    blobEndpoint = BLOB_ENDPOINT_TEMPLATE,
    sleep = sleepMs,
    now = Date.now,
  } = {}) {
    if (typeof token !== 'function')
      throw new Error('objects: a token(scope) function is required');
    this.gcs = new GcsObjects({ token, fetchImpl, endpoint: gcsEndpoint, sleep });
    this.blob = new BlobObjects({ token, fetchImpl, endpoint: blobEndpoint, sleep, now });
  }

  impl(url) {
    return parseObjectUrl(url).scheme === 'az' ? this.blob : this.gcs;
  }

  get(url, opts) {
    return this.impl(url).get(url, opts);
  }
  put(url, body, opts) {
    return this.impl(url).put(url, body, opts);
  }
  putStream(url, source, opts) {
    return this.impl(url).putStream(url, source, opts);
  }
  delete(url, opts) {
    return this.impl(url).delete(url, opts);
  }
  list(prefixUrl, opts) {
    return this.impl(prefixUrl).list(prefixUrl, opts);
  }
  exists(url) {
    return this.impl(url).exists(url);
  }
  head(url) {
    return this.impl(url).head(url);
  }
}

export function createObjects(opts) {
  return new Objects(opts);
}
