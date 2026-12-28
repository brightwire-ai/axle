// Same-tenant source reads (spoke website authoring and governed app source).
//
// Spoke personas can brief a runner (`write`, `replace`, `append-line`, `fetch`) against their content
// or app repositories, but those ops do not return the current file. GET /api/repos/:repo/file is a
// hub route on REPOS_ALLOWLIST and the spoke sidecar never forwards it, so a private tenant repo is
// unreadable. This route is the read: the tenant token (or the hub token) fetches one allowlisted
// text file from that tenant's own content repository (default when `repo` is omitted) or an
// explicitly configured secondary/app repository (`?repo=owner/name` with explicit `sourcePaths`)
// at `main` (the default) or at one 40-hex commit id, plus that commit id and the git blob id.
//
// It does not open a branch, push, merge, or publish. The next change is still a reviewed runner brief.
// Hub-agent and runner tokens are refused. Another tenant's slug or repo is refused. The caller
// cannot name a branch, a tag, or a short sha.

import { DEFAULT_GITHUB_APP_SLUG, githubAppSlugHint } from './config.js';
import { matchesAny } from './globs.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { looksLikeText, redactSecrets } from './redact.js';
import { validateFilePath } from './repos.js';

export const SOURCE_REF = 'main';
export const DEFAULT_SOURCE_PATHS = Object.freeze(['site/**', '.github/CODEOWNERS']);
// Roots a fleet `sourcePaths` entry may name. `.github/**` is not one of them: workflows and
// action files stay unread. CODEOWNERS is the one exact path outside these roots.
const SOURCE_ROOTS = Object.freeze(['site/', 'wiki/', 'content/', 'datasets/', 'dashboards/']);
const APP_SECRET_ROOTS = Object.freeze(['secrets/', 'credentials/', 'keys/']);
const EXACT_SOURCE_PATHS = new Set(['.github/CODEOWNERS']);
const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GLOB_META_RE = /[*?[]/;
const SAFE_TOP_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\//;
// Filenames that stay unread even when a glob would cover them. Page names that merely contain
// the word "secret" are not in this set.
const SECRET_FILE_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_rsa|id_dsa|id_ed25519|id_ecdsa|credentials\.json|service-account\.json|[^/]+\.(?:pem|key|p12|pfx|kdbx))$/i;
const SECRET_DIR_RE = /(?:^|\/)(?:secrets|credentials)(?:\/|$)/i;

/** True for a path that must not be returned, whatever the allowlist says. */
export function isSecretSourcePath(path) {
  return SECRET_FILE_RE.test(path) || SECRET_DIR_RE.test(path);
}

/**
 * One source glob from RUNNER_TENANT_REPOS `sourcePaths`.
 * - Content repository (`allowAppPaths: false`): exact `.github/CODEOWNERS`, or a glob under
 *   site, wiki, content, datasets, or dashboards.
 * - Secondary/app repository (`allowAppPaths: true`): exact `.github/CODEOWNERS`, normalized
 *   non-dot exact file paths (e.g. `README.md`, `pyproject.toml`, `src/app.py`), or globs under
 *   an explicit safe top-level directory (never dotfiles, `.github/**`, `.git/**`, or secret dirs).
 * `**`, `*`, and `.github/**` are always refused.
 */
export function validateSourceGlob(glob, where, { allowAppPaths = false } = {}) {
  const g = typeof glob === 'string' ? glob.trim() : '';
  if (!g || g.length > 200 || /[\0\r\n\s\\]/.test(g) || g.startsWith('/') || g.includes('//')) {
    throw new Error(`${where}: source path glob must be a relative path or glob`);
  }
  if (g.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`${where}: source path glob must be normalised without ..`);
  }
  if (EXACT_SOURCE_PATHS.has(g)) return g;
  if (!allowAppPaths) {
    if (!SOURCE_ROOTS.some((root) => g.startsWith(root))) {
      throw new Error(
        `${where}: source path glob must be .github/CODEOWNERS or start with ${SOURCE_ROOTS.join(', ')}`,
      );
    }
    return g;
  }
  const lower = g.toLowerCase();
  if (
    lower.startsWith('.github/') ||
    lower === '.github' ||
    lower.startsWith('.git/') ||
    lower === '.git' ||
    g.startsWith('.') ||
    g.split('/').some((seg) => seg.startsWith('.')) ||
    APP_SECRET_ROOTS.some((root) => lower.startsWith(root)) ||
    isSecretSourcePath(g)
  ) {
    throw new Error(
      `${where}: source path glob must not read dotfiles, .github/, .git/, or secret paths`,
    );
  }
  if (GLOB_META_RE.test(g) && !SAFE_TOP_DIR_RE.test(g)) {
    throw new Error(
      `${where}: source path glob with wildcards must start with an explicit directory`,
    );
  }
  return g;
}

