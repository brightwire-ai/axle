// `docs`: read-only proxy of documentation and desired-state files from the fleet repositories
// for hub personas, which hold no GitHub credentials (PRD 9.2). The guide the personas operate
// from (docs/operations/fleet-operations-guide.md), the runbooks, the fleet's roster, versions
// and policies are all git files; until the hub has a RAG corpus over them (plan in the guide,
// appendix B) this is how a persona reads the current text instead of its seeded memory.
// Allowed: markdown, YAML and JSON5 files in DIGEST_REPOS (the runner allowlist by default) and,
// restricted to their globs, in DOCS_EXTRA_REPOS (`owner/repo[:glob|glob]`, e.g. the docs repo's
// `wiki/**` for the product-wiki upkeep, guide section 13); <= 512 KiB, any branch or tag;
// cached briefly. Never binary, never code. `list` gives a directory listing with the same rules.
// Hub skills (`docs/skills/**`) ship with the hub. `repo` `platform` reads that copy and refuses
// every other path. It does not call GitHub and it does not forward to the platform hub. There is
// no separate skills tool. Other documentation stays on DIGEST_REPOS (any documentation file) and
// DOCS_EXTRA_REPOS (globs only). `repo` for those is `owner/name` or a repository name that matches
// exactly one served repository (the same short name `GET /api/repos/:repo` accepts). `ref` defaults
// to `main`. A customer edge's fleet App cannot see a repository in another org. GitHub answers 404,
// which this proxy would report as "no such file at that ref". `platformRepo` forwards a read of an
// allowlisted platform repo (the issue allowlist, outside REPOS_ORG) to the platform hub, which
// reads it with its own App. The edge still applies its own globs before that call. The shipped
// skills copy is not that forward. Other repositories stay local.

import { validateRef } from './digest.js';
import { matchesAny, parseRepoGlobs } from './globs.js';
import { HttpError } from './http.js';
import { validateTaskPath } from './runners.js';
import { ShippedSkills } from './shipped-skills.js';
import { SHIPPED_SKILLS_REPO } from './shipped-skills-path.js';

export const DOC_PATH_RE = /\.(md|ya?ml|json5?)$/i;
export const MAX_DOC_BYTES = 512 * 1024;

export function validateDocPath(p) {
  const path = validateTaskPath(p);
  if (!DOC_PATH_RE.test(path))
    throw new HttpError(400, 'path must be a .md, .yaml, .yml, .json or .json5 file');
  return path;
}

/** Directory path for `list`: '' or a relative normalised path (a trailing slash is dropped). */
export function validateDirPath(p) {
  const raw = p == null ? '' : String(p).trim().replace(/\/+$/, '');
  if (raw === '' || raw === '.') return '';
  return validateTaskPath(raw);
}

export class Docs {
  /**
   * @param {object} o
   * @param {object|null} o.github GitHubClient
   * @param {object} o.config {repos: [owner/repo], extraRepos: ['owner/repo[:glob|glob]'], cacheSeconds}
   * @param {(fullName: string) => object|null} [o.platformRepo] customer-edge forward. Returns the
   *   platform hub client for the platform repo, or null when this edge reads the file itself.
   */
  constructor({ github, config, now = Date.now, platformRepo = null }) {
    this.github = github;
    this.repos = config.repos || [];
    this.extra = parseRepoGlobs(config.extraRepos || []);
    this.cacheSeconds = config.cacheSeconds ?? 300;
    this.now = now;
    this.cache = new Map();
    this.platformRepo = platformRepo;
    this.shipped = new ShippedSkills({
      root: Object.hasOwn(config, 'shippedSkillsRoot') ? config.shippedSkillsRoot : undefined,
    });
  }

  get gitConfigured() {
    return Boolean(this.github && (this.repos.length || Object.keys(this.extra).length));
  }

  get enabled() {
    return this.shipped.available || this.gitConfigured;
  }

  /** Repo `platform` is the shipped `docs/skills` copy, never a GitHub repository. */
  isShippedRepo(repo) {
    return String(repo || '').trim() === SHIPPED_SKILLS_REPO;
  }

  /** Every repository the proxy serves (digest repos unrestricted, extra repos by glob). */
  get allowedRepos() {
    return [...new Set([...this.repos, ...Object.keys(this.extra)])];
  }

  /**
   * `owner/name`, or a repository name that matches one served repo (`axle` → `example-org/axle`).
   * An empty value is 400. Zero matches is 403. Two matches is 400: pass owner/name.
   */
  resolveRepo(repo) {
    const raw = String(repo || '').trim();
    if (!raw) throw new HttpError(400, 'repo is required (a repository name or owner/name)');
    if (raw.includes('/')) return raw;
    if (!/^[A-Za-z0-9._-]+$/.test(raw))
      throw new HttpError(400, 'repo must be a repository name or owner/name');
    const matches = this.allowedRepos.filter((full) => {
      const slash = full.lastIndexOf('/');
      return slash > 0 && full.slice(slash + 1) === raw;
    });
    if (matches.length === 1) return matches[0];
    if (matches.length === 0)
      throw new HttpError(403, `repo ${raw} is not in DIGEST_REPOS or DOCS_EXTRA_REPOS`);
    throw new HttpError(
      400,
      `repo ${raw} matches more than one documentation repository; pass owner/name`,
    );
  }

