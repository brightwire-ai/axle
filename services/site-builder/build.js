#!/usr/bin/env node
// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';

// Axle site builder (modules/site): renders a tenant's published site/ overlay (tenant content repo
// -> <bucket>/<sourcePrefix>) with the platform Astro kit (/app/kit) and writes the static tree
// to <bucket>/<targetPrefix>/ with rsync semantics plus a .manifest.json (source hash, target,
// release). Runs as a Job or, when SITE_WATCH_SECONDS is set, a long-running watch in the tenant namespace
// with the pod identity (GKE Workload Identity, or Entra Workload Identity on Azure; never logged). No SDK, no
// credential file, no GitHub egress. SITE_BUCKET / BRAND_BUCKET are object URLs (plan unit A3):
// az://<account>/<container> on Azure, gs://<bucket> or a bare GCS bucket name on GCP.
// Derived from modules/docs/image/build.js.
//
// Env: SITE_BUCKET (required), SITE_SOURCE_PREFIX (website/src/main/), SITE_TARGET_PREFIX (website/dev/),
//      SITE_TARGET (dev|prod), SITE_URL (canonical origin), NOINDEX (on|off), SITE_TITLE,
//      RELEASE_MARKER (prod: website/release.json; the source becomes RELEASE_PREFIX<tag>/),
//      RELEASE_PREFIX (website/src/release/), EMAIL_PREFIX (website/email/; rendered newsletter issues),
//      BRAND_BUCKET/BRAND_OBJECT (optional brand.json), FORCE_BUILD, WORK_DIR (/work), KIT_DIR (/app/kit),
//      GCS_ACCESS_TOKEN (tests only), SITE_LOCAL_SOURCE / SITE_LOCAL_OUT (local mode: no GCS at all),
//      SITE_BUILD_NOW (ISO clock override for tests: scheduling, builtAt, kit date filter),
//      SITE_PUBLISH_MARKER (object written last by content CI; generation is the cheap change signal),
//      SITE_WATCH_SECONDS / SITE_DEBOUNCE_SECONDS / SITE_FULL_CHECK_SECONDS (watch loop; unset or 0 runs once),
//      SITE_BUILD_LOCK (off skips the bucket lock), SITE_BUILD_LOCK_SECONDS (steal a stale lock after this),
//      SITE_SOURCE_MAX_OBJECTS / SITE_SOURCE_MAX_OBJECT_BYTES / SITE_SOURCE_MAX_TOTAL_BYTES
//      (source download caps; defaults 5000 objects, 32 MiB per object, 512 MiB total),
//      AZURE_BLOB_ENDPOINT (Blob endpoint template with {account}; default https://{account}.blob.core.windows.net).
// Manifest (WR02): source {sha, ref, publishedAt} from <sourcePrefix>.source.json, nextScheduledAt (earliest future
// pubDate/issueDate; the full check rebuilds once it passes even when sourceHash is unchanged), publishGeneration
// (marker generation last built) and checks from the built HTML.
// The watch loop stats that one marker every SITE_WATCH_SECONDS and builds only after it changes and stays
// still for the debounce. A full check every SITE_FULL_CHECK_SECONDS is the backstop. One process, one build.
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
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.map': 'application/json',
  '.pdf': 'application/pdf',
  '.webmanifest': 'application/manifest+json',
};
// Tenant overlay: which site/ entries land where. Anything else (package.json, .ts/.js code) is refused.
const OVERLAY = {
  'pages/': 'src/content/pages/',
  'blog/': 'src/content/blog/',
  'newsletter/': 'src/content/newsletter/',
  'authors/': 'src/content/authors/',
  'media/': 'public/media/',
};
const CONTENT_EXT = /\.(md|mdx|ya?ml|json)$/i;
const MEDIA_EXT = /\.(png|jpe?g|gif|svg|webp|avif|ico|pdf|woff2?|txt|css)$/i;
// Reviewed .astro overrides (plan 3.1/3.2; CODEOWNERS on the content repo): site/pages/**/*.astro become kit routes
// under src/pages/ and site/components/**/*.{astro,css} land under src/components/, so relative imports between the
// two (../components/<dir>/X.astro) resolve the same in the repo and in the staged kit. Overrides may replace only the
// kit's home, 404 and blog index routes; they may not shadow a kit component, add a dynamic route ([param]) or claim
// the remaining platform routes (blog posts/tags/authors/pagination, newsletter, email, rss). No package.json and no .ts/.js: overrides import the kit's
// dependencies and modules (@kit/lib/site, @kit/components/...) only.
const OVERRIDE_PAGE_EXT = /\.astro$/i;
const OVERRIDE_COMPONENT_EXT = /\.(astro|css)$/i;
const REPLACEABLE_KIT_FILES = new Set([
  'src/pages/index.astro',
  'src/pages/404.astro',
  'src/pages/blog/index.astro',
]);
const RESERVED_ROUTE = /^(blog(?!\/index\.astro$)|newsletter|email)(\/|\.|$)|^rss\.xml|(^|\/)\[/;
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

/** Configurable source download caps. Unset env uses defaults well above a normal site. */
function sourceLimits(env = {}) {
  return {
    maxObjects: parsePositiveInt(
      env.SITE_SOURCE_MAX_OBJECTS,
      DEFAULT_SOURCE_MAX_OBJECTS,
      'SITE_SOURCE_MAX_OBJECTS',
    ),
    maxObjectBytes: parsePositiveInt(
      env.SITE_SOURCE_MAX_OBJECT_BYTES,
      DEFAULT_SOURCE_MAX_OBJECT_BYTES,
      'SITE_SOURCE_MAX_OBJECT_BYTES',
    ),
    maxTotalBytes: parsePositiveInt(
      env.SITE_SOURCE_MAX_TOTAL_BYTES,
      DEFAULT_SOURCE_MAX_TOTAL_BYTES,
      'SITE_SOURCE_MAX_TOTAL_BYTES',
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
      `source object count ${items.length} exceeds SITE_SOURCE_MAX_OBJECTS ${limits.maxObjects}`,
    );
  let total = 0;
  for (const it of items) {
    const size = sourceObjectSize(it);
    if (size > limits.maxObjectBytes)
      throw new Error(
        `source object ${it.name} is ${size} bytes, exceeds SITE_SOURCE_MAX_OBJECT_BYTES ${limits.maxObjectBytes}`,
      );
    total += size;
    if (total > limits.maxTotalBytes)
      throw new Error(
        `source total ${total} bytes exceeds SITE_SOURCE_MAX_TOTAL_BYTES ${limits.maxTotalBytes}`,
      );
  }
  return total;
}

/** Fail the build when a downloaded body exceeds the per-object or remaining total cap. Returns the new total. */
function assertDownloadedObject(name, buf, totalBefore, limits) {
  const size = buf.length;
  if (size > limits.maxObjectBytes)
    throw new Error(
      `source object ${name} is ${size} bytes, exceeds SITE_SOURCE_MAX_OBJECT_BYTES ${limits.maxObjectBytes}`,
    );
  const total = totalBefore + size;
  if (total > limits.maxTotalBytes)
    throw new Error(
      `source total ${total} bytes exceeds SITE_SOURCE_MAX_TOTAL_BYTES ${limits.maxTotalBytes}`,
    );
  return total;
}

async function upload(bucket, name, body, contentType, tok, cacheControl) {
  await objectStore(tok).put(objectUrlOf(bucket, name), body, {
    contentType,
    cacheControl: cacheControl || null,
  });
}

async function remove(bucket, name, tok, ifGenerationMatch) {
  try {
    await objectStore(tok).delete(objectUrlOf(bucket, name), {
      ifMatch: ifGenerationMatch === undefined ? null : ifGenerationMatch,
    });
  } catch (e) {
    if (!isPreconditionFailed(e))
      throw new Error(`object delete ${name} -> HTTP ${e.status ?? e.message}`);
  }
}

/** Object version (GCS generation, Blob ETag), or null when the object is absent. One metadata read; no body. */
async function objectGeneration(bucket, name, tok) {
  const head = await objectStore(tok).head(objectUrlOf(bucket, name));
  if (!head) return null;
  return head.version === undefined || head.version === null ? null : String(head.version);
}

async function objectMeta(bucket, name, tok) {
  const head = await objectStore(tok).head(objectUrlOf(bucket, name));
  if (!head) return null;
  const updated = head.updated ? Date.parse(head.updated) : NaN;
  return {
    generation: head.version === undefined || head.version === null ? null : String(head.version),
    updated: Number.isFinite(updated) ? updated : NaN,
  };
}

/** Upload that succeeds only when the current version is `match` (`0` creates). A lost race is not an error. */
async function uploadIfMatch(bucket, name, body, contentType, tok, match) {
  const cond = String(match) === '0' ? { ifNoneMatch: true } : { ifMatch: String(match) };
  try {
    const put = await objectStore(tok).put(objectUrlOf(bucket, name), body, {
      contentType,
      cacheControl: 'no-store',
      ...cond,
    });
    return {
      ok: true,
      generation: put.version === undefined || put.version === null ? null : String(put.version),
    };
  } catch (e) {
    if (isPreconditionFailed(e)) return { ok: false, status: 412 };
    throw e;
  }
}

/** The image ships the kit read-only (chmod a-w); the staged copy under WORK_DIR must be writable. */
function makeWritable(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      fs.chmodSync(p, 0o755);
      makeWritable(p);
    } else fs.chmodSync(p, 0o644);
  }
  fs.chmodSync(dir, 0o755);
}

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/** Relative path inside the overlay, or null for traversal, dotfiles or an empty name. */
function safeRel(name, prefix) {
  const rel = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  if (!rel || rel.split('/').some((s) => s === '..' || s === '' || s.startsWith('.'))) return null;
  return rel;
}

