import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archiveWorkspace } from '../lib/workspace-archive.mjs';

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
function file(name, value) {
  const data = Buffer.from(value);
  return { path: name, base64: data.toString('base64'), bytes: data.length, sha256: sha(data) };
}
function bundle(files = [file('workspace/main/.openclaw/tmp/draft.md', 'source draft\n')]) {
  return {
    version: 1,
    source: {
      object: 'gs://fixture-backups/state.tar.gz',
      sha256: 'a'.repeat(64),
      captured_at: '2026-11-19T12:00:00Z',
    },
    files,
  };
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'axle-archive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'workspace'));
  fs.writeFileSync(path.join(root, 'workspace/MEMORY.md'), 'Azure-only accepted work');
  return root;
}
test('preview writes nothing; complete binary/Unicode archive and zero-insert replay preserve active workspace', (t) => {
  const root = fixture(t),
    input = bundle([
      file('workspace/main/.openclaw/tmp/draft.md', 'ß Œ 中 😀\n'),
      file('workspace/engineering/.openclaw/tmp/artifact.bin', Buffer.from([0, 255, 42, 10])),
    ]);
  const preview = archiveWorkspace(input, root);
  assert.equal(preview.would_insert, 2);
  assert.deepEqual(fs.readdirSync(root), ['workspace']);
  const applied = archiveWorkspace(input, root, { apply: true });
  assert.equal(applied.inserts, 2);
  for (const entry of input.files)
    assert.deepEqual(
      fs.readFileSync(path.join(root, applied.archive_path, 'files', entry.path)),
      Buffer.from(entry.base64, 'base64'),
    );
  assert.equal(
    fs.readFileSync(path.join(root, 'workspace/MEMORY.md'), 'utf8'),
    'Azure-only accepted work',
  );
  assert.equal(archiveWorkspace(input, root, { apply: true }).inserts, 0);
  assert.equal(archiveWorkspace(input, root, { apply: true }).noops, 2);
});
test('entire bundle validates before first mutation, including a corrupt final payload', (t) => {
  const root = fixture(t),
    input = bundle([file('workspace/a.md', 'good'), file('workspace/b.md', 'bad')]);
  input.files[1].base64 = Buffer.from('changed').toString('base64');
  assert.throws(() => archiveWorkspace(input, root, { apply: true }), /hash\/length/);
  assert.deepEqual(fs.readdirSync(root), ['workspace']);
});
test('conflicting archive content stays intact and prevents adding other missing files', (t) => {
  const root = fixture(t),
    input = bundle([file('workspace/a.md', 'a'), file('workspace/b.md', 'b')]);
  const result = archiveWorkspace(input, root, { apply: true });
  const a = path.join(root, result.archive_path, 'files/workspace/a.md'),
    b = path.join(root, result.archive_path, 'files/workspace/b.md');
  fs.writeFileSync(a, 'later Azure edit');
  fs.unlinkSync(b);
  assert.throws(() => archiveWorkspace(input, root, { apply: true }), /conflict/);
  assert.equal(fs.readFileSync(a, 'utf8'), 'later Azure edit');
  assert.equal(fs.existsSync(b), false);
});
test('traversal, absolute, backslash, control and duplicate paths are refused before writes', (t) => {
  const root = fixture(t);
  for (const name of [
    'workspace/../authority.md',
    '/workspace/a',
    'workspace//a',
    'workspace/./a',
    'workspace/a\\b',
    'workspace/a\n.md',
    'runtime/config.json',
  ]) {
    assert.throws(() => archiveWorkspace(bundle([file(name, 'a')]), root, { apply: true }), /path/);
  }
  assert.throws(
    () => archiveWorkspace(bundle([file('workspace/a', '1'), file('workspace/a', '2')]), root),
    /duplicate/,
  );
  assert.deepEqual(fs.readdirSync(root), ['workspace']);
});
test('ancestor symlinks cannot redirect writes out of migration archives', (t) => {
  const root = fixture(t),
    outside = fixture(t);
  fs.symlinkSync(outside, path.join(root, 'runtime'));
  assert.throws(() => archiveWorkspace(bundle(), root, { apply: true }), /ancestor/);
  assert.deepEqual(fs.readdirSync(outside), ['workspace']);
});
test('terminal symlink and hardlink refuse archive adoption even for identical bytes', (t) => {
  const root = fixture(t),
    input = bundle();
  const result = archiveWorkspace(input, root, { apply: true });
  const filename = path.join(root, result.archive_path, 'files', input.files[0].path);
  const alias = path.join(root, 'alias');
  fs.linkSync(filename, alias);
  assert.throws(() => archiveWorkspace(input, root, { apply: true }), /conflict/);
  fs.unlinkSync(alias);
  fs.unlinkSync(filename);
  fs.symlinkSync(path.join(root, 'workspace/MEMORY.md'), filename);
  assert.throws(() => archiveWorkspace(input, root, { apply: true }), /conflict/);
  assert.equal(
    fs.readFileSync(path.join(root, 'workspace/MEMORY.md'), 'utf8'),
    'Azure-only accepted work',
  );
});
test('source attribution changes archive identity; manifest tampering blocks all further writes', (t) => {
  const root = fixture(t),
    input = bundle(),
    first = archiveWorkspace(input, root, { apply: true });
  const second = structuredClone(input);
  second.source.captured_at = '2026-11-19T13:00:00Z';
  assert.notEqual(archiveWorkspace(second, root).bundle_id, first.bundle_id);
  const manifest = path.join(root, first.archive_path, 'manifest.json');
  fs.writeFileSync(manifest, 'changed');
  assert.throws(() => archiveWorkspace(input, root, { apply: true }), /conflict/);
});
test('noncanonical base64 and credential-bearing source URLs are rejected', (t) => {
  const root = fixture(t),
    input = bundle();
  input.files[0].base64 += '\n';
  assert.throws(() => archiveWorkspace(input, root), /hash\/length/);
  const url = bundle();
  url.source.object = 'https://fixture/path?token=fixture';
  assert.throws(() => archiveWorkspace(url, root), /provenance/);
});