  /** 403 unless `repo` is served and `path` (a file, or a directory prefix) is inside its scope. */
  authorize(repo, path, { directory = false } = {}) {
    const r = this.resolveRepo(repo);
    // A repo that appears in both lists is scoped: the explicit DOCS_EXTRA_REPOS globs win over the
    // unrestricted digest list (which defaults to RUNNER_ALLOWED_REPOS and so may name the docs repo).
    if (this.repos.includes(r) && !this.extra[r]) return r;
    const globs = this.extra[r];
    if (!globs)
      throw new HttpError(403, `repo ${r || '(empty)'} is not in DIGEST_REPOS or DOCS_EXTRA_REPOS`);
    if (directory) {
      // A directory is readable when it could contain scoped files: `wiki` for `wiki/**`, '' for anything.
      const probe = path ? `${path}/x.md` : 'x.md';
      const ok =
        path === '' || matchesAny(probe, globs) || globs.some((g) => g.startsWith(`${path}/`));
      if (!ok)
        throw new HttpError(
          403,
          `path ${path || '(root)'} is outside the documentation scope of ${r}`,
        );
      return r;
    }
    if (!matchesAny(path, globs))
      throw new HttpError(403, `path ${path} is outside the documentation scope of ${r}`);
    return r;
  }

  requireGit() {
    if (!this.gitConfigured)
      throw new HttpError(
        503,
        'docs proxy is not configured (GitHub App and DIGEST_REPOS or DOCS_EXTRA_REPOS required)',
      );
  }

  cached(key, produce) {
    const hit = this.cache.get(key);
    if (hit && hit.exp > this.now()) return hit.value;
    return produce().then((value) => {
      this.cache.set(key, { value, exp: this.now() + this.cacheSeconds * 1000 });
      if (this.cache.size > 50) this.cache.delete(this.cache.keys().next().value);
      return value;
    });
  }

  async read({ repo, path, ref }) {
    if (this.isShippedRepo(repo)) return this.shipped.read({ path, ref });
    this.requireGit();
    const p = validateDocPath(path);
    const r = this.authorize(repo, p);
    const gitRef = validateRef(ref);
    const hub = typeof this.platformRepo === 'function' ? this.platformRepo(r) : null;
    if (hub)
      return this.cached(`file|${r}|${gitRef}|${p}`, () =>
        hub.doc({ repo: r, path: p, ref: gitRef }),
      );
    return this.cached(`file|${r}|${gitRef}|${p}`, async () => {
      const file = await this.github.getFile(r, p, gitRef);
      if (!file) throw new HttpError(404, 'no such file at that ref');
      const size = Buffer.byteLength(file.text, 'utf8');
      return {
        repo: r,
        path: p,
        ref: gitRef,
        sha: file.sha,
        size,
        truncated: size > MAX_DOC_BYTES,
        text: size > MAX_DOC_BYTES ? file.text.slice(0, MAX_DOC_BYTES) : file.text,
      };
    });
  }

  /** Directory listing: documentation files (and sub-directories) under `path`, filtered to the repo's scope. */
  async list({ repo, path, ref }) {
    if (this.isShippedRepo(repo)) return this.shipped.list({ path, ref });
    this.requireGit();
    const dir = validateDirPath(path);
    const r = this.authorize(repo, dir, { directory: true });
    const gitRef = validateRef(ref);
    const hub = typeof this.platformRepo === 'function' ? this.platformRepo(r) : null;
    if (hub)
      return this.cached(`dir|${r}|${gitRef}|${dir}`, () =>
        hub.docList({ repo: r, path: dir, ref: gitRef }),
      );
    return this.cached(`dir|${r}|${gitRef}|${dir}`, async () => {
      const entries = await this.github.listDirectory(r, dir, gitRef);
      if (!entries) throw new HttpError(404, 'no such directory at that ref');
      const scoped = this.extra[r] || null;
      const files = entries
        .filter(
          (e) =>
            e.type === 'dir' ||
            (e.type === 'file' &&
              DOC_PATH_RE.test(e.name) &&
              (!scoped || matchesAny(e.path, scoped))),
        )
        .map((e) => ({ name: e.name, path: e.path, type: e.type, size: e.size, sha: e.sha }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return { repo: r, path: dir, ref: gitRef, count: files.length, entries: files };
    });
  }
}
