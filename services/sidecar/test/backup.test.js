// Backups stream tar.gz straight into a GCS resumable upload (objects.putStream): nothing is staged
// in the sidecar's tmp volume (the 256Mi emptyDir evicted the gateway pod on
// every six-hourly backup once the archive outgrew it), memory is bounded by one
// chunk, and a failed tar never finalizes an object.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { Backup, backupObjectName } from '../src/backup.js';
import { CHUNK_UNIT, createObjects } from '../src/objects/objects.js';

const MiB = 1024 * 1024;

// Minimal GCS JSON API: resumable session init, chunked PUT with Content-Range
// (308 + Range while incomplete, 200 + metadata once the declared total lands),
// status queries (`bytes */*`), session cancel (DELETE -> 499) and simple media
// uploads for the manifest. `failDataPut` drops one data chunk with a 503.
async function fakeGcs({ failDataPut = null, initStatus = 200, onPut = null } = {}) {
  const state = {
    objects: new Map(),
    sessions: new Map(),
    puts: [],
    deletes: [],
    statusQueries: 0,
    maxBody: 0,
  };
  let dataPuts = 0;
  const body = (req) =>
    new Promise((resolve) => {
      const c = [];
      req.on('data', (d) => c.push(d));
      req.on('end', () => resolve(Buffer.concat(c)));
    });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (code, obj, headers = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && url.pathname.startsWith('/upload/storage/v1/b/')) {
      const bucket = decodeURIComponent(url.pathname.split('/')[5]);
      const name = url.searchParams.get('name');
      const buf = await body(req);
      if (url.searchParams.get('uploadType') === 'media') {
        state.objects.set(`${bucket}/${name}`, { buf, contentType: req.headers['content-type'] });
        return json(200, { name, bucket, size: String(buf.length) });
      }
      if (initStatus !== 200) return json(initStatus, { error: 'nope' });
      const id = `s${state.sessions.size + 1}`;
      state.sessions.set(id, {
        bucket,
        name,
        contentType: req.headers['x-upload-content-type'],
        buf: Buffer.alloc(0),
        done: false,
      });
      res.writeHead(200, { location: `http://127.0.0.1:${server.address().port}/session/${id}` });
      return res.end();
    }
    const m = url.pathname.match(/^\/session\/(s\d+)$/);
    if (!m || !state.sessions.has(m[1])) return json(404, { error: 'no session' });
    const s = state.sessions.get(m[1]);
    if (req.method === 'DELETE') {
      state.deletes.push(m[1]);
      res.writeHead(499);
      return res.end();
    }
    if (req.method !== 'PUT') return json(405, {});
    const range = req.headers['content-range'] || '';
    const buf = await body(req);
    if (onPut) await onPut();
    state.puts.push({ range, len: buf.length });
    state.maxBody = Math.max(state.maxBody, buf.length);
    const done = () =>
      json(200, { name: s.name, bucket: s.bucket, size: String(s.buf.length), generation: '1' });
    if (range === 'bytes */*') {
      state.statusQueries++;
      if (s.done) return done();
      if (!s.buf.length) {
        res.writeHead(308);
        return res.end();
      }
      res.writeHead(308, { range: `bytes=0-${s.buf.length - 1}` });
      return res.end();
    }
    const cr = range.match(/^bytes (\*|(\d+)-(\d+))\/(\*|\d+)$/);
    if (!cr) return json(400, { error: `bad content-range ${range}` });
    if (cr[1] !== '*') {
      dataPuts++;
      if (failDataPut && dataPuts === failDataPut) {
        failDataPut = null;
        return json(503, { error: 'flake' });
      }
      const start = Number(cr[2]);
      if (start !== s.buf.length)
        return json(400, { error: `start ${start} != committed ${s.buf.length}` });
      if (Number(cr[3]) - start + 1 !== buf.length) return json(400, { error: 'length mismatch' });
      s.buf = Buffer.concat([s.buf, buf]);
    }
    if (cr[4] !== '*') {
      if (Number(cr[4]) !== s.buf.length)
        return json(400, { error: `total ${cr[4]} != committed ${s.buf.length}` });
      s.done = true;
      state.objects.set(`${s.bucket}/${s.name}`, { buf: s.buf, contentType: s.contentType });
      return done();
    }
    res.writeHead(308, { range: `bytes=0-${s.buf.length - 1}` });
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${server.address().port}/upload/storage/v1`;
  state.close = () => new Promise((r) => server.close(r));
  return state;
}

function objectsFor(gcs, { sleep = async () => {} } = {}) {
  return createObjects({
    token: async () => 'test-token',
    gcsEndpoint: gcs.url.replace(/\/upload\/storage\/v1$/, ''),
    sleep,
  });
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// A state PVC look-alike: many files, random (incompressible) content so the
// archive stays large. Returns the tree root and every file's digest.
async function syntheticState(root, { files = 1500, dirs = 30, minKb = 1, maxKb = 64 } = {}) {
  const digests = new Map();
  for (const d of ['overlay', 'workspace', 'memory', 'tenant-skills'])
    await fs.mkdir(join(root, d), { recursive: true });
  await fs.writeFile(join(root, 'overlay', 'agents.local.json5'), '{ "entries": {} }\n');
  digests.set('overlay/agents.local.json5', sha256(Buffer.from('{ "entries": {} }\n')));
  for (let i = 0; i < files; i++) {
    const rel = join('workspace', `persona-${i % dirs}`, `file-${i}.bin`);
    await fs.mkdir(join(root, 'workspace', `persona-${i % dirs}`), { recursive: true });
    const data = randomBytes((minKb + Math.floor(Math.random() * (maxKb - minKb))) * 1024);
    await fs.writeFile(join(root, rel), data);
    digests.set(rel, sha256(data));
  }
  return digests;
}

async function extractDigests(archive, into) {
  await fs.mkdir(into, { recursive: true });
  await new Promise((resolve, reject) => {
    const p = spawn('tar', ['-C', into, '-xzf', archive]);
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar -x exited ${code}`))));
  });
  const out = new Map();
  async function walk(dir, rel) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(p, r);
      else out.set(r, sha256(await fs.readFile(p)));
    }
  }
  await walk(into, '');
  return out;
}

