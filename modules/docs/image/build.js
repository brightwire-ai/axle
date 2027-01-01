#!/usr/bin/env node
// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';

// Axle docs builder (modules/docs): renders the tenant's published documents
// (<bucket>/<sourcePrefix>, from the tenant content repo docs/) into a static
// Docusaurus site and writes it to <bucket>/<targetPrefix>/ with rsync semantics.
// Runs as a Job/CronJob in the tenant namespace with the pod identity (GKE Workload Identity,
// or Entra Workload Identity on Azure; never logged). No SDK, no credential file, no GitHub egress.
// DOCS_BUCKET / BRAND_BUCKET are object URLs (plan unit A3): az://<account>/<container> on Azure,
// gs://<bucket> or a bare GCS bucket name on GCP.
//
// Env: DOCS_BUCKET (required), DOCS_SOURCE_PREFIX (documents/), DOCS_TARGET_PREFIX (site/),
//      SITE_TITLE, SITE_URL, SITE_VISIBILITY (private|public), BRAND_BUCKET/BRAND_OBJECT (optional
//      brand.json for colours/title), FORCE_BUILD (true rebuilds even when the source is unchanged),
//      BUILDER_IMAGE (chart pin; folded into source hash so image rolls rebuild — F3),
//      WORK_DIR (/work), SITE_DIR (/app/site), GCS_ACCESS_TOKEN (tests only),
//      DOCS_SOURCE_MAX_OBJECTS / DOCS_SOURCE_MAX_OBJECT_BYTES / DOCS_SOURCE_MAX_TOTAL_BYTES
//      (source download caps; defaults 5000 objects, 32 MiB per object, 512 MiB total),
//      AZURE_BLOB_ENDPOINT (Blob endpoint template with {account}; default https://{account}.blob.core.windows.net).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const METADATA_TOKEN_URL =
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.map': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf',
};
const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);

// ---- Pod identity (plan unit A2) ---------------------------------------------------------------
// The control-api src/cloud/identity.js contract, embedded because the image ships build.js alone:
// token(scope) selected by AXLE_CLOUD_PROVIDER. gcp = the metadata server (GCE_METADATA_TOKEN_URL
// overrides the endpoint; GCS_ACCESS_TOKEN short-circuits it for tests and local runs), scope ignored.
// azure = Entra Workload Identity: client_credentials with the projected token in
// AZURE_FEDERATED_TOKEN_FILE as the client assertion, one token per scope cached until five minutes
// before expiry. Tokens never appear in an error or a log line.
const AZURE_SCOPES = Object.freeze({
  objects: 'https://storage.azure.com/.default',
  secrets: 'https://vault.azure.net/.default',
  graph: 'https://graph.microsoft.com/.default',
  management: 'https://management.azure.com/.default',
  foundry: 'https://cognitiveservices.azure.com/.default',
});
const DEFAULT_AUTHORITY_HOST = 'https://login.microsoftonline.com';
const EXPIRY_MARGIN_MS = 5 * 60_000;

class Identity {
  constructor({
    provider = 'gcp',
    azure = {},
    metadataTokenUrl = METADATA_TOKEN_URL,
    staticToken = '',
    fetchImpl = fetch,
    readFileImpl = (p) => fs.promises.readFile(p, 'utf8'),
    now = Date.now,
  } = {}) {
    if (!['gcp', 'azure'].includes(provider))
      throw new Error(`identity: unknown provider ${provider}`);
    this.provider = provider;
    this.azure = {
      ...azure,
      authorityHost: String(azure.authorityHost || DEFAULT_AUTHORITY_HOST).replace(/\/+$/, ''),
    };
    if (provider === 'azure') {
      for (const k of ['tenantId', 'clientId', 'federatedTokenFile']) {
        if (!this.azure[k])
          throw new Error(`identity: azure.${k} is required when the provider is azure`);
      }
    }
    this.metadataTokenUrl = metadataTokenUrl;
    this.staticToken = staticToken;
    this.fetch = fetchImpl;
    this.readFile = readFileImpl;
    this.now = now;
    this.cache = new Map();
    this.inflight = new Map();
  }

  describe() {
    return this.provider === 'azure'
      ? { provider: 'azure', clientId: this.azure.clientId, tenantId: this.azure.tenantId }
      : { provider: 'gcp', mode: this.staticToken ? 'static' : 'metadata' };
  }

