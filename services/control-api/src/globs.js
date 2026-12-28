// Path globs shared by reviews (routine paths, auto-merge), runners (per-repo op policies) and
// the docs proxy (per-repo read scopes). Tiny and literal: `**` matches any depth (a `**/`
// prefix also matches zero directories), `*` stays within one path segment, everything else is
// escaped. No brace expansion, no character classes.

const cache = new Map();

export function globToRegExp(glob) {
  const hit = cache.get(glob);
  if (hit) return hit;
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') {
      re += '[^/]*';
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  const out = new RegExp(`^${re}$`);
  if (cache.size > 200) cache.clear();
  cache.set(glob, out);
  return out;
}

/** True when `path` matches at least one glob. An empty glob list matches nothing. */
export function matchesAny(path, globs) {
  return Array.isArray(globs) && globs.some((g) => globToRegExp(g).test(path));
}

/**
 * Split a routine-path style list into global globs and repo-scoped globs:
 * `docs/**` applies to every repository, `owner/repo:wiki/**` only to that repository.
 * Returns { global: [globs], byRepo: { 'owner/repo': [globs] } }.
 */
export function splitScopedGlobs(entries) {
  const out = { global: [], byRepo: {} };
  for (const raw of entries || []) {
    const e = String(raw).trim();
    if (!e) continue;
    const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):(.+)$/.exec(e);
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if (m) (out.byRepo[m[1]] ||= []).push(m[2]);
    else out.global.push(e);
  }
  return out;
}

/** The globs that apply to `repo`: the global ones plus that repository's own. */
export function globsForRepo(scoped, repo) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  return [...(scoped.global || []), ...((scoped.byRepo || {})[repo] || [])];
}

/**
 * Parse `owner/repo[:glob[|glob...]]` entries (DOCS_EXTRA_REPOS): { 'owner/repo': [globs] };
 * a repo without globs gets ['**'] (any documentation file).
 */
export function parseRepoGlobs(entries) {
  const out = {};
  for (const raw of entries || []) {
    const e = String(raw).trim();
    if (!e) continue;
    const i = e.indexOf(':');
    const repo = i < 0 ? e : e.slice(0, i);
    const globs =
      i < 0
        ? ['**']
        : e
            .slice(i + 1)
            .split('|')
            .map((g) => g.trim())
            .filter(Boolean);
    out[repo] = [...(out[repo] || []), ...(globs.length ? globs : ['**'])];
  }
  return out;
}
