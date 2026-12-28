// Deterministic sha256 over the read-only operator layer (PRD 10.4: "hash of
// mounted operator layer versus expected"). For a directory: every regular
// file (symlinks followed; ConfigMap volumes expose files as symlinks into
// ..data) in sorted relative-path order, hashed as
//   "<relpath>\n<sha256(content)>\n"
// Entries whose name starts with ".." (kubelet's ..data / ..<timestamp>) are
// skipped so a ConfigMap re-projection with identical content hashes the same.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join, relative, sep } from 'node:path';

async function sha256File(path) {
  const h = createHash('sha256');
  const fh = await fs.open(path, 'r');
  try {
    const buf = Buffer.alloc(1 << 16);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      h.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return h.digest('hex');
}

async function listFiles(root) {
  const out = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const e of entries) {
      if (e.name.startsWith('..')) continue;
      const p = join(dir, e.name);
      let st;
      try {
        st = await fs.stat(p); // follows symlinks
      } catch {
        continue;
      }
      if (st.isDirectory()) await walk(p);
      else if (st.isFile()) out.push(p);
    }
  }
  await walk(root);
  return out.sort();
}

/** Hash one layer: a directory tree or a single file. Missing path -> hash of empty listing. */
export async function hashLayer(path) {
  const h = createHash('sha256');
  let st = null;
  try {
    st = await fs.stat(path);
  } catch {
    st = null;
  }
  let files = 0;
  if (st?.isFile()) {
    h.update(`${path.split(sep).pop()}\n${await sha256File(path)}\n`);
    files = 1;
  } else if (st?.isDirectory()) {
    for (const f of await listFiles(path)) {
      h.update(`${relative(path, f).split(sep).join('/')}\n${await sha256File(f)}\n`);
      files++;
    }
  }
  return { hash: h.digest('hex'), files };
}

/** Hash every configured layer: { base: sha, policy: sha, ... } plus file counts. */
export async function hashLayers(layers) {
  const hashes = {};
  const files = {};
  for (const [name, path] of Object.entries(layers)) {
    const r = await hashLayer(path);
    hashes[name] = r.hash;
    files[name] = r.files;
  }
  return { hashes, files };
}

/** Compare a reported hash set with an expected one; returns the mismatched layer names. */
export function diffHashes(expected, actual) {
  if (!expected) return [];
  return Object.entries(expected)
    .filter(([layer, hash]) => actual[layer] !== hash)
    .map(([layer]) => layer);
}