/**
 * `sourcePaths` on a tenant repo entry. Absent on the content repository (first entry) means the
 * default (`site/**` and `.github/CODEOWNERS`); absent on secondary/app entries means default-deny.
 * Present replaces that default; an empty list is a configuration error.
 * Returns the list, or null when the key is absent.
 */
export function parseSourcePaths(raw, where, { allowAppPaths = false } = {}) {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || !raw.length)
    throw new Error(`${where}: sourcePaths must be a non-empty list of globs`);
  const out = [];
  for (const item of raw) {
    const glob = validateSourceGlob(item, where, { allowAppPaths });
    if (!out.includes(glob)) out.push(glob);
  }
  return out;
}

/** Globs for a tenant repo entry. Explicit `sourcePaths` wins; secondary repos default-deny. */
export function sourceGlobsFor(entry, { isContentRepo = true } = {}) {
  if (entry?.sourcePaths?.length) return entry.sourcePaths;
  return isContentRepo ? DEFAULT_SOURCE_PATHS : [];
}

/** `main`, or one 40-hex commit id. Absent means main. A branch, a tag, or a short sha is 400. */
export function validateSourceRef(ref) {
  if (ref == null || ref === '' || ref === SOURCE_REF) return SOURCE_REF;
  if (typeof ref === 'string' && SHA_RE.test(ref)) return ref.toLowerCase();
  throw new HttpError(400, 'source reads are only from main or a 40-hex commit id');
}

export class TenantSource {
  /**
   * @param {object} o
   * @param {object|null} o.github GitHubClient (fleet App)
   * @param {object} o.audit AuditStream
   * @param {object} o.config {tenantPolicies, maxFileBytes}
   */
  constructor({ github = null, audit, config = {} }) {
    this.github = github;
    this.audit = audit;
    this.cfg = {
      tenantPolicies: {},
      maxFileBytes: 256 * 1024,
      githubAppSlug: DEFAULT_GITHUB_APP_SLUG,
      ...config,
    };
  }

  contentEntry(slug) {
    const list = this.cfg.tenantPolicies?.[slug];
    if (!Array.isArray(list) || !list.length) return null;
    return list[0];
  }

