// Skills shipped with this hub. `docs_read` / `docs_list` of repo `platform` read this
// tree and nothing else: no GitHub call, no platform-hub forward, no other path.
// The files are the `docs/skills` tree from the release that built the image.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRef } from './digest.js';
import { HttpError } from './http.js';
import { validateTaskPath } from './runners.js';
import {
  PREMIUM_MODEL_USE_SKILL,
  SHIPPED_SKILLS_PREFIX,
  SHIPPED_SKILLS_REPO,
} from './shipped-skills-path.js';

export { PREMIUM_MODEL_USE_SKILL, SHIPPED_SKILLS_PREFIX, SHIPPED_SKILLS_REPO };

// Same documentation extensions as DOC_PATH_RE in docs.js. A code file is refused.
const DOC_EXT = /\.(md|ya?ml|json5?)$/i;
const MAX_BYTES = 512 * 1024;
const MARKER = PREMIUM_MODEL_USE_SKILL;

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function inside(jail, target) {
  const rel = relative(jail, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function findShippedSkillsRoot(startDir) {
  let dir = startDir;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, MARKER))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function defaultRoot() {
  return findShippedSkillsRoot(dirname(fileURLToPath(import.meta.url)));
}

export class ShippedSkills {
  /**
   * @param {object} [o]
   * @param {string|null|undefined} [o.root] Directory that contains `docs/skills`.
   *   Unset walks up from this file (the repo in development, `/app` in the image).
   *   `null` disables the copy.
   */
  constructor({ root } = {}) {
    const chosen = root === undefined ? defaultRoot() : root;
    this.root = chosen && existsSync(join(chosen, MARKER)) ? chosen : null;
  }

  get available() {
    return Boolean(this.root);
  }

  requireRoot() {
    if (!this.root) throw new HttpError(503, 'shipped skills are not in this hub image');
  }

  async jail() {
    this.requireRoot();
    return realpath(join(this.root, 'docs/skills'));
  }

  refOf(ref) {
    const gitRef = validateRef(ref);
    if (gitRef !== 'main' && gitRef !== 'shipped')
      throw new HttpError(404, 'the shipped skills have no other ref');
    return 'shipped';
  }

  assertFile(path) {
    const p = validateTaskPath(path);
    if (!DOC_EXT.test(p))
      throw new HttpError(400, 'path must be a .md, .yaml, .yml, .json or .json5 file');
    if (!p.startsWith(SHIPPED_SKILLS_PREFIX))
      throw new HttpError(403, `path ${p} is outside the shipped skills`);
    return p;
  }

  assertDir(path) {
    const raw = path == null ? '' : String(path).trim().replace(/\/+$/, '');
    if (raw === '' || raw === '.')
      throw new HttpError(403, 'path (root) is outside the shipped skills');
    const dir = validateTaskPath(raw);
    if (dir !== 'docs/skills' && !dir.startsWith(SHIPPED_SKILLS_PREFIX))
      throw new HttpError(403, `path ${dir} is outside the shipped skills`);
    return dir;
  }

  async open(logical, { directory }) {
    const jail = await this.jail();
    const target = join(this.root, logical);
    let st;
    try {
      st = await lstat(target);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR')
        throw new HttpError(
          404,
          directory ? 'no such directory at that ref' : 'no such file at that ref',
        );
      if (err.code === 'ELOOP')
        throw new HttpError(403, `path ${logical} is outside the shipped skills`);
      throw err;
    }
    if (st.isSymbolicLink())
      throw new HttpError(403, `path ${logical} is outside the shipped skills`);
    if (directory ? !st.isDirectory() : !st.isFile())
      throw new HttpError(
        404,
        directory ? 'no such directory at that ref' : 'no such file at that ref',
      );
    const real = await realpath(target);
    if (!inside(jail, real))
      throw new HttpError(403, `path ${logical} is outside the shipped skills`);
    return real;
  }

  async read({ path, ref }) {
    const p = this.assertFile(path);
    const shown = this.refOf(ref);
    const real = await this.open(p, { directory: false });
    const buf = await readFile(real);
    const text = buf.toString('utf8');
    const size = Buffer.byteLength(text, 'utf8');
    return {
      repo: SHIPPED_SKILLS_REPO,
      path: p,
      ref: shown,
      sha: sha256(buf),
      size,
      truncated: size > MAX_BYTES,
      source: 'shipped',
      text: size > MAX_BYTES ? text.slice(0, MAX_BYTES) : text,
    };
  }

  async list({ path, ref }) {
    const dir = this.assertDir(path);
    const shown = this.refOf(ref);
    const realDir = await this.open(dir, { directory: true });
    const jail = await this.jail();
    const names = await readdir(realDir);
    const entries = [];
    for (const name of names) {
      if (!name || name.includes('/') || name === '.' || name === '..') continue;
      const logical = `${dir}/${name}`;
      const child = join(this.root, logical);
      let st;
      try {
        st = await lstat(child);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      let real;
      try {
        real = await realpath(child);
      } catch {
        continue;
      }
      if (!inside(jail, real)) continue;
      if (st.isDirectory()) {
        entries.push({ name, path: logical, type: 'dir', size: 0, sha: sha256(logical) });
        continue;
      }
      if (!st.isFile() || !DOC_EXT.test(name)) continue;
      const buf = await readFile(real);
      entries.push({
        name,
        path: logical,
        type: 'file',
        size: buf.length,
        sha: sha256(buf),
      });
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return {
      repo: SHIPPED_SKILLS_REPO,
      path: dir,
      ref: shown,
      count: entries.length,
      source: 'shipped',
      entries,
    };
  }
}