function fixture({ gcs, root, tmp, chunkBytes = MiB, audits = [], tarCommand, sleep }) {
  const objects = objectsFor(gcs, { sleep });
  const controlApi = {
    enabled: true,
    async postAudit(type, payload) {
      audits.push({ type, payload });
    },
  };
  const config = {
    stateDir: root,
    backup: {
      bucket: 'tenant-backups',
      include: ['overlay', 'workspace', 'memory', 'tenant-skills', 'sessions'],
      tmpDir: tmp,
      chunkBytes,
    },
  };
  return new Backup({ config, objects, controlApi, slug: 'acme', tarCommand });
}

test('streams a large state tree to GCS in bounded chunks; tmp volume untouched; archive restores byte-for-byte', async () => {
  const scratch = await fs.mkdtemp(join(tmpdir(), 'bk-'));
  const root = join(scratch, 'state');
  const tmp = join(scratch, 'sidecar-tmp');
  await fs.mkdir(tmp);
  const expected = await syntheticState(root);
  let tmpEverUsed = false;
  const gcs = await fakeGcs({
    onPut: async () => {
      if ((await fs.readdir(tmp)).length) tmpEverUsed = true;
    },
  });
  const audits = [];
  const backup = fixture({ gcs, root, tmp, audits });
  const result = await backup.runOnce('manual');
  await gcs.close();

  assert.match(result.object, /^gs:\/\/tenant-backups\/acme\/state-.*\.tar\.gz$/);
  const objectName = result.object.replace('gs://tenant-backups/', '');
  const stored = gcs.objects.get(`tenant-backups/${objectName}`);
  assert.ok(stored, 'archive object finalized');
  assert.equal(stored.contentType, 'application/gzip');
  assert.equal(stored.buf.length, result.bytes);
  assert.ok(result.bytes > 40 * MiB, `archive is large (${result.bytes} bytes)`);
  assert.equal(sha256(stored.buf), result.sha256);
  assert.deepEqual(
    result.trees,
    ['overlay', 'workspace', 'memory', 'tenant-skills'],
    'missing trees (sessions) are skipped',
  );
  // Bounded staging: one chunk in memory, nothing on disk.
  assert.equal(tmpEverUsed, false, 'tmp volume written during the upload');
  assert.deepEqual(await fs.readdir(tmp), [], 'tmp volume written after the upload');
  assert.ok(gcs.maxBody <= MiB, `PUT body ${gcs.maxBody} exceeds the chunk size`);
  assert.ok(gcs.puts.length >= 40, `expected many chunks, got ${gcs.puts.length}`);
  for (const p of gcs.puts.slice(0, -1))
    assert.equal(p.len, MiB, 'intermediate chunks are exactly chunkBytes');
  assert.equal(gcs.deletes.length, 0);
  // The manifest lands next to the archive with the archive digest.
  const manifest = gcs.objects.get(
    `tenant-backups/${objectName.replace(/\.tar\.gz$/, '.manifest.json')}`,
  );
  assert.ok(manifest, 'manifest object uploaded');
  const m = JSON.parse(manifest.buf.toString());
  assert.equal(m.sha256, result.sha256);
  assert.equal(m.bytes, result.bytes);
  assert.equal(m.object, result.object);
  assert.deepEqual(m.trees, result.trees);
  // Restore check: every file comes back with the same digest.
  const archive = join(scratch, 'restore.tar.gz');
  await fs.writeFile(archive, stored.buf);
  const restored = await extractDigests(archive, join(scratch, 'restored'));
  assert.equal(restored.size, expected.size);
  for (const [rel, d] of expected) assert.equal(restored.get(rel), d, rel);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].type, 'sidecar.backup.completed');
  assert.equal(audits[0].payload.sha256, result.sha256);
  assert.equal(backup.status.lastBytes, result.bytes);
  assert.equal(backup.status.lastError, null);
  await fs.rm(scratch, { recursive: true, force: true });
});