  async token(scope = 'objects') {
    if (this.provider === 'gcp' && this.staticToken) return this.staticToken;
    const key = this.provider === 'azure' ? AZURE_SCOPES[scope] || String(scope || '') : '';
    const hit = this.cache.get(key);
    if (hit && hit.exp - EXPIRY_MARGIN_MS > this.now()) return hit.token;
    if (!this.inflight.has(key)) {
      const p = (this.provider === 'azure' ? this.azureToken(key) : this.metadataToken())
        .then((t) => {
          this.cache.set(key, t);
          return t.token;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return this.inflight.get(key);
  }

  async metadataToken() {
    const res = await this.fetch(this.metadataTokenUrl, {
      headers: { 'Metadata-Flavor': 'Google' },
    });
    if (!res.ok) throw new Error(`metadata token -> HTTP ${res.status}`);
    const j = await res.json();
    if (!j.access_token) throw new Error('no access_token from the metadata server');
    return { token: j.access_token, exp: this.now() + Number(j.expires_in || 3600) * 1000 };
  }

  async azureToken(scope) {
    if (!scope) throw new Error('identity: a scope is required on azure');
    const assertion = String(await this.readFile(this.azure.federatedTokenFile, 'utf8')).trim();
    if (!assertion) throw new Error('identity: the federated token file is empty');
    const body = new URLSearchParams({
      client_id: this.azure.clientId,
      scope,
      grant_type: 'client_credentials',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    });
    const res = await this.fetch(
      `${this.azure.authorityHost}/${encodeURIComponent(this.azure.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      },
    );
    if (!res.ok) throw new Error(`entra token -> HTTP ${res.status}`);
    const j = await res.json();
    if (!j.access_token) throw new Error('no access_token from the entra authority');
    return { token: j.access_token, exp: this.now() + Number(j.expires_in || 3600) * 1000 };
  }
}

/** Identity from the environment (AXLE_CLOUD_PROVIDER, AZURE_*, GCE_METADATA_TOKEN_URL, GCS_ACCESS_TOKEN). */
function identityFromEnv(
  env = process.env,
  { fetchImpl = fetch, readFileImpl, now = Date.now } = {},
) {
  const provider = (env.AXLE_CLOUD_PROVIDER || 'gcp').toLowerCase();
  return new Identity({
    provider,
    azure: {
      tenantId: env.AZURE_TENANT_ID,
      clientId: env.AZURE_CLIENT_ID,
      federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE,
      authorityHost: env.AZURE_AUTHORITY_HOST,
    },
    metadataTokenUrl: env.GCE_METADATA_TOKEN_URL || METADATA_TOKEN_URL,
    staticToken: provider === 'gcp' ? env.GCS_ACCESS_TOKEN || '' : '',
    fetchImpl,
    ...(readFileImpl ? { readFileImpl } : {}),
    now,
  });
}

async function token(env = process.env) {
  return identityFromEnv(env).token('objects');
}

// ---- Object storage (plan unit A3) ---------------------------------------------------------------
// The objects interface (Cloud Storage JSON API for gs://, Blob REST for az://), embedded because the image ships
// build.js alone; tools/objects/embed.mjs writes the two blocks and tools/objects/test.sh checks them against
// tools/objects/node. The helpers below keep the builder's (bucket, name, token) call shape.
const { createHash } = crypto;
// biome-ignore-start lint/correctness/noUnusedVariables: embedded canonical helpers; export is stripped in this host
// BEGIN EMBEDDED tools/objects/node/url.js (cjs)
// Object URLs (plan unit A3): one form for every object, bucket value and bucket template in Axle.
//   gs://<bucket>/<key>                 Cloud Storage
//   az://<account>/<container>/<key>    Azure Blob Storage (Entra-authenticated, no shared keys)
// A value without a scheme is a bare GCS bucket name (the form every chart and env var used before A3), so
// GCP configuration keeps working unchanged. Pure, no dependencies. Canonical copy: tools/objects/node/url.js;
// every service copy is byte-identical (tools/objects/test.sh).

const OBJECT_SCHEMES = Object.freeze({ gs: 'gcp', az: 'azure' });

// Lenient on length (GCS itself enforces 3-63, or 222 with dots) so short test fixtures stay valid.
const GCS_BUCKET_RE = /^[a-z0-9](?:[a-z0-9._-]{0,220}[a-z0-9])?$/;
const AZ_ACCOUNT_RE = /^[a-z0-9]{3,24}$/;
const AZ_CONTAINER_RE = /^(?=.{3,63}$)[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9]))*$/;
// Templates keep {placeholders} (e.g. {slug}) until they are filled; validation runs on the filled value.
const PLACEHOLDER_RE = /\{[a-zA-Z]+\}/;

class ObjectUrlError extends Error {}

/**
 * Parses an object URL or a bare GCS bucket name into
 * { scheme, provider, bucket, account, container, key, root }. `bucket` is the GCS bucket or the Azure container;
 * `root` is the URL without the key (gs://b or az://a/c); `key` has no leading slash ('' for a root).
 * Placeholders such as {slug} are accepted in names (templates) and only checked once filled.
 */
function parseObjectUrl(value) {
  const s = String(value ?? '').trim();
  if (!s) throw new ObjectUrlError('object url: empty value');
  const m = /^([a-z]+):\/\/(.*)$/.exec(s);
  if (!m) {
    if (s.includes('/'))
      throw new ObjectUrlError(`object url: ${JSON.stringify(s)} has no scheme (gs:// or az://)`);
    return parseObjectUrl(`gs://${s}`);
  }
  const [, scheme, rest] = m;
  if (!(scheme in OBJECT_SCHEMES))
    throw new ObjectUrlError(`object url: unknown scheme ${scheme}:// (gs:// or az://)`);
  const parts = rest.split('/');
  if (scheme === 'gs') {
    const bucket = parts.shift();
    checkName(bucket, GCS_BUCKET_RE, 'gcs bucket', s);
    const key = parts.join('/');
    return {
      scheme,
      provider: 'gcp',
      bucket,
      account: null,
      container: bucket,
      key,
      root: `gs://${bucket}`,
    };
  }
  const account = parts.shift();
  const container = parts.shift();
  checkName(account, AZ_ACCOUNT_RE, 'storage account', s);
  checkName(container, AZ_CONTAINER_RE, 'blob container', s);
  const key = parts.join('/');
  return {
    scheme,
    provider: 'azure',
    bucket: container,
    account,
    container,
    key,
    root: `az://${account}/${container}`,
  };
}

function checkName(name, re, what, url) {
  if (!name) throw new ObjectUrlError(`object url: ${JSON.stringify(url)} has no ${what}`);
  if (PLACEHOLDER_RE.test(name)) return;
  if (!re.test(name))
    throw new ObjectUrlError(
      `object url: ${JSON.stringify(name)} is not a valid ${what} (${JSON.stringify(url)})`,
    );
}

/** True when the value parses as an object URL (or a bare bucket name). */
function isObjectUrl(value) {
  try {
    parseObjectUrl(value);
    return true;
  } catch {
    return false;
  }
}

/** Normalised URL string for a value (a bare bucket becomes gs://<bucket>). */
function toObjectUrl(value) {
  const p = parseObjectUrl(value);
  return p.key ? `${p.root}/${p.key}` : p.root;
}

/** Joins a prefix URL (or bare bucket) with key segments: one slash between parts, none doubled. */
function joinObjectUrl(base, ...parts) {
  const p = parseObjectUrl(base);
  const segs = [p.key, ...parts.map((x) => String(x ?? ''))]
    .map((x) => x.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  return segs.length ? `${p.root}/${segs.join('/')}` : p.root;
}

/** Fills {name} placeholders in a template URL (e.g. "az://stax1/{slug}-audit") and validates the result. */
function fillObjectUrl(template, vars = {}) {
  const out = String(template ?? '').replace(/\{([a-zA-Z]+)\}/g, (whole, k) =>
    k in vars ? String(vars[k]) : whole,
  );
  if (PLACEHOLDER_RE.test(out))
    throw new ObjectUrlError(`object url: unfilled placeholder in ${JSON.stringify(out)}`);
  return toObjectUrl(out);
}

/** The key of `url` relative to `prefix` (both object URLs on the same root); null when it is outside. */
function relativeKey(prefix, url) {
  const a = parseObjectUrl(prefix);
  const b = parseObjectUrl(url);
  if (a.root !== b.root) return null;
  if (!a.key) return b.key;
  const base = a.key.endsWith('/') ? a.key : `${a.key}/`;
  if (b.key === a.key) return '';
  return b.key.startsWith(base) ? b.key.slice(base.length) : null;
}
// END EMBEDDED tools/objects/node/url.js
// biome-ignore-end lint/correctness/noUnusedVariables: embedded canonical helpers; export is stripped in this host
// biome-ignore-start lint/correctness/noUnusedVariables: embedded canonical helpers; export is stripped in this host
// BEGIN EMBEDDED tools/objects/node/objects.js (cjs)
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

const BLOB_API_VERSION = '2024-11-04';
const GCS_ENDPOINT = 'https://storage.googleapis.com';
const BLOB_ENDPOINT_TEMPLATE = 'https://{account}.blob.core.windows.net';
/** GCS resumable uploads accept intermediate chunks only in multiples of 256 KiB. */
const CHUNK_UNIT = 256 * 1024;
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const BLOB_MAX_PUT_BYTES = 5000 * 1024 * 1024;
const BLOB_MAX_BLOCK_BYTES = 4000 * 1024 * 1024;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const retryable = (status) => status === 408 || status === 429 || status >= 500;
const backoff = (attempt) => Math.min(30_000, 1000 * 2 ** attempt);

/** True for a lost write/delete precondition: GCS 412, Blob 412 (If-Match) or 409 BlobAlreadyExists (If-None-Match). */
function isPreconditionFailed(err) {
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

class GcsObjects {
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

class BlobObjects {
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
class Objects {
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

function createObjects(opts) {
  return new Objects(opts);
}
// END EMBEDDED tools/objects/node/objects.js
// biome-ignore-end lint/correctness/noUnusedVariables: embedded canonical helpers; export is stripped in this host

function objectStore(tok) {
  return createObjects({
    token: async () => tok,
    blobEndpoint: process.env.AZURE_BLOB_ENDPOINT || undefined,
  });
}

/** Object URL of `name` in a bucket value (az://<account>/<container>, gs://<bucket> or a bare GCS bucket). */
function objectUrlOf(bucket, name = '') {
  return `${toObjectUrl(bucket).replace(/\/+$/, '')}/${name}`;
}

async function list(bucket, prefix, tok) {
  const items = await objectStore(tok).list(objectUrlOf(bucket, prefix || ''));
  return items
    .filter((it) => !it.key.endsWith('/'))
    .map((it) => ({
      name: it.key,
      size: String(it.size),
      md5Hash: it.md5 || undefined,
      generation: it.version === null || it.version === undefined ? undefined : String(it.version),
    }));
}

async function download(bucket, name, tok) {
  const res = await objectStore(tok).get(objectUrlOf(bucket, name));
  if (!res) throw new Error(`object get ${name} -> HTTP 404`);
  return res.data;
}

const DEFAULT_SOURCE_MAX_OBJECTS = 5000;
const DEFAULT_SOURCE_MAX_OBJECT_BYTES = 32 * 1024 * 1024;
const DEFAULT_SOURCE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

/** Configurable source download caps. Unset env uses defaults well above a normal docs tree. */
function sourceLimits(env = {}) {
  return {
    maxObjects: parsePositiveInt(
      env.DOCS_SOURCE_MAX_OBJECTS,
      DEFAULT_SOURCE_MAX_OBJECTS,
      'DOCS_SOURCE_MAX_OBJECTS',
    ),
    maxObjectBytes: parsePositiveInt(
      env.DOCS_SOURCE_MAX_OBJECT_BYTES,
      DEFAULT_SOURCE_MAX_OBJECT_BYTES,
      'DOCS_SOURCE_MAX_OBJECT_BYTES',
    ),
    maxTotalBytes: parsePositiveInt(
      env.DOCS_SOURCE_MAX_TOTAL_BYTES,
      DEFAULT_SOURCE_MAX_TOTAL_BYTES,
      'DOCS_SOURCE_MAX_TOTAL_BYTES',
    ),
  };
}

function sourceObjectSize(item) {
  const n = Number(item.size);
  if (!Number.isFinite(n) || n < 0)
    throw new Error(`source object ${item.name} has an invalid size`);
  return n;
}

/** Fail the build when the listed source set exceeds the object-count or byte caps. */
function assertSourceListing(items, limits) {
  if (items.length > limits.maxObjects)
    throw new Error(
      `source object count ${items.length} exceeds DOCS_SOURCE_MAX_OBJECTS ${limits.maxObjects}`,
    );
  let total = 0;
  for (const it of items) {
    const size = sourceObjectSize(it);
    if (size > limits.maxObjectBytes)
      throw new Error(
        `source object ${it.name} is ${size} bytes, exceeds DOCS_SOURCE_MAX_OBJECT_BYTES ${limits.maxObjectBytes}`,
      );
    total += size;
    if (total > limits.maxTotalBytes)
      throw new Error(
        `source total ${total} bytes exceeds DOCS_SOURCE_MAX_TOTAL_BYTES ${limits.maxTotalBytes}`,
      );
  }
  return total;
}

/** Fail the build when a downloaded body exceeds the per-object or remaining total cap. Returns the new total. */
function assertDownloadedObject(name, buf, totalBefore, limits) {
  const size = buf.length;
  if (size > limits.maxObjectBytes)
    throw new Error(
      `source object ${name} is ${size} bytes, exceeds DOCS_SOURCE_MAX_OBJECT_BYTES ${limits.maxObjectBytes}`,
    );
  const total = totalBefore + size;
  if (total > limits.maxTotalBytes)
    throw new Error(
      `source total ${total} bytes exceeds DOCS_SOURCE_MAX_TOTAL_BYTES ${limits.maxTotalBytes}`,
    );
  return total;
}

async function upload(bucket, name, body, contentType, tok, cacheControl) {
  await objectStore(tok).put(objectUrlOf(bucket, name), body, {
    contentType,
    cacheControl: cacheControl || null,
  });
}

async function remove(bucket, name, tok) {
  await objectStore(tok).delete(objectUrlOf(bucket, name));
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

function safeRel(name, prefix) {
  const rel = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  if (!rel || rel.split('/').some((s) => s === '..' || s === '' || s.startsWith('.'))) return null;
  return rel;
}

function shouldSkipRebuild(previous, hash, force, publishedHasIndex) {
  if (force === 'true') return false;
  if (!previous || previous.sourceHash !== hash) return false;
  return publishedHasIndex !== false;
}

function sourceHash(items) {
  const h = crypto.createHash('sha256');
  for (const it of [...items].sort((a, b) => a.name.localeCompare(b.name)))
    h.update(`${it.name}\t${it.md5Hash || it.generation}\n`);
  return h.digest('hex');
}

function brandCss(brand) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const c = (brand && brand.colors) || {};
  const primary = /^#[0-9a-fA-F]{6}$/.test(c.primary || '') ? c.primary : null;
  if (!primary) return '/* no brand colours */\n';
  return `:root { --ifm-color-primary: ${primary}; --ifm-color-primary-dark: ${primary}; --ifm-color-primary-darker: ${primary}; --ifm-color-primary-darkest: ${primary}; --ifm-color-primary-light: ${primary}; --ifm-color-primary-lighter: ${primary}; --ifm-color-primary-lightest: ${primary}; }\n`;
}

function builderIdentity(env = process.env) {
  const id = (env.BUILDER_IMAGE || env.BUILDER_IMAGE_ID || '').trim();
  return id || 'unknown';
}

/** True if a path is a site-root document (F1). */
function hasRootDocument(relPaths) {
  for (const rel of relPaths) {
    const base = rel.split('/').pop() || '';
    const top = rel.includes('/') ? null : base;
    if (top && /^(index\.mdx?|readme\.mdx?)$/i.test(top)) return true;
  }
  return false;
}

/** Top-level section folders with markdown page counts (stable alpha order). */
function sectionSummary(relPaths) {
  const counts = new Map();
  for (const rel of relPaths) {
    if (!/\.(md|mdx)$/i.test(rel)) continue;
    const parts = rel.split('/');
    if (parts.length < 2) continue;
    const id = parts[0];
    if (!id || id.startsWith('.')) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([id, count]) => ({ id, title: id, count }));
}

function writeGeneratedLanding(docsDir, title, sections) {
  const lines = [
    '---',
    'id: index',
    `title: ${JSON.stringify(title || 'Docs')}`,
    'slug: /',
    '---',
    '',
    `# ${title || 'Docs'}`,
    '',
    'This landing page is generated by the Docs builder when no document maps to the site root.',
    '',
  ];
  if (sections.length) {
    lines.push('## Sections', '');
    for (const s of sections) {
      lines.push(`- **${s.title}** (${s.count} page${s.count === 1 ? '' : 's'})`);
    }
    lines.push('');
  } else {
    lines.push('No sections found yet.', '');
  }
  fs.writeFileSync(path.join(docsDir, 'index.md'), lines.join('\n'));
}

function writeEmptyPlaceholder(docsDir, title) {
  fs.writeFileSync(
    path.join(docsDir, 'index.md'),
    '---\nid: index\ntitle: ' +
      (title || 'Docs') +
      '\nslug: /\n---\n\nNo documents have been published yet. Add Markdown files under `docs/` in the tenant content repository and merge; this site rebuilds automatically.\n',
  );
}

async function main() {
  const env = process.env;
  const bucket = env.DOCS_BUCKET;
  if (!bucket) throw new Error('DOCS_BUCKET is required');
  const sourcePrefix = env.DOCS_SOURCE_PREFIX ?? 'documents/';
  const targetPrefix = (env.DOCS_TARGET_PREFIX ?? 'site/').replace(/\/?$/, '/');
  const visibility = env.SITE_VISIBILITY === 'public' ? 'public' : 'private';
  const workDir = env.WORK_DIR || '/work';
  const siteSrc = env.SITE_DIR || '/app/site';
  const tok = await token(env);
  const builderId = builderIdentity(env);

  const sources = await list(bucket, sourcePrefix, tok);
  const limits = sourceLimits(env);
  assertSourceListing(sources, limits);
  const scaffoldProxy = crypto
    .createHash('sha256')
    .update(
      `${env.SITE_TITLE}|${env.SITE_URL}|${visibility}|${fs.readFileSync(path.join(siteSrc, 'package.json'), 'utf8').length}|${builderId}`,
    )
    .digest('hex')
    .slice(0, 16);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const hash = sourceHash(sources) + ':' + scaffoldProxy;
  log(
    `source ${objectUrlOf(bucket, sourcePrefix)}: ${sources.length} object(s), hash ${hash.slice(0, 12)}, builder ${builderId.slice(0, 24)}`,
  );

  let previous = null;
  try {
    previous = JSON.parse(
      (await download(bucket, `${targetPrefix}.manifest.json`, tok)).toString('utf8'),
    );
  } catch {
    /* first build */
  }
  const published = await list(bucket, targetPrefix, tok);
  const publishedHasIndex = published.some((o) => o.name === `${targetPrefix}index.html`);
  if (shouldSkipRebuild(previous, hash, env.FORCE_BUILD, publishedHasIndex)) {
    log(`unchanged since ${previous.builtAt}; nothing to build`);
    console.log(
      JSON.stringify({ type: 'docs.build', bucket, targetPrefix, skipped: true, sourceHash: hash }),
    );
    return;
  }
  if (previous && previous.sourceHash === hash && !publishedHasIndex) {
    log('published tree has no index.html; rebuilding');
  }

  const site = path.join(workDir, 'site');
  fs.rmSync(site, { recursive: true, force: true });
  fs.mkdirSync(site, { recursive: true });
  for (const e of fs.readdirSync(siteSrc)) {
    if (e === 'node_modules' || e === 'docs' || e === 'build' || e === '.docusaurus') continue;
    fs.cpSync(path.join(siteSrc, e), path.join(site, e), { recursive: true });
  }
  fs.symlinkSync(path.join(siteSrc, 'node_modules'), path.join(site, 'node_modules'));
  const docsDir = path.join(site, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  let copied = 0;
  let downloaded = 0;
  for (const it of sources) {
    const rel = safeRel(it.name, sourcePrefix);
    if (!rel) continue;
    const dest = path.join(docsDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const buf = await download(bucket, it.name, tok);
    downloaded = assertDownloadedObject(it.name, buf, downloaded, limits);
    fs.writeFileSync(dest, buf);
    copied++;
  }

  const relDocs = walk(docsDir);
  const mdFiles = relDocs.filter((f) => /\.(md|mdx)$/i.test(f));
  if (mdFiles.length === 0) {
    writeEmptyPlaceholder(docsDir, env.SITE_TITLE || 'Docs');
    log('no markdown sources; wrote empty-site placeholder');
  } else if (!hasRootDocument(mdFiles)) {
    const sections = sectionSummary(mdFiles);
    writeGeneratedLanding(docsDir, env.SITE_TITLE || 'Docs', sections);
    log(`no root document; wrote generated landing (${sections.length} section(s))`);
  }

  if (env.BRAND_BUCKET && env.BRAND_OBJECT) {
    try {
      const brand = JSON.parse(
        (await download(env.BRAND_BUCKET, env.BRAND_OBJECT, tok)).toString('utf8'),
      );
      fs.writeFileSync(path.join(site, 'src/css/brand.css'), brandCss(brand));
      if (!env.SITE_TITLE && brand.displayName) env.SITE_TITLE = String(brand.displayName);
    } catch (e) {
      log(`brand.json not applied: ${e.message}`);
    }
  }
  log(`copied ${copied} document(s); building (${visibility})`);

  const outDir = path.join(workDir, 'build');
  fs.rmSync(outDir, { recursive: true, force: true });
  const r = spawnSync(
    process.execPath,
    [
      path.join(siteSrc, 'node_modules/@docusaurus/core/bin/docusaurus.mjs'),
      'build',
      '--out-dir',
      outDir,
    ],
    {
      cwd: site,
      stdio: 'inherit',
      env: {
        ...env,
        SITE_VISIBILITY: visibility,
        HOME: env.HOME || '/tmp',
        NODE_OPTIONS: env.NODE_OPTIONS || '--max-old-space-size=1536',
        DOCUSAURUS_GENERATED_FILES_DIR_NAME: '.docusaurus',
      },
    },
  );
  if (r.status !== 0) throw new Error(`docusaurus build exited ${r.status}`);

  // F2: fail loud if the build produced no homepage; do not publish a partial tree.
  if (!fs.existsSync(path.join(outDir, 'index.html'))) {
    const msg = 'built output has no index.html';
    log(`FATAL: ${msg}`);
    console.log(
      JSON.stringify({
        type: 'docs.build',
        bucket,
        targetPrefix,
        failed: true,
        reason: 'no-index-html',
        sourceHash: hash,
      }),
    );
    throw new Error(msg);
  }

  const files = walk(outDir);
  const existing = new Map((await list(bucket, targetPrefix, tok)).map((o) => [o.name, o]));
  let uploaded = 0;
  for (const rel of files) {
    const body = fs.readFileSync(path.join(outDir, rel));
    const name = targetPrefix + rel;
    const md5 = crypto.createHash('md5').update(body).digest('base64');
    const cur = existing.get(name);
    existing.delete(name);
    if (cur && cur.md5Hash === md5) continue;
    const ext = path.extname(rel).toLowerCase();
    const immutable = rel.startsWith('assets/');
    await upload(
      bucket,
      name,
      body,
      TYPES[ext] || 'application/octet-stream',
      tok,
      immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    uploaded++;
  }
  let deleted = 0;
  for (const name of existing.keys()) {
    if (name === `${targetPrefix}.manifest.json`) continue;
    await remove(bucket, name, tok);
    deleted++;
  }
  const manifest = {
    builtAt: new Date().toISOString(),
    sourceHash: hash,
    builderImage: builderId,
    files: files.length,
    documents: copied,
    visibility,
    title: env.SITE_TITLE || 'Docs',
    url: env.SITE_URL || '',
  };
  await upload(
    bucket,
    `${targetPrefix}.manifest.json`,
    Buffer.from(JSON.stringify(manifest, null, 2)),
    'application/json',
    tok,
    'no-cache',
  );
  log(
    `published ${objectUrlOf(bucket, targetPrefix)}: ${files.length} file(s), ${uploaded} uploaded, ${deleted} removed`,
  );
  console.log(
    JSON.stringify({
      type: 'docs.build',
      bucket,
      targetPrefix,
      files: files.length,
      uploaded,
      deleted,
      documents: copied,
      sourceHash: hash,
    }),
  );
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`FATAL: ${e.message}`);
    process.exit(1);
  });
}
module.exports = {
  Identity,
  identityFromEnv,
  AZURE_SCOPES,
  list,
  download,
  sourceLimits,
  assertSourceListing,
  assertDownloadedObject,
  upload,
  remove,
  objectUrlOf,
  safeRel,
  sourceHash,
  shouldSkipRebuild,
  brandCss,
  walk,
  hasRootDocument,
  sectionSummary,
  builderIdentity,
  main,
};
