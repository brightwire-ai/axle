#!/usr/bin/env node
import crypto from 'node:crypto';
// Preserve source drafts as inert, attributed migration artifacts. Never install them.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
function fail(message) {
  throw new Error(message);
}
function descriptor(input) {
  if (
    input.version !== 1 ||
    typeof input.source !== 'object' ||
    !input.source ||
    typeof input.source.object !== 'string' ||
    !/^(gs|az):\/\/[a-z0-9][a-z0-9.-]+\/[^\s?#]+$/.test(input.source.object) ||
    !/^[a-f0-9]{64}$/.test(input.source.sha256) ||
    typeof input.source.captured_at !== 'string' ||
    !Number.isFinite(Date.parse(input.source.captured_at)) ||
    !Array.isArray(input.files)
  )
    fail('Invalid archive bundle/provenance');
  const seen = new Set();
  const files = input.files
    .map((file) => {
      const name = file.path;
      if (
        typeof name !== 'string' ||
        !name.startsWith('workspace/') ||
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
        /[\\\x00-\x1f\x7f]/.test(name) ||
        name.split('/').some((part) => !part || part === '.' || part === '..') ||
        seen.has(name)
      )
        fail('Unsafe or duplicate archive path');
      seen.add(name);
      if (
        !Number.isSafeInteger(file.bytes) ||
        file.bytes < 0 ||
        !/^[a-f0-9]{64}$/.test(file.sha256) ||
        typeof file.base64 !== 'string'
      )
        fail('Invalid archive file metadata');
      const data = Buffer.from(file.base64, 'base64');
      if (
        data.toString('base64') !== file.base64 ||
        data.length !== file.bytes ||
        sha(data) !== file.sha256
      )
        fail('Archive payload hash/length mismatch');
      return { path: name, bytes: file.bytes, sha256: file.sha256 };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    version: 1,
    source: {
      object: input.source.object,
      sha256: input.source.sha256,
      captured_at: input.source.captured_at,
    },
    files,
  };
}
function existing(name) {
  try {
    return fs.lstatSync(name);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function checkAncestors(root, relative, create = false) {
  let current = root;
  for (const part of relative.split('/').slice(0, -1)) {
    current = path.join(current, part);
    let stat = existing(current);
    if (!stat && create) {
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      stat = fs.lstatSync(current);
    }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink()))
      fail('Archive ancestor is not a plain directory');
  }
}
function checkFile(root, relative, digest, bytes) {
  checkAncestors(root, relative);
  const filename = path.join(root, relative),
    stat = existing(filename);
  if (!stat) return false;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== bytes)
    fail('Existing archive entry conflicts');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const actual = fs.fstatSync(fd);
    if (
      actual.ino !== stat.ino ||
      actual.dev !== stat.dev ||
      actual.nlink !== 1 ||
      sha(fs.readFileSync(fd)) !== digest
    )
      fail('Existing archive content conflicts');
  } finally {
    fs.closeSync(fd);
  }
  return true;
}
function publish(root, relative, data, digest) {
  checkAncestors(root, relative, true);
  if (checkFile(root, relative, digest, data.length)) return false;
  const filename = path.join(root, relative),
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    temp = filename + '.part-' + crypto.randomUUID();
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    try {
      fs.linkSync(temp, filename);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!checkFile(root, relative, digest, data.length))
        fail('Concurrent archive publication failed');
      return false;
    }
    return true;
  } finally {
    fs.unlinkSync(temp);
  }
}
export function archiveWorkspace(input, stateRoot, { apply = false } = {}) {
  const meta = descriptor(input); // Validate every payload before any filesystem mutation.
  const root = path.resolve(stateRoot),
    stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(root) !== root)
    fail('State root must be a real directory');
  const id = sha(JSON.stringify(meta)),
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    prefix = 'runtime/migrations/workspace-archives/' + id;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const manifest = Buffer.from(JSON.stringify(meta, null, 2) + '\n');
  // Preflight all conflicts before publishing any missing file.
  const planned = meta.files.map((file) => ({
    ...file,
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    exists: checkFile(root, prefix + '/files/' + file.path, file.sha256, file.bytes),
  }));
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  checkFile(root, prefix + '/manifest.json', sha(manifest), manifest.length);
  const result = {
    tool: 'workspace-archive',
    version: 1,
    bundle_id: id,
    source: meta.source,
    archive_path: prefix,
    apply,
    files: meta.files.length,
    inserts: 0,
    noops: planned.filter((file) => file.exists).length,
    would_insert: planned.filter((file) => !file.exists).length,
    active_workspace_writes: 0,
  };
  if (!apply) return result;
  const byPath = new Map(input.files.map((file) => [file.path, file]));
  for (const file of planned) {
    if (file.exists) continue;
    if (
      publish(
        root,
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        prefix + '/files/' + file.path,
        Buffer.from(byPath.get(file.path).base64, 'base64'),
        file.sha256,
      )
    )
      result.inserts++;
    else result.noops++;
  }
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  publish(root, prefix + '/manifest.json', manifest, sha(manifest));
  for (const file of planned) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    if (!checkFile(root, prefix + '/files/' + file.path, file.sha256, file.bytes))
      fail('Archive postflight failed');
  }
  result.would_insert = 0;
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2),
      allowed = new Set(['--bundle', '--state-root', '--apply']);
    const options = {};
    for (let i = 0; i < args.length; i++) {
      const key = args[i];
      if (!allowed.has(key) || Object.hasOwn(options, key)) fail('Unknown or repeated argument');
      options[key] = key === '--apply' ? true : (args[++i] ?? fail('Missing argument value'));
    }
    if (!options['--bundle'] || !options['--state-root'])
      fail('Usage: --bundle PATH|- --state-root DIR [--apply]');
    const input = JSON.parse(
      fs.readFileSync(options['--bundle'] === '-' ? 0 : options['--bundle'], 'utf8'),
    );
    console.log(
      JSON.stringify(
        archiveWorkspace(input, options['--state-root'], { apply: options['--apply'] === true }),
      ),
    );
  } catch {
    console.error(
      JSON.stringify({
        tool: 'workspace-archive',
        ok: false,
        error:
          'Archive refused; input, path or preservation check failed. No existing file is overwritten.',
      }),
    );
    process.exitCode = 1;
  }
}