test('resumes from the committed offset after a transient 503 on a data chunk', async () => {
  const scratch = await fs.mkdtemp(join(tmpdir(), 'bk-'));
  const root = join(scratch, 'state');
  const tmp = join(scratch, 'sidecar-tmp');
  await fs.mkdir(tmp);
  const expected = await syntheticState(root, { files: 200, dirs: 4, minKb: 16, maxKb: 48 });
  const gcs = await fakeGcs({ failDataPut: 3 });
  const waits = [];
  const backup = fixture({
    gcs,
    root,
    tmp,
    chunkBytes: 512 * 1024,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  const result = await backup.runOnce('schedule');
  await gcs.close();
  const stored = gcs.objects.get(result.object.replace('gs://', ''));
  assert.ok(stored);
  assert.equal(sha256(stored.buf), result.sha256);
  assert.equal(gcs.statusQueries, 1, 'one status query after the flake');
  assert.equal(waits.length, 1, 'one backoff sleep');
  const archive = join(scratch, 'restore.tar.gz');
  await fs.writeFile(archive, stored.buf);
  const restored = await extractDigests(archive, join(scratch, 'restored'));
  for (const [rel, d] of expected) assert.equal(restored.get(rel), d, rel);
  await fs.rm(scratch, { recursive: true, force: true });
});

test('a failing tar never finalizes an object: session cancelled, failed audit, error surfaced', async () => {
  const scratch = await fs.mkdtemp(join(tmpdir(), 'bk-'));
  const root = join(scratch, 'state');
  const tmp = join(scratch, 'sidecar-tmp');
  await fs.mkdir(tmp);
  await syntheticState(root, { files: 20, dirs: 2 });
  // Emits data first (so the upload has started), then dies like tar on an unreadable tree.
  const fakeTar = join(scratch, 'tar');
  await fs.writeFile(
    fakeTar,
    '#!/bin/sh\nhead -c 300000 /dev/urandom\necho "tar: workspace/x: Cannot open: Permission denied" >&2\nexit 2\n',
    { mode: 0o755 },
  );
  const gcs = await fakeGcs();
  const audits = [];
  const backup = fixture({ gcs, root, tmp, chunkBytes: CHUNK_UNIT, audits, tarCommand: fakeTar });
  await assert.rejects(backup.runOnce('schedule'), /tar exited 2: tar: workspace\/x: Cannot open/);
  await gcs.close();
  assert.equal(gcs.objects.size, 0, 'no object landed');
  assert.deepEqual(gcs.deletes, ['s1'], 'resumable session cancelled');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].type, 'sidecar.backup.failed');
  assert.match(backup.status.lastError.error, /tar exited 2/);
  assert.equal(backup.status.running, false);
  assert.deepEqual(await fs.readdir(tmp), []);
  await fs.rm(scratch, { recursive: true, force: true });
});