  /**
   * Resolve the tenant repo policy entry for `slug` and optional `repo`.
   * Empty `repo` keeps the content-repository default (entry 0). An explicit `repo`
   * must be valid `owner/name` and listed for `slug`; it never falls back to entry 0.
   */
  entryFor(slug, repo) {
    const list = this.cfg.tenantPolicies?.[slug];
    const hasList = Array.isArray(list) && list.length > 0;
    const raw = repo == null ? '' : String(repo).trim();
    if (!raw) {
      if (!hasList) {
        throw new HttpError(403, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
      }
      return { entry: list[0], isContentRepo: true };
    }
    if (!REPO_RE.test(raw) || raw.includes('..') || raw.includes('*')) {
      throw new HttpError(400, 'repo must be owner/name');
    }
    if (!hasList) {
      throw new HttpError(
        403,
        `repository ${raw} is not an authorized source repository for tenant ${slug}`,
      );
    }
    const lowered = raw.toLowerCase();
    const idx = list.findIndex((e) => String(e?.repo || '').toLowerCase() === lowered);
    if (idx < 0) {
      throw new HttpError(
        403,
        `repository ${raw} is not an authorized source repository for tenant ${slug}`,
      );
    }
    return { entry: list[idx], isContentRepo: idx === 0 };
  }

  async gh(promise) {
    try {
      return await promise;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const status = Number(err.status) || 0;
      if (status === 404) throw new HttpError(404, 'content repository or main is not readable');
      if (status === 401 || status === 403) {
        const app = githubAppSlugHint(this.cfg.githubAppSlug);
        throw new HttpError(
          502,
          `GitHub refused the source read (${status}). The ${app} App installation is missing contents read on this repository.`,
        );
      }
      throw new HttpError(
        status >= 400 && status < 500 ? status : 502,
        String(err.message || 'GitHub request failed').slice(0, 300),
      );
    }
  }

  /**
   * Current text of one allowlisted file at main or at one commit id, plus that commit id
   * and the git blob id of the file.
   * Audit `source.read` names the repo, path, sha, size and redaction count. Never the bytes.
   */
  async read({ slug, repo: requestedRepo, path, ref, actor }) {
    if (!this.github) throw new HttpError(503, 'source reads are not configured (GitHub App)');
    const { entry, isContentRepo } = this.entryFor(slug, requestedRepo);
    const gitRef = validateSourceRef(ref);
    if (typeof path !== 'string' || !path.trim()) throw new HttpError(400, 'path is required');
    const file = validateFilePath(path.trim());
    if (isSecretSourcePath(file)) throw new HttpError(403, `${file} is not a readable source path`);
    const globs = sourceGlobsFor(entry, { isContentRepo });
    if (!globs.length) {
      throw new HttpError(
        403,
        `source reads are not enabled for repository ${entry.repo}; configure sourcePaths`,
      );
    }
    if (!matchesAny(file, globs))
      throw new HttpError(403, `${file} is outside the source allowlist (${globs.join(', ')})`);
    const repo = entry.repo;
    // headSha resolves refs/heads only. A 40-hex id is already the commit, so it is not looked up as a branch.
    let sha = gitRef;
    if (gitRef === SOURCE_REF) {
      sha = String((await this.gh(this.github.headSha(repo, gitRef))) || '').toLowerCase();
      if (!SHA_RE.test(sha)) throw new HttpError(502, 'GitHub returned no commit sha for main');
    }
    const raw = await this.gh(this.github.contentsEntry(repo, file, gitRef));
    const decoded = decodeContents(raw, file, this.cfg.maxFileBytes, gitRef);
    const red = redactSecrets(decoded.text);
    const body = {
      repo,
      ref: gitRef,
      sha,
      path: file,
      blob: decoded.blob,
      size: decoded.size,
      encoding: 'utf-8',
      redactions: red.total,
      redactedRules: red.redactions,
      content: red.text,
    };
    try {
      await this.audit.append({
        slug,
        event: 'source.read',
        actor: actor || `tenant:${slug}`,
        subject: file,
        data: {
          repo,
          ref: gitRef,
          sha,
          blob: decoded.blob,
          size: decoded.size,
          redactions: red.total,
        },
      });
    } catch (err) {
      log.warn('source.read audit failed', { slug, path: file, error: err.message });
    }
    return body;
  }
}

function decodeContents(entry, path, maxFileBytes, ref = SOURCE_REF) {
  if (!entry) {
    const where = ref === SOURCE_REF ? 'on main' : `at commit ${ref}`;
    throw new HttpError(404, `no such file ${where}: ${path}`);
  }
  if (Array.isArray(entry)) throw new HttpError(400, `${path} is a directory`);
  if (entry.type === 'submodule' || entry.type === 'symlink')
    throw new HttpError(415, `${path} is a ${entry.type}, not a file`);
  const declared = Number(entry.size) || 0;
  if (declared > maxFileBytes)
    throw new HttpError(413, `${path} is ${declared} bytes; the cap is ${maxFileBytes}`);
  if (entry.truncated)
    throw new HttpError(413, `${path} was truncated by GitHub; the cap is ${maxFileBytes}`);
  if ((entry.content == null || entry.content === '') && declared === 0) {
    return { text: '', size: 0, blob: blobOf(entry) };
  }
  if (entry.encoding !== 'base64' || typeof entry.content !== 'string')
    throw new HttpError(502, 'GitHub returned no inline content for the file');
  const buf = Buffer.from(entry.content, 'base64');
  if (buf.length > maxFileBytes)
    throw new HttpError(413, `${path} is ${buf.length} bytes; the cap is ${maxFileBytes}`);
  if (!looksLikeText(buf)) throw new HttpError(415, `${path} is not a text file`);
  return { text: buf.toString('utf8'), size: buf.length, blob: blobOf(entry) };
}

function blobOf(entry) {
  const sha = String(entry.sha || '').toLowerCase();
  return SHA_RE.test(sha) ? sha : '';
}