/** Where an overlay file lands in the kit copy, or null when it is not tenant content. */
function overlayTarget(rel) {
  // Plan 6.2: tenant overrides cannot add dependencies; no package manifest anywhere under site/.
  if (/(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|node_modules)(\/|$)/.test(rel))
    return null;
  if (
    rel === 'site.yaml' ||
    rel === 'site.yml' ||
    rel === 'redirects.yaml' ||
    rel === 'redirects.yml' ||
    rel === 'README.md'
  )
    return { kind: 'config', rel };
  if (rel.startsWith('pages/') && OVERRIDE_PAGE_EXT.test(rel)) {
    const r = rel.slice('pages/'.length);
    if (RESERVED_ROUTE.test(r))
      return { kind: 'refused', reason: 'platform-owned or dynamic route' };
    return { kind: 'overrides', dest: `src/pages/${r}` };
  }
  if (rel.startsWith('components/'))
    return OVERRIDE_COMPONENT_EXT.test(rel) ? { kind: 'overrides', dest: `src/${rel}` } : null;
  for (const [from, to] of Object.entries(OVERLAY)) {
    if (!rel.startsWith(from)) continue;
    const ok = from === 'media/' ? MEDIA_EXT.test(rel) : CONTENT_EXT.test(rel);
    return ok ? { kind: from.slice(0, -1), dest: to + rel.slice(from.length) } : null;
  }
  return null;
}

function sourceHash(items) {
  const h = crypto.createHash('sha256');
  for (const it of [...items].sort((a, b) => a.name.localeCompare(b.name)))
    h.update(`${it.name}\t${it.md5Hash || it.generation}\n`);
  return h.digest('hex');
}

/** brand.json (tenant brand kit) -> CSS custom properties overriding the kit palette. */
function brandCss(brand) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const c = (brand && brand.colors) || {};
  const hex = (v) => (/^#[0-9a-fA-F]{6}$/.test(v || '') ? v : null);
  const map = {
    primary: '--brand-primary',
    primaryDark: '--brand-primary-dark',
    secondary: '--brand-primary-medium',
    primaryLight: '--brand-primary-light',
    accent: '--brand-accent',
    muted: '--brand-muted',
    border: '--brand-border',
    bgLight: '--brand-surface',
    light: '--brand-surface-low',
  };
  const lines = [];
  for (const [k, v] of Object.entries(map)) if (hex(c[k])) lines.push(`  ${v}: ${c[k]};`);
  if (!lines.length) return '/* no brand colours */\n';
  return `:root {\n${lines.join('\n')}\n}\n`;
}

/** js-yaml from the kit (image, tests) or from the caller's node_modules (content CI runs `node build.js --validate`). */
function yamlLib() {
  try {
    return require(path.join(process.env.KIT_DIR || '/app/kit', 'node_modules/js-yaml'));
  } catch {
    /* not in the image layout */
  }
  return require(require.resolve('js-yaml', { paths: [process.cwd(), __dirname] }));
}

/** A site.yaml / redirects.yaml problem list: [{file, path, reason}] (file as in the content repo, path as key[i].key). */
class ConfigError extends Error {
  constructor(errors) {
    super(`site config invalid: ${errors.map(formatConfigError).join('; ')}`);
    this.name = 'ConfigError';
    this.errors = errors;
  }
}
const formatConfigError = (e) => `${e.file}${e.path ? ` ${e.path}` : ''}: ${e.reason}`;

function parseYaml(text, file, errors) {
  try {
    return { doc: text ? yamlLib().load(text) : null };
  } catch (e) {
    errors.push({
      file,
      path: '',
      reason: `invalid YAML: ${String(e.reason || e.message).split('\n')[0]}`,
    });
    return null;
  }
}