test('tar exit 1 (a file changed while it was read) is a warning: the archive still lands', async () => {
  const scratch = await fs.mkdtemp(join(tmpdir(), 'bk-'));
  const root = join(scratch, 'state');
  const tmp = join(scratch, 'sidecar-tmp');
  await fs.mkdir(tmp);
  await syntheticState(root, { files: 5, dirs: 1 });
  const fakeTar = join(scratch, 'tar');
  await fs.writeFile(fakeTar, '#!/bin/sh\nprintf archive-bytes\nexit 1\n', { mode: 0o755 });
  const gcs = await fakeGcs();
  const audits = [];
  const backup = fixture({ gcs, root, tmp, chunkBytes: CHUNK_UNIT, audits, tarCommand: fakeTar });
  const result = await backup.runOnce('manual');
  await gcs.close();
  assert.equal(result.bytes, 'archive-bytes'.length);
  assert.match(result.warning, /tar exited 1/);
  assert.ok(gcs.objects.has(result.object.replace('gs://', '')));
  assert.equal(audits[0].type, 'sidecar.backup.completed');
  assert.match(audits[0].payload.warning, /tar exited 1/);
  await fs.rm(scratch, { recursive: true, force: true });
});

test('permanent errors do not retry; chunk size must be a multiple of 256 KiB; stale staging files are swept', async () => {
  const scratch = await fs.mkdtemp(join(tmpdir(), 'bk-'));
  const root = join(scratch, 'state');
  const tmp = join(scratch, 'sidecar-tmp');
  await fs.mkdir(tmp);
  await syntheticState(root, { files: 3, dirs: 1 });
  // A leftover from the previous (file-staging) sidecar: swept before the run so tmp stays bounded.
  await fs.writeFile(join(tmp, 'axle-backup-12345.tar.gz'), randomBytes(4096));
  await fs.writeFile(join(tmp, 'unrelated.txt'), 'keep');
  const gcs = await fakeGcs({ initStatus: 403 });
  const waits = [];
  const backup = fixture({
    gcs,
    root,
    tmp,
    audits: [],
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  await assert.rejects(
    backup.runOnce('schedule'),
    (err) =>
      err.status === 403 && /resumable upload gs:\/\/tenant-backups\/acme\//.test(err.message),
  );
  assert.equal(waits.length, 0, 'no retry on 403');
  assert.deepEqual((await fs.readdir(tmp)).sort(), ['unrelated.txt']);
  await gcs.close();

  const gcs2 = await fakeGcs();
  const objects = objectsFor(gcs2);
  await assert.rejects(
    objects.putStream(
      'gs://b/o',
      (async function* () {
        yield Buffer.from('x');
      })(),
      { chunkBytes: CHUNK_UNIT + 1 },
    ),
    /multiple of 262144/,
  );
  assert.equal(gcs2.sessions.size, 0, 'rejected before opening a session');
  await gcs2.close();
  await fs.rm(scratch, { recursive: true, force: true });
});
