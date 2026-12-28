// Fake object stores for tests (plan unit A3): an in-process HTTP server that speaks enough of the Cloud Storage
// JSON API and of Blob REST for objects.js. Canonical copy: tools/objects/node/fake-storage.js; services copy it
// next to their tests byte-identically (tools/objects/test.sh).
//
//   const s = await fakeStorage();   // s.gcsEndpoint, s.blobEndpoint ('http://127.0.0.1:<port>/blob/{account}')
//   fakeStorage({ tls: { key, cert } }) serves https instead (SDKs that send bearer tokens over TLS only)
//   s.objects  Map '<bucket-or-account/container>/<key>' -> { data, contentType, cacheControl, version, md5 }
//              (version = GCS generation / Blob ETag, bumped on every write; md5 = base64, absent on block lists;
//              updated = write time, ISO)
//   s.requests every request: { method, path, query, headers }
//   s.failNext(n, status) answers the next n data writes (media/resumable chunk/Put Blob/Put Block) with `status`
//   s.token    the bearer every request must carry ('test-token' unless given)
//   await s.close()

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';

export async function fakeStorage({ token = 'test-token', listPage = 2, tls = null } = {}) {
  const state = {
    objects: new Map(),
    requests: [],
    blocks: new Map(),
    sessions: new Map(),
    fail: { n: 0, status: 503 },
    token,
  };
  state.failNext = (n = 1, status = 503) => {
    state.fail = { n, status };
  };
  const read = (req) =>
    new Promise((resolve) => {
      const c = [];
      req.on('data', (d) => c.push(d));
      req.on('end', () => resolve(Buffer.concat(c)));
    });
  // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
  const takeFailure = () => (state.fail.n > 0 ? (state.fail.n--, state.fail.status) : 0);
  let versions = 0;
  const md5 = (buf) => createHash('md5').update(buf).digest('base64');
  /** Stores one object version; `version` is the GCS generation (digits) or Blob ETag ("0x<n>"). */
  const store = (id, data, { contentType, cacheControl = null, blob = false, withMd5 = true }) => {
    versions++;
    const o = {
      data,
      contentType,
      cacheControl,
      version: blob ? `"0x${versions}"` : String(versions),
      md5: withMd5 ? md5(data) : null,
      updated: new Date().toISOString(),
    };
    state.objects.set(id, o);
    return o;
  };
  /** GCS ifGenerationMatch: 0 = must not exist, n = current generation must be n. */
  const gcsCondition = (o, match) =>
    match === null ? true : match === '0' ? !o : Boolean(o) && o.version === match;
  /** multipart/related upload: JSON metadata part, then the media part. */
  const multipart = (req, body) => {
    const b = /boundary=([^;]+)/.exec(req.headers['content-type'] || '')?.[1];
    const parts = body
      .toString('latin1')
      .split(`--${b}`)
      .slice(1, -1)
      .map((part) => part.replace(/^\r\n/, ''));
    const meta = JSON.parse(parts[0].slice(parts[0].indexOf('\r\n\r\n') + 4).replace(/\r\n$/, ''));
    const media = parts[1].slice(parts[1].indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
    return { meta, data: Buffer.from(media, 'latin1') };
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await read(req);
    state.requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      bytes: body.length,
    });
    const send = (code, payload = '', headers = {}) => {
      const buf = Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
      res.writeHead(code, {
        'content-length': String(
          req.method === 'HEAD' ? (headers['content-length'] ?? buf.length) : buf.length,
        ),
        ...headers,
      });
      res.end(req.method === 'HEAD' ? undefined : buf);
    };
    const json = (code, obj, headers = {}) =>
      send(code, JSON.stringify(obj), { 'content-type': 'application/json', ...headers });
    const authed = req.headers.authorization === `Bearer ${state.token}`;

    // ---- Cloud Storage resumable session URIs (no bearer: the session URI is the credential) ----
    const sm = /^\/gcs-session\/(s\d+)$/.exec(url.pathname);
    if (sm) {
      const s = state.sessions.get(sm[1]);
      if (!s) return json(404, { error: 'no session' });
      if (req.method === 'DELETE') {
        s.cancelled = true;
        return send(499);
      }
      const range = req.headers['content-range'] || '';
      const done = () =>
        json(200, {
          name: s.key,
          bucket: s.bucket,
          size: String(s.buf.length),
          generation: state.objects.get(`${s.bucket}/${s.key}`)?.version ?? null,
        });
      if (range === 'bytes */*') {
        if (s.done) return done();
        return s.buf.length ? send(308, '', { range: `bytes=0-${s.buf.length - 1}` }) : send(308);
      }
      const cr = /^bytes (\*|(\d+)-(\d+))\/(\*|\d+)$/.exec(range);
      if (!cr) return json(400, { error: `bad content-range ${range}` });
      if (cr[1] !== '*') {
        const f = takeFailure();
        if (f) return json(f, { error: 'injected' });
        if (Number(cr[2]) !== s.buf.length) return json(400, { error: 'offset' });
        s.buf = Buffer.concat([s.buf, body]);
      }
      if (cr[4] !== '*') {
        s.done = true;
        store(`${s.bucket}/${s.key}`, s.buf, { contentType: s.contentType });
        return done();
      }
      return send(308, '', { range: `bytes=0-${s.buf.length - 1}` });
    }

    // ---- Cloud Storage JSON API ----
    if (
      url.pathname.startsWith('/upload/storage/v1/b/') ||
      url.pathname.startsWith('/storage/v1/b/')
    ) {
      if (!authed) return json(401, { error: 'unauthenticated' });
      const parts = url.pathname.split('/');
      if (parts[1] === 'upload') {
        const bucket = decodeURIComponent(parts[5]);
        let key = url.searchParams.get('name');
        if (url.searchParams.get('uploadType') === 'resumable') {
          const id = `s${state.sessions.size + 1}`;
          state.sessions.set(id, {
            bucket,
            key,
            contentType: req.headers['x-upload-content-type'],
            buf: Buffer.alloc(0),
          });
          return send(200, '', {
            location: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}/gcs-session/${id}`,
          });
        }
        const f = takeFailure();
        if (f) return json(f, { error: 'injected' });
        let data = body;
        let contentType = req.headers['content-type'];
        let cacheControl = null;
        if (url.searchParams.get('uploadType') === 'multipart') {
          const m = multipart(req, body);
          ({ data } = m);
          key = m.meta.name;
          contentType = m.meta.contentType;
          cacheControl = m.meta.cacheControl || null;
        }
        if (
          !gcsCondition(
            state.objects.get(`${bucket}/${key}`),
            url.searchParams.get('ifGenerationMatch'),
          )
        )
          return json(412, { error: 'conditionNotMet' });
        const o = store(`${bucket}/${key}`, data, { contentType, cacheControl });
        return json(200, {
          name: key,
          bucket,
          size: String(data.length),
          generation: o.version,
          md5Hash: o.md5,
        });
      }
      const bucket = decodeURIComponent(parts[4]);
      if (parts.length === 6) {
        const prefix = url.searchParams.get('prefix') || '';
        const keys = [...state.objects.keys()]
          .filter((k) => k.startsWith(`${bucket}/${prefix}`))
          .sort();
        const start = Number(url.searchParams.get('pageToken') || 0);
        const page = keys.slice(start, start + listPage);
        const items = page.map((k) => {
          const o = state.objects.get(k);
          return {
            name: k.slice(bucket.length + 1),
            size: String(o.data.length),
            updated: o.updated || '2026-10-22T00:00:00.000Z',
            contentType: o.contentType,
            generation: o.version,
            ...(o.md5 ? { md5Hash: o.md5 } : {}),
          };
        });
        return json(200, {
          items,
          ...(start + listPage < keys.length ? { nextPageToken: String(start + listPage) } : {}),
        });
      }
      const key = decodeURIComponent(parts.slice(6).join('/'));
      const o = state.objects.get(`${bucket}/${key}`);
      if (req.method === 'DELETE') {
        if (!o) return json(404, {});
        if (!gcsCondition(o, url.searchParams.get('ifGenerationMatch')))
          return json(412, { error: 'conditionNotMet' });
        state.objects.delete(`${bucket}/${key}`);
        return send(204);
      }
      if (!o) return json(404, { error: 'notFound' });
      if (url.searchParams.get('alt') === 'media') {
        const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (r)
          return send(206, o.data.subarray(Number(r[1]), r[2] ? Number(r[2]) + 1 : undefined), {
            'content-type': o.contentType,
          });
        return send(200, o.data, { 'content-type': o.contentType });
      }
      return json(200, {
        name: key,
        bucket,
        size: String(o.data.length),
        contentType: o.contentType,
        etag: 'CAE=',
        updated: o.updated || '2026-10-22T00:00:00.000Z',
        generation: o.version,
        ...(o.md5 ? { md5Hash: o.md5 } : {}),
        ...(o.cacheControl ? { cacheControl: o.cacheControl } : {}),
      });
    }

    // ---- Blob REST: /blob/<account>/<container>[/<key>] ----
    if (url.pathname.startsWith('/blob/')) {
      const [, , account, container, ...rest] = url.pathname.split('/');
      const key = rest.map(decodeURIComponent).join('/');
      const id = `${account}/${container}/${key}`;
      const err = (code, ec) =>
        send(code, `<?xml version="1.0" encoding="utf-8"?><Error><Code>${ec}</Code></Error>`, {
          'x-ms-error-code': ec,
          'content-type': 'application/xml',
        });
      if (!authed) return err(401, 'InvalidAuthenticationInfo');
      // Any service version is served (the Azure SDK in Pulse sends its own); objects.js pins 2024-11-04 (tested there).
      if (!req.headers['x-ms-version']) return err(400, 'MissingRequiredHeader');
      const comp = url.searchParams.get('comp');
      if (!key && url.searchParams.get('restype') === 'container' && comp === 'list') {
        const prefix = url.searchParams.get('prefix') || '';
        const keys = [...state.objects.keys()]
          .filter((k) => k.startsWith(`${account}/${container}/${prefix}`))
          .sort();
        const start = Number(url.searchParams.get('marker') || 0);
        const page = keys.slice(start, start + listPage);
        const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
        const blobs = page
          .map((k) => {
            const o = state.objects.get(k);
            return `<Blob><Name>${esc(k.slice(account.length + container.length + 2))}</Name><Properties><Last-Modified>${new Date(o.updated || '2026-10-22T00:00:00Z').toUTCString()}</Last-Modified><Etag>${String(o.version || '0x0').replace(/"/g, '')}</Etag><Content-Length>${o.data.length}</Content-Length><Content-Type>${o.contentType}</Content-Type>${o.md5 ? `<Content-MD5>${o.md5}</Content-MD5>` : ''}<BlobType>BlockBlob</BlobType></Properties></Blob>`;
          })
          .join('');
        const next = start + listPage < keys.length ? String(start + listPage) : '';
        return send(
          200,
          `<?xml version="1.0" encoding="utf-8"?><EnumerationResults><Prefix>${esc(prefix)}</Prefix><Blobs>${blobs}</Blobs><NextMarker>${next}</NextMarker></EnumerationResults>`,
          { 'content-type': 'application/xml' },
        );
      }
      const o = state.objects.get(id);
      if (req.method === 'PUT' && comp === 'block') {
        const f = takeFailure();
        if (f) return err(f, 'ServerBusy');
        if (createHash('md5').update(body).digest('base64') !== req.headers['content-md5'])
          return err(400, 'Md5Mismatch');
        const blocks = state.blocks.get(id) || new Map();
        blocks.set(url.searchParams.get('blockid'), body);
        state.blocks.set(id, blocks);
        return send(201);
      }
      if (req.method === 'PUT' && comp === 'blocklist') {
        if (req.headers['if-none-match'] === '*' && o) return err(409, 'BlobAlreadyExists');
        const ids = [...body.toString().matchAll(/<Latest>([^<]+)<\/Latest>/g)].map((m) => m[1]);
        const blocks = state.blocks.get(id) || new Map();
        if (ids.some((b) => !blocks.has(b))) return err(400, 'InvalidBlockList');
        const committed = store(id, Buffer.concat(ids.map((b) => blocks.get(b))), {
          contentType: req.headers['x-ms-blob-content-type'] || 'application/octet-stream',
          blob: true,
          withMd5: false,
        });
        state.blocks.delete(id);
        return send(201, '', { etag: committed.version });
      }
      if (req.method === 'PUT') {
        if (req.headers['x-ms-blob-type'] !== 'BlockBlob') return err(400, 'MissingRequiredHeader');
        const f = takeFailure();
        if (f) return err(f, 'ServerBusy');
        if (req.headers['if-none-match'] === '*' && o) return err(409, 'BlobAlreadyExists');
        if (req.headers['if-match'] && (!o || o.version !== req.headers['if-match']))
          return err(412, 'ConditionNotMet');
        const written = store(id, body, {
          contentType:
            req.headers['x-ms-blob-content-type'] ||
            req.headers['content-type'] ||
            'application/octet-stream',
          cacheControl: req.headers['x-ms-blob-cache-control'] || null,
          blob: true,
        });
        return send(201, '', { etag: written.version, 'content-md5': written.md5 });
      }
      if (!o) return err(404, 'BlobNotFound');
      if (req.method === 'DELETE') {
        if (req.headers['if-match'] && o.version !== req.headers['if-match'])
          return err(412, 'ConditionNotMet');
        state.objects.delete(id);
        return send(202);
      }
      const props = {
        'content-type': o.contentType,
        etag: o.version || '"0x0"',
        'last-modified': new Date(o.updated || '2026-10-22T00:00:00Z').toUTCString(),
        'x-ms-blob-type': 'BlockBlob',
        ...(o.cacheControl ? { 'cache-control': o.cacheControl } : {}),
        ...(o.md5 ? { 'content-md5': o.md5 } : {}),
      };
      if (req.method === 'HEAD')
        return send(200, '', { ...props, 'content-length': String(o.data.length) });
      const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers['x-ms-range'] || '');
      if (r)
        return send(206, o.data.subarray(Number(r[1]), r[2] ? Number(r[2]) + 1 : undefined), props);
      return send(200, o.data, props);
    }
    return json(404, { error: `unrouted ${req.method} ${url.pathname}` });
  };
  const server = tls ? createTlsServer(tls, handler) : createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
  state.gcsEndpoint = origin;
  state.blobEndpoint = `${origin}/blob/{account}`;
  state.close = () => new Promise((r) => server.close(r));
  return state;
}