const isMap = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
/** Link target rule: site paths start with / (not //); external URLs are https:// only. */
function urlProblem(v, { allowAnchors = false } = {}) {
  if (typeof v !== 'string' || !v) return 'must be a string';
  if (v.startsWith('/') && !v.startsWith('//'))
    return v.includes('..') ? 'must not contain ..' : null;
  if (allowAnchors && (/^#/.test(v) || /^(mailto|tel):/i.test(v))) return null;
  if (/^http:\/\//i.test(v)) return 'external URLs must use https://';
  if (/^https:\/\//i.test(v)) {
    try {
      new URL(v);
      return null;
    } catch {
      return 'is not a valid URL';
    }
  }
  return 'must be a path starting with / or an https:// URL';
}

/** site.yaml checks (unknown keys pass through; the kit fills defaults). */
function validateSiteYaml(yamlText, file = 'site/site.yaml') {
  const errors = [];
  const p = parseYaml(yamlText, file, errors);
  if (!p) return errors;
  const doc = p.doc;
  if (doc === null || doc === undefined) return errors;
  const err = (at, reason) => errors.push({ file, path: at, reason });
  if (!isMap(doc)) {
    err('', 'must be a mapping');
    return errors;
  }
  const str = (v, at) => {
    if (v !== undefined && typeof v !== 'string') err(at, 'must be a string');
  };
  const url = (v, at, opts) => {
    if (v === undefined) return;
    const r = urlProblem(v, opts);
    if (r) err(at, r);
  };
  const map = (v, at) => {
    if (v === undefined) return false;
    if (!isMap(v)) {
      err(at, 'must be a mapping');
      return false;
    }
    return true;
  };
  const links = (v, at) => {
    if (v === undefined) return;
    if (!Array.isArray(v)) {
      err(at, 'must be a list');
      return;
    }
    v.forEach((l, i) => {
      if (
        !isMap(l) ||
        typeof l.label !== 'string' ||
        !l.label.trim() ||
        typeof l.href !== 'string'
      ) {
        err(`${at}[${i}]`, 'needs label and href');
        return;
      }
      url(l.href, `${at}[${i}].href`, { allowAnchors: true });
    });
  };
  for (const k of ['title', 'tagline', 'description']) str(doc[k], k);
  for (const k of ['logo', 'favicon']) url(doc[k], k);
  links(doc.nav, 'nav');
  if (map(doc.footer, 'footer')) {
    str(doc.footer.legal, 'footer.legal');
    const cols = doc.footer.columns;
    if (cols !== undefined && !Array.isArray(cols)) err('footer.columns', 'must be a list');
    else
      (cols || []).forEach((c, i) => {
        if (!isMap(c)) {
          err(`footer.columns[${i}]`, 'must be a mapping');
          return;
        }
        str(c.heading, `footer.columns[${i}].heading`);
        links(c.links, `footer.columns[${i}].links`);
      });
  }
  if (map(doc.blog, 'blog')) {
    for (const k of ['title', 'description']) str(doc.blog[k], `blog.${k}`);
    if (
      doc.blog.pageSize !== undefined &&
      !(Number.isInteger(doc.blog.pageSize) && doc.blog.pageSize > 0)
    )
      err('blog.pageSize', 'must be a positive integer');
    if (doc.blog.authors !== undefined && typeof doc.blog.authors !== 'boolean')
      err('blog.authors', 'must be true or false');
  }
  if (map(doc.newsletter, 'newsletter'))
    for (const k of ['title', 'description', 'fromName', 'address'])
      str(doc.newsletter[k], `newsletter.${k}`);
  if (map(doc.social, 'social'))
    for (const [k, v] of Object.entries(doc.social)) url(v, `social.${k}`);
  if (map(doc.sitemap, 'sitemap')) {
    const ex = doc.sitemap.exclude;
    if (ex !== undefined && !Array.isArray(ex))
      err('sitemap.exclude', 'must be a list of paths starting with /');
    else
      (ex || []).forEach((x, i) => {
        if (typeof x !== 'string' || !x.startsWith('/'))
          err(`sitemap.exclude[${i}]`, 'must be a path starting with /');
      });
  }
  return errors;
}

/** Redirect path key: no query/hash, no trailing slash (nginx and Astro treat /a and /a/ as one route). */
const redirectKey = (p) => {
  const b = String(p).split(/[?#]/)[0];
  return b.length > 1 ? b.replace(/\/+$/, '') : b;
};

/** redirects.yaml checks: shape, paths start with /, https-only external targets, codes, duplicates, loops. */
function validateRedirectsYaml(yamlText, file = 'site/redirects.yaml') {
  const errors = [];
  const p = parseYaml(yamlText, file, errors);
  if (!p) return errors;
  const doc = p.doc;
  if (doc === null || doc === undefined) return errors;
  const wrapped = isMap(doc) && Array.isArray(doc.redirects);
  if (!Array.isArray(doc) && !wrapped)
    return [{ file, path: '', reason: 'must be a list or {redirects: [...]}' }];
  const list = wrapped ? doc.redirects : doc;
  const at = (i) => `${wrapped ? 'redirects' : ''}[${i}]`;
  const found = [];
  const err = (i, sub, reason) => found.push({ i, e: { file, path: `${at(i)}${sub}`, reason } });
  const byFrom = new Map();
  list.forEach((r, i) => {
    if (!isMap(r) || typeof r.from !== 'string' || typeof r.to !== 'string') {
      err(i, '', 'needs from and to');
      return;
    }
    if (!r.from.startsWith('/') || r.from.startsWith('//'))
      err(i, '.from', 'must be a path starting with /');
    else if (r.from.includes('..')) err(i, '.from', 'must not contain ..');
    else if (byFrom.has(redirectKey(r.from)))
      err(i, '.from', `duplicate of ${at(byFrom.get(redirectKey(r.from)))}.from`);
    else byFrom.set(redirectKey(r.from), i);
    const t = urlProblem(r.to);
    if (t) err(i, '.to', t);
    if (r.code !== undefined && r.code !== 301 && r.code !== 302)
      err(i, '.code', 'must be 301 or 302');
  });
  // Loops: follow internal targets from each first-claimed from; report each cycle once, at its lowest entry.
  const reported = new Set();
  for (const [key, i] of byFrom) {
    const chain = [list[i].from];
    const seen = [key];
    let cur = i;
    for (;;) {
      const to = list[cur].to;
      if (typeof to !== 'string' || !to.startsWith('/') || to.startsWith('//')) break;
      chain.push(to);
      const next = redirectKey(to);
      const k = seen.indexOf(next);
      if (k === 0) {
        const cycle = seen.map((s) => byFrom.get(s));
        const id = [...cycle].sort((a, b) => a - b).join(',');
        if (!reported.has(id)) {
          reported.add(id);
          err(Math.min(...cycle), '', `redirect loop ${chain.join(' -> ')}`);
        }
        break;
      }
      if (k > 0 || !byFrom.has(next)) break; // leads into a loop reported from its own entry, or ends
      seen.push(next);
      cur = byFrom.get(next);
    }
  }
  return found.sort((a, b) => a.i - b.i).map((f) => f.e); // stable: per entry, in check order
}

/** A content repo's site/ directory (or the repo root holding site/) -> every config problem. */
function validateSiteDir(dir) {
  const site =
    fs.existsSync(path.join(dir, 'site')) && fs.statSync(path.join(dir, 'site')).isDirectory()
      ? path.join(dir, 'site')
      : dir;
  const read = (names) => {
    for (const n of names)
      if (fs.existsSync(path.join(site, n)))
        return { name: n, text: fs.readFileSync(path.join(site, n), 'utf8') };
    return null;
  };
  const cfg = read(['site.yaml', 'site.yml']);
  const reds = read(['redirects.yaml', 'redirects.yml']);
  return [
    ...(cfg ? validateSiteYaml(cfg.text, `site/${cfg.name}`) : []),
    ...(reds ? validateRedirectsYaml(reds.text, `site/${reds.name}`) : []),
  ];
}

/** site.yaml -> site.json (validated; unknown keys pass through). Throws ConfigError. */
function siteConfig(yamlText, fallbackTitle, file = 'site/site.yaml') {
  const errors = validateSiteYaml(yamlText, file);
  if (errors.length) throw new ConfigError(errors);
  const doc = yamlText ? yamlLib().load(yamlText) : {};
  const cfg = { ...(doc || {}) };
  if (typeof cfg.title !== 'string' || !cfg.title.trim()) cfg.title = fallbackTitle || 'Site';
  return cfg;
}

/** redirects.yaml -> [{from, to, code}] (validated). Throws ConfigError. */
function redirects(yamlText, file = 'site/redirects.yaml') {
  if (!yamlText) return [];
  const errors = validateRedirectsYaml(yamlText, file);
  if (errors.length) throw new ConfigError(errors);
  const doc = yamlLib().load(yamlText);
  const list = Array.isArray(doc) ? doc : Array.isArray(doc?.redirects) ? doc.redirects : [];
  return list.map((r) => ({ from: r.from, to: r.to, code: r.code === 302 ? 302 : 301 }));
}

/** <sourcePrefix>.source.json (content CI: {sha, ref, publishedAt}) -> manifest source, or null. */
function readSource(text) {
  let j;
  try {
    j = JSON.parse(String(text || ''));
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const str = (v) => (typeof v === 'string' && v ? v.slice(0, 200) : null);
  return { sha: str(j.sha), ref: str(j.ref), publishedAt: str(j.publishedAt) };
}

/** Front matter of an MDX/Markdown entry, or null (the kit schema reports real errors at build time). */
function frontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ''));
  if (!m) return null;
  try {
    const d = yamlLib().load(m[1]);
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch {
    return null;
  }
}

/** Earliest future pubDate (blog) or issueDate (newsletter) of a non-draft entry, UTC ISO, or null. entries: [{kind, text}]. */
function nextScheduledAt(entries, now) {
  let next = null;
  for (const e of entries) {
    const key = e.kind === 'blog' ? 'pubDate' : e.kind === 'newsletter' ? 'issueDate' : null;
    const fm = key && frontMatter(e.text);
    if (!fm || fm.draft === true || fm[key] === undefined || fm[key] === null) continue;
    const t = (fm[key] instanceof Date ? fm[key] : new Date(fm[key])).getTime();
    if (Number.isFinite(t) && t > now.getTime() && (next === null || t < next)) next = t;
  }
  return next === null ? null : new Date(next).toISOString();
}

/** Skip or build: a changed source, FORCE_BUILD, no previous manifest, or a passed previous.nextScheduledAt builds. */
function buildDecision({ previous, hash, now, force = false }) {
  if (force) return { build: true, reason: 'forced' };
  if (!previous) return { build: true, reason: 'first build' };
  if (previous.failed && previous.failed.sourceHash === hash)
    return { build: false, reason: 'unchanged since the failed build' };
  if (previous.sourceHash !== hash) return { build: true, reason: 'source changed' };
  // A manifest written before the builder recorded source/checks/nextScheduledAt (WR02) is rebuilt once so every site
  // carries the build identity the site-review read model and Pulse bind to; the new manifest has the keys.
  if (!Object.hasOwn(previous, 'checks'))
    return { build: true, reason: 'manifest predates checks' };
  const due = previous.nextScheduledAt ? Date.parse(previous.nextScheduledAt) : NaN;
  if (Number.isFinite(due) && now.getTime() >= due)
    return { build: true, reason: `scheduled ${previous.nextScheduledAt}` };
  return { build: false, reason: 'unchanged' };
}

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };
const LINK_ASSET_RELS = new Set([
  'stylesheet',
  'icon',
  'shortcut',
  'apple-touch-icon',
  'preload',
  'modulepreload',
  'manifest',
  'mask-icon',
]);
const CHECK_LIMIT = 200;

function tagAttrs(tag) {
  const a = {};
  for (const m of tag.matchAll(
    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g,
  )) {
    a[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? '').replace(
      /&(amp|lt|gt|quot|#39|apos);/g,
      (_, k) => ENTITY[k],
    );
  }
  return a;
}

/** dist-relative HTML file -> the route nginx serves it at. */
function routeOf(rel) {
  if (rel === 'index.html') return '/';
  return rel.endsWith('/index.html') ? `/${rel.slice(0, -'index.html'.length)}` : `/${rel}`;
}

/**
 * Readiness checks over the built tree (pure: files on disk, no network): internal links that resolve to no file or
 * redirect, internal assets (img/srcset/script/stylesheet/icon/og:image) that are missing, routes with a noindex robots
 * meta, and canonical links that differ from SITE_URL + route. Redirect stubs, 404.html and email/ renders are not pages.
 */
function siteChecks(outDir, { siteUrl = '', redirects: reds = [], now = new Date() } = {}) {
  const files = new Set(walk(outDir));
  const froms = new Set(reds.map((r) => r.from.replace(/\/$/, '')));
  const origin = (() => {
    try {
      return new URL(siteUrl).origin;
    } catch {
      return 'http://site.invalid';
    }
  })();
  const base = siteUrl ? siteUrl.replace(/\/+$/, '') : '';
  const exists = (href, route) => {
    let u;
    try {
      u = new URL(href, origin + route);
    } catch {
      return true;
    }
    if (!/^https?:$/.test(u.protocol) || u.origin !== origin) return null; // external: not ours to check
    let p;
    try {
      p = decodeURIComponent(u.pathname);
    } catch {
      p = u.pathname;
    }
    const rel = p.replace(/^\/+/, '');
    if (froms.has(p.replace(/\/$/, ''))) return true;
    if (rel === '') return files.has('index.html');
    if (p.endsWith('/')) return files.has(`${rel}index.html`);
    return files.has(rel) || files.has(`${rel}/index.html`) || files.has(`${rel}.html`);
  };
  const broken = [];
  const missing = [];
  const noindexRoutes = [];
  const mismatches = [];
  const seen = new Set();
  const add = (list, key, entry) => {
    const k = `${key}|${entry.route}|${entry.href ?? entry.src}`;
    if (!seen.has(k)) {
      seen.add(k);
      list.push(entry);
    }
  };
  for (const rel of [...files].filter((f) => f.endsWith('.html')).sort()) {
    const route = routeOf(rel);
    const html = fs.readFileSync(path.join(outDir, rel), 'utf8');
    const isStub = /<meta\s[^>]*http-equiv\s*=\s*["']?refresh/i.test(html);
    const isPage = !isStub && rel !== '404.html' && !rel.startsWith('email/');
    let canonical = null;
    let noindex = false;
    for (const m of html.matchAll(/<(a|area|img|source|script|link|video|audio|meta)\b[^>]*>/gi)) {
      const tag = m[1].toLowerCase();
      const a = tagAttrs(m[0]);
      const asset = (src) => {
        if (src && exists(src, route) === false) add(missing, 'a', { route, src });
      };
      if (tag === 'a' || tag === 'area') {
        const href = a.href;
        if (href && !href.startsWith('#') && exists(href, route) === false)
          add(broken, 'l', { route, href });
      } else if (tag === 'link') {
        const rels = String(a.rel || '')
          .toLowerCase()
          .split(/\s+/);
        if (rels.includes('canonical')) canonical = a.href ?? null;
        else if (rels.some((r) => LINK_ASSET_RELS.has(r))) asset(a.href);
      } else if (tag === 'meta') {
        if (String(a.name || '').toLowerCase() === 'robots' && /noindex/i.test(a.content || ''))
          noindex = true;
        if (/^(og|twitter):image$/i.test(a.property || a.name || '')) asset(a.content);
      } else {
        asset(a.src);
        if (tag === 'video') asset(a.poster);
        for (const part of String(a.srcset || '').split(',')) asset(part.trim().split(/\s+/)[0]);
      }
    }
    if (!isPage) continue;
    if (noindex) noindexRoutes.push(route);
    if (base && canonical !== `${base}${route}`)
      mismatches.push({ route, canonical, expected: `${base}${route}` });
  }
  const byRoute = (k) => (x, y) => x.route.localeCompare(y.route) || x[k].localeCompare(y[k]);
  const cap = (list, extra) => {
    const o = { [extra]: list.slice(0, CHECK_LIMIT) };
    if (list.length > CHECK_LIMIT) o.total = list.length;
    return o;
  };
  return {
    internalLinks: cap(broken.sort(byRoute('href')), 'broken'),
    assets: cap(missing.sort(byRoute('src')), 'missing'),
    robots: { noindexRoutes: noindexRoutes.sort() },
    canonical: cap(
      mismatches.sort((x, y) => x.route.localeCompare(y.route)),
      'mismatches',
    ),
    ranAt: now.toISOString(),
  };
}

/** Clock for scheduling and timestamps: SITE_BUILD_NOW (tests) or the wall clock. */
function buildNow(env) {
  const t = env.SITE_BUILD_NOW ? Date.parse(env.SITE_BUILD_NOW) : NaN;
  return Number.isFinite(t) ? new Date(t) : new Date();
}

/** Output-affecting settings folded into sourceHash beside the content. */
function configHash(env, { title, target, releaseTag, kitDir }) {
  return crypto
    .createHash('sha256')
    .update(
      `${title}|${env.SITE_URL}|${env.NOINDEX}|${target}|${releaseTag || ''}|${fs.readFileSync(path.join(kitDir, 'package.json'), 'utf8').length}|${env.BRAND_BUCKET || ''}`,
    )
    .digest('hex')
    .slice(0, 16);
}

/** The manifest both modes write (GCS: gs://<bucket>/<targetPrefix>.manifest.json; local: <SITE_LOCAL_OUT>/.manifest.json). */
function buildManifest({
  now,
  hash,
  target,
  env,
  b,
  files,
  emails,
  release,
  sourcePrefix,
  source,
}) {
  return {
    builtAt: now.toISOString(),
    sourceHash: hash,
    target,
    url: env.SITE_URL || '',
    noindex: (env.NOINDEX || 'on') !== 'off',
    title: b.siteCfg.title,
    files,
    counts: b.counts,
    redirects: b.redirects.length,
    emails,
    release: release
      ? { tag: release.tag, sha: release.sha || null, publishedAt: release.publishedAt || null }
      : null,
    sourcePrefix,
    placeholder: false,
    source: source || null,
    nextScheduledAt: b.nextScheduledAt,
    checks: {
      ...siteChecks(b.outDir, { siteUrl: env.SITE_URL || '', redirects: b.redirects, now }),
      config: { errors: [] },
    },
  };
}

/**
 * A config failure leaves the served tree and its manifest fields as they were and adds the reasons:
 * checks.config.errors [{file, path, reason}] and failed {at, sourceHash, reason}. The next run skips the same source.
 */
function failedManifest(previous, { errors, hash, now }) {
  return {
    ...previous,
    checks: { ...(previous.checks || {}), config: { errors } },
    failed: { at: now.toISOString(), sourceHash: hash, reason: 'site config invalid' },
  };
}

// Secret-shaped substrings a build log can carry (a remote URL with credentials, a token in an env dump). The failed
// record is read by the spoke agent and Pulse, so it is redacted before it is written. Same families as the Control
// API's redact.js, kept short: provider token prefixes, JWTs, user:pass@ URLs, and quoted `key = "..."` values.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:axh|axt|axr)_[A-Za-z0-9-]+_[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b(?:sig|se|sv|sp)=[A-Za-z0-9%+/=]{16,}/g,
];
function redactSecrets(text) {
  let out = String(text ?? '');
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1[redacted]@');
  out = out.replace(
    /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|key)\s*[:=]\s*["'`])[^"'`\s]{8,}(["'`])/gi,
    '$1[redacted]$2',
  );
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

/** Last lines of the failed build's output the spoke agent reads (bounded: 40 lines, 4000 characters). */
const ERROR_TAIL_LINES = 40;
const ERROR_TAIL_CHARS = 4000;

/**
 * The `failed` record of a dev or prod manifest: status, when, the attempted commit (the .source.json the content CI
 * published for this source, not the served one), the one-line reason and a bounded, redacted tail of the build output.
 * The served build's fields stay as they were, so the site keeps serving the last good commit.
 */
function failureRecord({ hash, now, error, source }) {
  const reason =
    error instanceof ConfigError
      ? 'site config invalid'
      : redactSecrets(
          String(error?.message || error)
            .replace(/\s+/g, ' ')
            .trim(),
        ).slice(0, 1500) || 'build failed';
  const raw =
    Array.isArray(error?.logTail) && error.logTail.length
      ? error.logTail
      : error instanceof ConfigError
        ? error.errors.map(formatConfigError)
        : String(error?.message || error).split('\n');
  let tail = raw
    .map((l) => redactSecrets(String(l)).replace(/\s+$/, '').slice(0, 500))
    .filter((l) => l.trim())
    .slice(-ERROR_TAIL_LINES);
  while (tail.length > 1 && tail.join('\n').length > ERROR_TAIL_CHARS) tail = tail.slice(1);
  return {
    status: 'failed',
    at: now.toISOString(),
    sourceHash: hash,
    sha: source?.sha || null,
    ref: source?.ref || null,
    reason,
    errorTail: tail,
  };
}

/** Any build failure (config or astro) keeps the previous tree and records `failed`. Null when there is no previous manifest. */
function buildFailureManifest(previous, { hash, now, error, source = null }) {
  if (!previous) return null;
  const failed = failureRecord({ hash, now, error, source });
  if (error instanceof ConfigError)
    return { ...failedManifest(previous, { errors: error.errors, hash, now }), failed };
  return { ...previous, failed };
}

/** HTML -> plain text for the email .txt twin (coarse, deterministic). */
function htmlToText(html) {
  return (
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    String(html)
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<head[\s\S]*?<\/head>/gi, '')
      .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
      .replace(/<(br|\/p|\/h[1-6]|\/li|\/tr|\/div)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .split('\n')
      .map((l) => l.trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim() + '\n'
  );
}

/** Minimal tree served on prod until the first site-publish (keeps the pod healthy; never indexable). */
function placeholderTree(outDir, title) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const kitDir = process.env.KIT_DIR || path.join(__dirname, 'kit');
  // biome-ignore lint/suspicious/noShadowRestrictedNames: name is existing; renaming is out of scope
  const escape = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const body = fs.readFileSync(path.join(kitDir, 'src/layouts/coming-soon.html'), 'utf8');
  fs.cpSync(path.join(kitDir, 'public/_axle/coming-soon'), path.join(outDir, '_axle/coming-soon'), {
    recursive: true,
  });
  makeWritable(path.join(outDir, '_axle'));
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><meta name="axle-site-target" content="prod">`;
  fs.writeFileSync(
    path.join(outDir, 'index.html'),
    `<!doctype html><html lang="en"><head>${head}<title>Coming soon | ${escape(title)}</title><link rel="stylesheet" href="/_axle/coming-soon/landing.css"></head><body>${body}</body></html>\n`,
  );
  fs.writeFileSync(
    path.join(outDir, '404.html'),
    `<!doctype html><html lang="en"><head>${head}<title>Not found</title></head><body><h1>Not found</h1></body></html>\n`,
  );
  fs.writeFileSync(path.join(outDir, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
}

/**
 * Stage the kit + overlay into work/site and run `astro build`. files: [{rel, read: () => Buffer}].
 * Returns { outDir, counts, siteCfg, redirects, emails, nextScheduledAt }. now: the scheduling clock (also the kit's date filter).
 */
async function stage({ files, workDir, kitDir, env, title, brand, now = new Date() }) {
  // P5-1: validate the source listing before overlay filtering drops .mmd files.
  // Preview and publish both stage through here.
  const sourcePaths = new Set(files.map((f) => f.rel));
  const svgPaths = new Set(
    files.filter((f) => /\.svg$/i.test(f.rel)).map((f) => f.rel.replace(/\.svg$/i, '.svg')),
  );
  for (const rel of sourcePaths) {
    if (!rel.startsWith('media/diagrams/')) continue;
    if (/\.svg$/i.test(rel)) {
      const source = rel.replace(/\.svg$/i, '.mmd');
      if (!sourcePaths.has(source))
        throw new Error(`orphan SVG ${rel}: missing sibling Mermaid source ${source}`);
    } else if (/\.mmd$/.test(rel)) {
      const svg = rel.replace(/\.mmd$/, '.svg');
      if (!svgPaths.has(svg)) log(`warning: Mermaid source ${rel} has no sibling SVG ${svg}`);
    }
  }
  const site = path.join(workDir, 'site');
  fs.rmSync(site, { recursive: true, force: true });
  fs.mkdirSync(site, { recursive: true });
  for (const e of fs.readdirSync(kitDir)) {
    if (e === 'node_modules' || e === 'dist' || e === '.astro') continue;
    fs.cpSync(path.join(kitDir, e), path.join(site, e), { recursive: true });
  }
  makeWritable(site);
  fs.symlinkSync(path.join(kitDir, 'node_modules'), path.join(site, 'node_modules'));
  const counts = {
    pages: 0,
    blog: 0,
    newsletter: 0,
    authors: 0,
    media: 0,
    overrides: 0,
    skipped: 0,
  };
  const overridePages = new Map();
  let siteYaml = '';
  let redirectsYaml = '';
  let siteFile = 'site/site.yaml';
  let redirectsFile = 'site/redirects.yaml';
  const dated = [];
  for (const f of files) {
    const t = overlayTarget(f.rel);
    if (!t) {
      counts.skipped++;
      log(
        `skip ${f.rel}: not tenant content (code, components and package files are platform-owned)`,
      );
      continue;
    }
    if (t.kind === 'refused') throw new Error(`override ${f.rel} refused: ${t.reason}`);
    if (
      t.kind === 'overrides' &&
      fs.existsSync(path.join(site, t.dest)) &&
      !REPLACEABLE_KIT_FILES.has(t.dest)
    )
      throw new Error(`override ${f.rel} would replace the platform file ${t.dest}`);
    if (t.kind === 'overrides' && t.dest.startsWith('src/pages/')) {
      const route = t.dest
        .slice('src/pages/'.length)
        .replace(/\.astro$/i, '')
        .replace(/(^|\/)index$/, '')
        .replace(/\/$/, '');
      if (overridePages.has(route))
        throw new Error(
          `${overridePages.get(route)} and ${f.rel} both claim /${route}${route ? '/' : ''}`,
        );
      overridePages.set(route, f.rel);
    }
    if (t.kind === 'config') {
      if (t.rel.startsWith('site.')) {
        siteYaml = (await f.read()).toString('utf8');
        siteFile = `site/${t.rel}`;
      } else if (t.rel.startsWith('redirects.')) {
        redirectsYaml = (await f.read()).toString('utf8');
        redirectsFile = `site/${t.rel}`;
      }
      continue;
    }
    const dest = path.join(site, t.dest);
    const body = await f.read();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body);
    if (t.kind === 'blog' || t.kind === 'newsletter')
      dated.push({ kind: t.kind, text: body.toString('utf8') });
    counts[t.kind]++;
  }
  // An .astro route and a pages-collection entry for the same path would both claim it: refuse.
  for (const route of overridePages.keys()) {
    const id = route === '' ? 'home' : route;
    for (const ext of ['.mdx', '.md'])
      if (route !== '' && fs.existsSync(path.join(site, 'src/content/pages', id + ext)))
        throw new Error(`site/pages/${id}${ext} and an .astro override both claim /${route}/`);
  }
  // WR14: both files are validated before astro runs; every problem is reported at once (ConfigError.errors).
  const configErrors = [
    ...validateSiteYaml(siteYaml, siteFile),
    ...validateRedirectsYaml(redirectsYaml, redirectsFile),
  ];
  if (configErrors.length) throw new ConfigError(configErrors);
  const siteCfg = siteConfig(siteYaml, title, siteFile);
  const reds = redirects(redirectsYaml, redirectsFile);
  fs.writeFileSync(path.join(site, 'src/site.json'), JSON.stringify(siteCfg, null, 2));
  fs.writeFileSync(path.join(site, 'src/redirects.json'), JSON.stringify(reds, null, 2));
  fs.writeFileSync(path.join(site, 'src/styles/brand.css'), brandCss(brand));
  const home = path.join(site, 'src/content/pages/home.mdx');
  if (
    !overridePages.has('') &&
    !fs.existsSync(home) &&
    !fs.existsSync(home.replace(/\.mdx$/, '.md'))
  ) {
    fs.copyFileSync(
      path.join(kitDir, 'defaults/index.astro'),
      path.join(site, 'src/pages/index.astro'),
    );
  }
  const outDir = path.join(workDir, 'dist');
  fs.rmSync(outDir, { recursive: true, force: true });
  const r = spawnSync(
    process.execPath,
    [path.join(kitDir, 'node_modules/astro/bin/astro.mjs'), 'build', '--outDir', outDir],
    {
      cwd: site,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...env,
        HOME: env.HOME || '/tmp',
        NODE_OPTIONS: env.NODE_OPTIONS || '--max-old-space-size=1536',
        SITE_URL: env.SITE_URL || '',
        NOINDEX: env.NOINDEX || 'on',
        SITE_TARGET: env.SITE_TARGET === 'prod' ? 'prod' : 'dev',
        SITE_BUILD_NOW: now.toISOString(),
        ASTRO_TELEMETRY_DISABLED: '1',
      },
    },
  );
  const logged = `${r.stdout || ''}${r.stderr || ''}`;
  if (logged) process.stderr.write(logged);
  if (r.status !== 0) {
    const lines = logged
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const interesting = lines.filter((l) => /error|Expected|chrome|Invalid|hero/i.test(l));
    const tail = (interesting.length ? interesting : lines).slice(-8).join(' ').slice(0, 1200);
    const err = new Error(`astro build exited ${r.status}${tail ? `: ${tail}` : ''}`);
    // The raw output tail for the manifest's failed.errorTail (failureRecord bounds and redacts it).
    err.logTail = logged
      .split('\n')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
      .map((s) => s.replace(/\u001b\[[0-9;]*m/g, ''))
      .filter((l) => l.trim())
      .slice(-200);
    throw err;
  }
  fs.writeFileSync(path.join(outDir, '_redirects.json'), JSON.stringify(reds));
  // Email renders: dist/email/<id>/index.html -> emails {id: {html, txt}}; prod does not serve /email/.
  const emails = {};
  const emailDir = path.join(outDir, 'email');
  if (fs.existsSync(emailDir)) {
    for (const id of fs.readdirSync(emailDir)) {
      const p = path.join(emailDir, id, 'index.html');
      if (!fs.existsSync(p)) continue;
      const html = fs.readFileSync(p, 'utf8');
      emails[id] = { html, txt: htmlToText(html) };
    }
    if (env.SITE_TARGET === 'prod') fs.rmSync(emailDir, { recursive: true, force: true });
  }
  return {
    outDir,
    counts,
    siteCfg,
    redirects: reds,
    emails,
    nextScheduledAt: nextScheduledAt(dated, now),
  };
}

/**
 * Object content CI writes last, after the source upload. Dev: `<sourcePrefix>/.published`
 * (the source prefix keeps its trailing slash). Prod: `release.published` beside `release.json`.
 * SITE_PUBLISH_MARKER overrides either.
 */
function publishMarkerName(env) {
  const explicit = String(env.SITE_PUBLISH_MARKER || '').replace(/^\/+/, '');
  if (explicit) return explicit;
  if (env.SITE_TARGET === 'prod') {
    const marker = String(env.RELEASE_MARKER || 'website/release.json');
    if (marker.endsWith('release.json'))
      return `${marker.slice(0, -'release.json'.length)}release.published`;
    return `${marker}.published`;
  }
  const source = String(env.SITE_SOURCE_PREFIX || 'website/src/main/').replace(/\/?$/, '/');
  return `${source}.published`;
}

/** Lock object next to the target prefix, not under it (the publish delete and the sync must not see it). */
function buildLockName(targetPrefix, target) {
  const parent = String(targetPrefix).replace(/[^/]+\/$/, '');
  const which = target === 'prod' ? 'prod' : 'dev';
  return `${parent}.build-lock-${which}`;
}

/** True while a lock object's updated time is inside the steal window. A missing updated time counts as held. */
function lockIsHeld(meta, now, ttlMs) {
  if (!meta) return false;
  if (!Number.isFinite(meta.updated)) return true;
  return now - meta.updated < ttlMs;
}

let activeLock = null;
let watchStop = false;

async function releaseActiveLock() {
  const cur = activeLock;
  activeLock = null;
  if (!cur) return;
  try {
    await remove(cur.bucket, cur.name, cur.tok, cur.generation);
  } catch (e) {
    log(`lock release: ${e.message}`);
  }
}

async function acquireBuildLock(env, bucket, name, tok) {
  const ttlMs =
    (Number(env.SITE_BUILD_LOCK_SECONDS) > 0 ? Number(env.SITE_BUILD_LOCK_SECONDS) : 1500) * 1000;
  const meta = await objectMeta(bucket, name, tok);
  if (lockIsHeld(meta, Date.now(), ttlMs)) return null;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const match = meta && meta.generation ? meta.generation : '0';
  const body = Buffer.from(
    JSON.stringify({
      at: new Date().toISOString(),
      target: env.SITE_TARGET === 'prod' ? 'prod' : 'dev',
    }),
  );
  const got = await uploadIfMatch(bucket, name, body, 'application/json', tok, match);
  if (!got.ok || !got.generation) return null;
  activeLock = { bucket, name, tok, generation: got.generation };
  return got.generation;
}

function clampSeconds(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * One watch observation. A new marker generation waits until it has been stable for debounceMs,
 * or until maxDebounceMs from the first change in the burst, then one build. No generation and a
 * due full check is the backstop. A missing marker (upload in progress, or no marker yet) does not
 * by itself start a build.
 */
function watchDecision({ generation, lastBuilt, armed, now, debounceMs, maxDebounceMs, fullDue }) {
  const gen = generation ? String(generation) : null;
  const built = lastBuilt ? String(lastBuilt) : null;
  if (gen && gen !== built) {
    const same = armed && armed.generation === gen ? armed : null;
    const nextArmed = same || {
      generation: gen,
      since: now,
      firstSeen: armed && armed.firstSeen !== undefined ? armed.firstSeen : now,
    };
    const stable = now - nextArmed.since;
    const burst = now - nextArmed.firstSeen;
    if (stable >= debounceMs || burst >= maxDebounceMs) {
      return {
        action: 'build',
        generation: gen,
        armed: null,
        reason: stable >= debounceMs ? 'marker' : 'marker-burst',
      };
    }
    return { action: 'sleep', generation: gen, armed: nextArmed, reason: 'debounce' };
  }
  if (fullDue) return { action: 'full', generation: gen, armed: null, reason: 'backstop' };
  return { action: 'sleep', generation: gen, armed: null, reason: 'idle' };
}

/** Idle polls sleep the watch interval. A debounce sleeps only until the marker should be checked again. */
function watchSleepMs({ action, armed, now, watchMs, debounceMs }) {
  if (action === 'sleep' && armed) {
    const remain = debounceMs - (now - armed.since);
    return Math.min(watchMs, Math.max(250, remain));
  }
  return watchMs;
}

async function markerStill(env, bucket, tok, expected) {
  if (!expected) return true;
  const gen = await objectGeneration(bucket, publishMarkerName(env), tok);
  if (gen === String(expected)) return true;
  log(
    `publish marker ${publishMarkerName(env)} is ${gen || 'absent'}, not ${expected}; leaving the current tree`,
  );
  return false;
}

async function stampPublishGeneration(manifest, env, bucket, tok, expected) {
  let gen = expected ? String(expected) : null;
  if (!gen) {
    try {
      gen = await objectGeneration(bucket, publishMarkerName(env), tok);
    } catch {
      gen = null;
    }
  }
  manifest.publishGeneration = gen;
  return manifest;
}

async function readRecordedPublishGeneration(env) {
  const bucket = env.SITE_BUCKET;
  if (!bucket) return null;
  const target = env.SITE_TARGET === 'prod' ? 'prod' : 'dev';
  const targetPrefix = (env.SITE_TARGET_PREFIX ?? `website/${target}/`).replace(/\/?$/, '/');
  const tok = await token(env);
  try {
    const parsed = JSON.parse(
      (await download(bucket, `${targetPrefix}.manifest.json`, tok)).toString('utf8'),
    );
    return parsed.publishGeneration ? String(parsed.publishGeneration) : null;
  } catch {
    return null;
  }
}

/**
 * Poll the publish marker and run main only when its generation changed (after a debounce) or the
 * full-check interval elapsed. deps lets tests supply a clock, stat and build. One build at a time
 * because the loop awaits it; the bucket lock covers a Sync hook running beside this process.
 */
async function watch(env = process.env, deps = {}) {
  const watchMs = clampSeconds(env.SITE_WATCH_SECONDS, 30, 1, 3600) * 1000;
  const debounceMs = clampSeconds(env.SITE_DEBOUNCE_SECONDS, 10, 0, 600) * 1000;
  const fullMs = clampSeconds(env.SITE_FULL_CHECK_SECONDS, 900, 60, 86400) * 1000;
  const maxDebounceMs = Math.max(debounceMs, watchMs);
  const nowFn = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const stopped = deps.stopped || (() => watchStop);
  const stat =
    deps.stat ||
    (async () => objectGeneration(env.SITE_BUCKET, publishMarkerName(env), await token(env)));
  const recorded = deps.recorded || (() => readRecordedPublishGeneration(env));
  const build = deps.build || ((expected) => main(env, { expectedGeneration: expected || null }));

  let lastBuilt = null;
  let armed = null;
  let lastFull = nowFn();
  try {
    const rec = await recorded();
    const gen = await stat();
    if (rec && gen && rec === gen) lastBuilt = gen;
  } catch (e) {
    log(`watch start: ${e.message}`);
  }
  log(
    `watching ${env.SITE_BUCKET ? objectUrlOf(env.SITE_BUCKET, publishMarkerName(env)) : publishMarkerName(env)} every ${watchMs / 1000}s (debounce ${debounceMs / 1000}s, full check every ${fullMs / 1000}s)`,
  );

  while (!stopped()) {
    let decision = { action: 'sleep', armed: null, reason: 'idle' };
    try {
      const gen = await stat();
      const now = nowFn();
      const firstSeen = armed && armed.firstSeen !== undefined ? armed.firstSeen : now;
      decision = watchDecision({
        generation: gen,
        lastBuilt,
        armed,
        now,
        debounceMs,
        maxDebounceMs,
        fullDue: now - lastFull >= fullMs,
      });
      armed = decision.armed;
      if (decision.reason !== 'idle')
        log(
          `watch ${publishMarkerName(env)}: ${decision.reason}${decision.generation ? ` ${decision.generation}` : ''}`,
        );
      if (decision.action === 'build' || decision.action === 'full') {
        // Full checks carry the generation too, so a marker that moves during the build is not
        // recorded as built. A missing marker stays a missing marker: do not adopt one that appears mid-build.
        const expected = decision.generation || null;
        const again = expected ? await stat() : null;
        if (expected && again !== expected) {
          armed = again ? { generation: again, since: now, firstSeen } : null;
          decision = { action: 'sleep', armed, reason: 'debounce' };
        } else {
          const result = await build(expected);
          const moved = result && result.reason === 'marker-moved';
          const locked = result && result.reason === 'locked';
          if (locked && expected) {
            armed = {
              generation: expected,
              since: now - debounceMs,
              firstSeen: now - maxDebounceMs,
            };
            decision = { action: 'sleep', armed, reason: 'locked' };
          } else if (!moved && !locked) {
            if (expected) lastBuilt = expected;
            lastFull = nowFn();
            armed = null;
          } else if (moved) armed = null;
        }
      }
    } catch (e) {
      log(`watch tick failed: ${e.message}`);
      decision = { action: 'sleep', armed: null, reason: 'error' };
    }
    if (stopped()) break;
    await sleep(
      watchSleepMs({
        action: decision.action,
        armed: decision.armed,
        now: nowFn(),
        watchMs,
        debounceMs,
      }),
    );
  }
}

/** One build run. Returns { skipped, reason, manifest? } (tests call it with a local-mode env). */
async function main(env = process.env, opts = {}) {
  const now = buildNow(env);
  const workDir = env.WORK_DIR || '/work';
  const kitDir = env.KIT_DIR || '/app/kit';
  const target = env.SITE_TARGET === 'prod' ? 'prod' : 'dev';
  const title = env.SITE_TITLE || '';
  fs.mkdirSync(workDir, { recursive: true });

  // Local mode (image test stage, developers): overlay from a directory, output to a directory.
  if (env.SITE_LOCAL_SOURCE) {
    const src = env.SITE_LOCAL_SOURCE;
    const rels = walk(src).filter((rel) => safeRel(rel, ''));
    const limits = sourceLimits(env);
    assertSourceListing(
      rels.map((rel) => ({ name: rel, size: String(fs.statSync(path.join(src, rel)).size) })),
      limits,
    );
    const out = env.SITE_LOCAL_OUT || path.join(workDir, 'out');
    const md5 = (rel) =>
      crypto
        .createHash('md5')
        .update(fs.readFileSync(path.join(src, rel)))
        .digest('base64');
    const hash = `${sourceHash(rels.map((rel) => ({ name: rel, md5Hash: md5(rel) })))}:${configHash(env, { title, target, kitDir })}`;
    let previous = null;
    try {
      previous = JSON.parse(fs.readFileSync(path.join(out, '.manifest.json'), 'utf8'));
    } catch {
      /* first build */
    }
    const decision = buildDecision({ previous, hash, now, force: env.FORCE_BUILD === 'true' });
    if (!decision.build) {
      log(`local: unchanged since ${previous.builtAt}; nothing to build`);
      return { skipped: true, reason: decision.reason };
    }
    let localDownloaded = 0;
    const files = rels.map((rel) => ({
      rel,
      read: async () => {
        const buf = fs.readFileSync(path.join(src, rel));
        localDownloaded = assertDownloadedObject(rel, buf, localDownloaded, limits);
        return buf;
      },
    }));
    const brand = env.BRAND_FILE ? JSON.parse(fs.readFileSync(env.BRAND_FILE, 'utf8')) : null;
    let source = null;
    try {
      source = readSource(fs.readFileSync(path.join(src, '.source.json'), 'utf8'));
    } catch {
      /* no .source.json */
    }
    let b;
    try {
      b = await stage({ files, workDir, kitDir, env, title, brand, now });
    } catch (e) {
      const failed = buildFailureManifest(previous, { hash, now, error: e, source });
      if (failed)
        fs.writeFileSync(path.join(out, '.manifest.json'), JSON.stringify(failed, null, 2));
      throw e;
    }
    fs.rmSync(out, { recursive: true, force: true });
    fs.cpSync(b.outDir, out, { recursive: true });
    fs.mkdirSync(path.join(out, '.email'), { recursive: true });
    for (const [id, e] of Object.entries(b.emails)) {
      fs.writeFileSync(path.join(out, '.email', `${id}.html`), e.html);
      fs.writeFileSync(path.join(out, '.email', `${id}.txt`), e.txt);
    }
    const manifest = {
      ...buildManifest({
        now,
        hash,
        target,
        env,
        b,
        files: walk(b.outDir).length,
        emails: Object.keys(b.emails).length,
        release: null,
        sourcePrefix: null,
        source,
      }),
      local: true,
    };
    fs.writeFileSync(path.join(out, '.manifest.json'), JSON.stringify(manifest, null, 2));
    log(`local build (${decision.reason}): ${manifest.files} file(s) -> ${out}`);
    return { skipped: false, reason: decision.reason, manifest };
  }

  const bucket = env.SITE_BUCKET;
  if (!bucket) throw new Error('SITE_BUCKET is required');
  const targetPrefix = (env.SITE_TARGET_PREFIX ?? `website/${target}/`).replace(/\/?$/, '/');
  const emailPrefix = (env.EMAIL_PREFIX ?? 'website/email/').replace(/\/?$/, '/');
  let sourcePrefix = (env.SITE_SOURCE_PREFIX ?? 'website/src/main/').replace(/\/?$/, '/');
  const tok = await token(env);
  const lockName = buildLockName(targetPrefix, target);
  if (env.SITE_BUILD_LOCK !== 'off') {
    const lockGen = await acquireBuildLock(env, bucket, lockName, tok);
    if (!lockGen) {
      log(`build lock ${objectUrlOf(bucket, lockName)} is held; not starting a second build`);
      return { skipped: true, reason: 'locked' };
    }
  }
  try {
    // prod: the source is the release snapshot named by the marker the content CI writes on the
    // site-v* tag the Control API creates for an approved site-publish request.
    let release = null;
    if (target === 'prod' && env.RELEASE_MARKER) {
      try {
        release = JSON.parse((await download(bucket, env.RELEASE_MARKER, tok)).toString('utf8'));
      } catch {
        release = null;
      }
      if (!release || !/^[A-Za-z0-9._-]{1,100}$/.test(String(release.tag || ''))) {
        let previous = null;
        try {
          previous = JSON.parse(
            (await download(bucket, `${targetPrefix}.manifest.json`, tok)).toString('utf8'),
          );
        } catch {
          /* none */
        }
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (previous && previous.placeholder && env.FORCE_BUILD !== 'true') {
          log('no release marker; placeholder already published');
          return { skipped: true, reason: 'placeholder' };
        }
        log(
          `no release marker at ${objectUrlOf(bucket, env.RELEASE_MARKER)}; publishing the placeholder tree`,
        );
        const outDir = path.join(workDir, 'dist');
        placeholderTree(outDir, title || 'Site');
        const manifest = {
          builtAt: now.toISOString(),
          sourceHash: 'placeholder',
          target,
          placeholder: true,
          release: null,
          source: null,
          nextScheduledAt: null,
          checks: null,
          url: env.SITE_URL || '',
          noindex: true,
          files: walk(outDir).length,
        };
        await stampPublishGeneration(manifest, env, bucket, tok, opts.expectedGeneration);
        await publish({ bucket, tok, outDir, targetPrefix, manifest });
        return { skipped: false, reason: 'placeholder', manifest };
      }
      sourcePrefix = `${(env.RELEASE_PREFIX ?? 'website/src/release/').replace(/\/?$/, '/')}${release.tag}/`;
    }

    if (!(await markerStill(env, bucket, tok, opts.expectedGeneration)))
      return { skipped: true, reason: 'marker-moved' };
    const listed = await list(bucket, sourcePrefix, tok);
    if (!(await markerStill(env, bucket, tok, opts.expectedGeneration)))
      return { skipped: true, reason: 'marker-moved' };
    const sources = listed.filter((it) => safeRel(it.name, sourcePrefix));
    const limits = sourceLimits(env);
    assertSourceListing(sources, limits);
    const hash = `${sourceHash(sources)}:${
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      configHash(env, { title, target, releaseTag: release && release.tag, kitDir })
    }`;
    log(
      `source ${objectUrlOf(bucket, sourcePrefix)}: ${sources.length} object(s), hash ${hash.slice(0, 12)}${release ? `, release ${release.tag}` : ''}`,
    );
    if (target === 'prod' && release && sources.length === 0)
      throw new Error(
        `release ${release.tag} has no published snapshot under gs://${bucket}/${sourcePrefix} (content CI on the tag not finished?)`,
      );

    let previous = null;
    try {
      previous = JSON.parse(
        (await download(bucket, `${targetPrefix}.manifest.json`, tok)).toString('utf8'),
      );
    } catch {
      /* first build */
    }
    const decision = buildDecision({ previous, hash, now, force: env.FORCE_BUILD === 'true' });
    if (!decision.build) {
      log(
        `unchanged since ${previous.builtAt}${previous.nextScheduledAt ? `, next scheduled ${previous.nextScheduledAt}` : ''}; nothing to build`,
      );
      console.log(
        JSON.stringify({
          type: 'site.build',
          bucket,
          targetPrefix,
          target,
          skipped: true,
          sourceHash: hash,
        }),
      );
      return { skipped: true, reason: decision.reason };
    }
    log(`building: ${decision.reason}`);
    // The commit the content CI published (not part of sourceHash: a commit that leaves site/ untouched does not rebuild).
    let source = null;
    if (listed.some((it) => it.name === `${sourcePrefix}.source.json`)) {
      try {
        source = readSource(
          (await download(bucket, `${sourcePrefix}.source.json`, tok)).toString('utf8'),
        );
      } catch (e) {
        log(`.source.json not read: ${e.message}`);
      }
    }

    let brand = null;
    if (env.BRAND_BUCKET && env.BRAND_OBJECT) {
      try {
        brand = JSON.parse(
          (await download(env.BRAND_BUCKET, env.BRAND_OBJECT, tok)).toString('utf8'),
        );
      } catch (e) {
        log(`brand.json not applied: ${e.message}`);
      }
    }
    let downloaded = 0;
    const files = sources.map((it) => ({
      rel: safeRel(it.name, sourcePrefix),
      read: async () => {
        const buf = await download(bucket, it.name, tok);
        downloaded = assertDownloadedObject(it.name, buf, downloaded, limits);
        return buf;
      },
    }));
    let b;
    try {
      b = await stage({
        files,
        workDir,
        kitDir,
        env,
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        title: title || (brand && brand.displayName) || '',
        brand,
        now,
      });
    } catch (e) {
      if (
        opts.expectedGeneration &&
        !(await markerStill(env, bucket, tok, opts.expectedGeneration))
      )
        return { skipped: true, reason: 'marker-moved' };
      if (e instanceof ConfigError)
        for (const x of e.errors) log(`config error ${formatConfigError(x)}`);
      else log(`build failed: ${redactSecrets(String(e.message || e)).slice(0, 500)}`);
      const failed = buildFailureManifest(previous, { hash, now, error: e, source });
      if (failed)
        await upload(
          bucket,
          `${targetPrefix}.manifest.json`,
          Buffer.from(JSON.stringify(failed, null, 2)),
          'application/json',
          tok,
          'no-cache',
        );
      console.log(
        JSON.stringify({
          type: 'site.build',
          bucket,
          targetPrefix,
          target,
          failed: true,
          sourceHash: hash,
          ...(e instanceof ConfigError
            ? { configErrors: e.errors }
            : { reason: redactSecrets(String(e.message || e)).slice(0, 500) }),
          ...(source?.sha ? { sha: source.sha } : {}),
        }),
      );
      throw e;
    }
    if (!(await markerStill(env, bucket, tok, opts.expectedGeneration)))
      return { skipped: true, reason: 'marker-moved' };
    log(
      `overlay ${JSON.stringify(b.counts)}; built (${target}, noindex ${env.NOINDEX || 'on'}, ${env.SITE_URL || 'no SITE_URL'})`,
    );

    // Rendered newsletter issues -> email/ (HTML + text). Nothing is sent from here.
    let emailsUploaded = 0;
    for (const [id, e] of Object.entries(b.emails)) {
      await upload(
        bucket,
        `${emailPrefix}${id}.html`,
        Buffer.from(e.html),
        'text/html; charset=utf-8',
        tok,
        'no-cache',
      );
      await upload(
        bucket,
        `${emailPrefix}${id}.txt`,
        Buffer.from(e.txt),
        'text/plain; charset=utf-8',
        tok,
        'no-cache',
      );
      emailsUploaded++;
    }

    const files2 = walk(b.outDir);
    const manifest = buildManifest({
      now,
      hash,
      target,
      env,
      b,
      files: files2.length,
      emails: emailsUploaded,
      release,
      sourcePrefix,
      source,
    });
    await stampPublishGeneration(manifest, env, bucket, tok, opts.expectedGeneration);
    const stats = await publish({ bucket, tok, outDir: b.outDir, targetPrefix, manifest });
    console.log(
      JSON.stringify({
        type: 'site.build',
        bucket,
        targetPrefix,
        target,
        ...stats,
        emails: emailsUploaded,
        sourceHash: hash,
        release: manifest.release,
        source: manifest.source,
        nextScheduledAt: manifest.nextScheduledAt,
      }),
    );
    return { skipped: false, reason: decision.reason, manifest };
  } finally {
    await releaseActiveLock();
  }
}

/** rsync-style upload of outDir to targetPrefix, then the manifest last (the sync waits for it). */
async function publish({ bucket, tok, outDir, targetPrefix, manifest }) {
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
    const immutable = rel.startsWith('_astro/');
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
  return { files: files.length, uploaded, deleted };
}

/** `node build.js --validate <dir>`: the content-CI check (exit 1 with file, path and reason per problem). */
function validateCli(dir) {
  const errors = validateSiteDir(dir);
  for (const e of errors) {
    if (process.env.GITHUB_ACTIONS === 'true')
      console.log(`::error file=${e.file}::${e.path ? `${e.path}: ` : ''}${e.reason}`);
    console.error(formatConfigError(e));
  }
  if (errors.length) {
    console.error(`${errors.length} site config problem(s)`);
    return 1;
  }
  console.log('site config ok');
  return 0;
}

if (require.main === module && process.argv[2] === '--validate') {
  process.exitCode = validateCli(process.argv[3] || '.');
} else if (require.main === module) {
  process.once('SIGTERM', () => {
    watchStop = true;
    releaseActiveLock().finally(() => process.exit(143));
  });
  const watchSeconds = Number(process.env.SITE_WATCH_SECONDS || 0);
  const run = watchSeconds > 0 ? watch(process.env) : main(process.env);
  run.catch((e) => {
    console.error(`FATAL: ${e.message}`);
    process.exit(1);
  });
}
module.exports = {
  failureRecord,
  redactSecrets,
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
  objectGeneration,
  objectMeta,
  uploadIfMatch,
  acquireBuildLock,
  objectUrlOf,
  main,
  watch,
  watchDecision,
  watchSleepMs,
  publishMarkerName,
  buildLockName,
  lockIsHeld,
  stage,
  safeRel,
  overlayTarget,
  sourceHash,
  brandCss,
  siteConfig,
  redirects,
  htmlToText,
  walk,
  placeholderTree,
  makeWritable,
  readSource,
  nextScheduledAt,
  buildDecision,
  siteChecks,
  routeOf,
  validateSiteYaml,
  validateRedirectsYaml,
  validateSiteDir,
  ConfigError,
};
