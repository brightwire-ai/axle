// Merge classes from your-org-fleet/policies/merge-classes.yaml (plan merge-classes-plan.md §3/§5 MC20).
// A PR's class is the highest class of any touched file. Most-specific matching glob wins
// (longest literal prefix before the first wildcard); equal specificity is core > b > a.
// Unlisted paths default to b. depthOf returns 0 only when every file+hunk matches one depth0 pattern.
// One label-free lift (depth0 `kind: spoke-pack-pin`, `class: a`; Casey 2026-11-02): a fleet PR that
// only bumps one spoke's pack pin is class a (yellow). colourWithLift applies it; colourOf stays path-only.
import { parse as parseYamlDoc } from 'yaml';
import { TENANT_ROUTINE_PATHS } from './automerge.js';
import { globToRegExp, matchesAny } from './globs.js';
import { parseYaml } from './miniyaml.js';

export const CLASS_RANK = Object.freeze({ a: 1, b: 2, core: 3 });
export const DEFAULT_POLICY_PATH = 'policies/merge-classes.yaml';

const RANK_TO_CLASS = Object.freeze({ 1: 'a', 2: 'b', 3: 'core' });

/** Literal prefix length before the first unescaped wildcard (`*` or `**`). Longer = more specific. */
export function globSpecificity(glob) {
  const g = String(glob || '');
  let i = 0;
  while (i < g.length) {
    if (g[i] === '*') return i;
    i += 1;
  }
  return g.length;
}

function normClass(c) {
  const k = String(c || '').toLowerCase();
  if (k === 'a' || k === 'b' || k === 'core') return k;
  return null;
}

/** Normalize policy object (from parseYaml or plain object). */
export function normalizeMergeClassesPolicy(raw) {
  const doc = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const defaults = doc.defaults && typeof doc.defaults === 'object' ? doc.defaults : {};
  const unlisted = normClass(defaults.unlisted) || 'b';
  const reposIn = doc.repos && typeof doc.repos === 'object' ? doc.repos : {};
  const repos = {};
  for (const [repo, body] of Object.entries(reposIn)) {
    if (!body || typeof body !== 'object') continue;
    const entry = { core: [], b: [], a: [], green: [] };
    for (const cls of ['core', 'b', 'a', 'green']) {
      const list = body[cls];
      if (Array.isArray(list)) entry[cls] = list.map(String).filter(Boolean);
      else if (list == null) entry[cls] = [];
    }
    repos[repo] = entry;
  }
  const depth0 = [];
  for (const d of Array.isArray(doc.depth0) ? doc.depth0 : []) {
    if (!d || typeof d !== 'object') continue;
    const pattern = String(d.pattern || '').trim();
    if (!pattern) continue;
    const reposList = Array.isArray(d.repos) ? d.repos.map(String) : [];
    const paths = Array.isArray(d.paths) ? d.paths.map(String).filter(Boolean) : [];
    const hunk = d.hunk == null ? '.*' : String(d.hunk);
    const entry = { pattern, repos: reposList, paths, hunk };
    // Lift fields (tool-grant, spoke-pack-pin). Kept so the Control API can apply label-free lifts.
    if (normClass(d.class)) entry.class = normClass(d.class);
    if (d.kind) entry.kind = String(d.kind);
    if (d.label) entry.label = String(d.label);
    depth0.push(entry);
  }
  return {
    version: Number(doc.version) || 1,
    defaults: { unlisted },
    hubAdmin: { mergeWithoutApproval: doc.hubAdmin?.mergeWithoutApproval === true },
    hubAgent: {
      mergeWhenGreen: (Array.isArray(doc.hubAgent?.mergeWhenGreen)
        ? doc.hubAgent.mergeWhenGreen
        : []
      ).filter((c) => ['green', 'a', 'b'].includes(c)),
    },
    repos,
    depth0,
  };
}

/** Parse YAML text or pass-through a plain object into a normalized policy. */
export function parseMergeClassesPolicy(textOrObj) {
  if (textOrObj && typeof textOrObj === 'object' && !Array.isArray(textOrObj)) {
    return normalizeMergeClassesPolicy(textOrObj);
  }
  const text = String(textOrObj || '');
  if (!text.trim()) return normalizeMergeClassesPolicy({});
  return normalizeMergeClassesPolicy(parseYaml(text));
}

/**
 * Class of one path inside a repo entry: most specific matching glob wins;
 * ties broken core > b > a. No match → null (caller applies unlisted).
 */
export function classOfPath(path, repoEntry) {
  if (!repoEntry) return null;
  let best = null;
  for (const cls of ['core', 'b', 'a']) {
    const rank = CLASS_RANK[cls];
    for (const g of repoEntry[cls] || []) {
      if (!globToRegExp(g).test(path)) continue;
      const spec = globSpecificity(g);
      if (!best || spec > best.specificity || (spec === best.specificity && rank > best.rank)) {
        best = { rank, specificity: spec, class: cls };
      }
    }
  }
  return best ? best.class : null;
}

/**
 * PR class = highest class of any touched file. Unknown repo or empty files → unlisted default.
 */
export function classOf(repo, files, policy) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const p = policy && policy.repos ? policy : parseMergeClassesPolicy(policy || {});
  const unlisted = p.defaults?.unlisted || 'b';
  const entry = p.repos?.[repo];
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return unlisted;
  let maxRank = 0;
  for (const f of list) {
    const path = typeof f === 'string' ? f : String(f?.filename || f?.path || '');
    if (!path) continue;
    const cls = classOfPath(path, entry) || unlisted;
    const rank = CLASS_RANK[cls] || CLASS_RANK.b;
    if (rank > maxRank) maxRank = rank;
  }
  return maxRank ? RANK_TO_CLASS[maxRank] : unlisted;
}

/**
 * Files an explicit `core` glob covers. Unlisted paths are not core: the
 * caller applies the unlisted default, and this gate does not. Most-specific
 * glob wins, and an equal-specificity tie is core over b over a, the same
 * rule as `classOfPath`.
 */
export function coreTouchedFiles(repo, files, policy) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const p = policy && policy.repos ? policy : parseMergeClassesPolicy(policy || {});
  const entry = p.repos?.[repo];
  const out = [];
  for (const f of Array.isArray(files) ? files : []) {
    const path = typeof f === 'string' ? f : String(f?.filename || f?.path || '');
    if (path && classOfPath(path, entry) === 'core') out.push(path);
  }
  return out;
}

/**
 * Colour of the files on the current head. Class `a` is yellow. Class `b` and
 * `core` are red. A path with no class glob is green when it matches the repo's
 * `green` globs or the tenant routine paths (merge-classes plan §3.5). Anything
 * else is red (unlisted stays `b`). The highest colour wins: red over yellow
 * over green. Empty files are red. This does not read a cached review class.
 */
export function colourOf(repo, files, policy, { routinePaths = TENANT_ROUTINE_PATHS } = {}) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const p = policy && policy.repos ? policy : parseMergeClassesPolicy(policy || {});
  const unlisted = p.defaults?.unlisted || 'b';
  const entry = p.repos?.[repo];
  const list = (Array.isArray(files) ? files : [])
    .map((f) => (typeof f === 'string' ? f : String(f?.filename || f?.path || '')))
    .filter(Boolean);
  if (!list.length) return { colour: 'red', mergeClass: unlisted };
  let best = { rank: 0, colour: 'green', mergeClass: 'green' };
  for (const path of list) {
    const explicit = classOfPath(path, entry);
    let next;
    if (explicit === 'core') next = { rank: 4, colour: 'red', mergeClass: 'core' };
    else if (explicit === 'b') next = { rank: 3, colour: 'red', mergeClass: 'b' };
    else if (explicit === 'a') next = { rank: 2, colour: 'yellow', mergeClass: 'a' };
    else if (matchesAny(path, [...(entry?.green || []), ...routinePaths]))
      next = { rank: 1, colour: 'green', mergeClass: 'green' };
    else next = { rank: 3, colour: 'red', mergeClass: unlisted };
    if (next.rank > best.rank) best = next;
  }
  return { colour: best.colour, mergeClass: best.mergeClass };
}

function hunksAsStrings(hunks) {
  if (!Array.isArray(hunks)) return [];
  return hunks.map((h) => (typeof h === 'string' ? h : String(h?.text || h?.patch || h || '')));
}

/**
 * Depth 0 only when every file matches paths of ONE depth0 pattern for this repo
 * AND every hunk matches that pattern's hunk regex. Otherwise null (MC30+ owns 1/2).
 */
export function depthOf(repo, files, hunks, policy) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const p = policy && policy.repos ? policy : parseMergeClassesPolicy(policy || {});
  const list = (Array.isArray(files) ? files : [])
    .map((f) => (typeof f === 'string' ? f : String(f?.filename || f?.path || '')))
    .filter(Boolean);
  if (!list.length) return null;
  const hunkStrs = hunksAsStrings(hunks);
  for (const d of p.depth0 || []) {
    if (d.repos?.length && !d.repos.includes(repo)) continue;
    if (!d.paths?.length) continue;
    if (!list.every((f) => matchesAny(f, d.paths))) continue;
    let re;
    try {
      re = new RegExp(d.hunk || '.*', 'm');
    } catch {
      continue;
    }
    if (!hunkStrs.length) return null;
    if (!hunkStrs.every((h) => re.test(h))) continue;
    return 0;
  }
  return null;
}

export const SPOKE_PACK_PIN = 'spoke-pack-pin';
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const PACK_IMAGE_RE = /^\S*\/packs\/\S*@sha256:[0-9a-f]{64}$/;

function pathsOf(files) {
  return (Array.isArray(files) ? files : [])
    .map((f) => (typeof f === 'string' ? f : String(f?.filename || f?.path || '')))
    .filter(Boolean);
}

/**
 * The label-free class-a lift that could cover these files, by path only: exactly one file, its
 * path class is b, and a depth0 entry with `class: a`, `kind: spoke-pack-pin`, no `label`, this
 * repo listed, matches it. Null otherwise. The diff shape is checked by liftedClass.
 */
export function liftCandidate(repo, files, policy) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const p = policy && policy.repos ? policy : parseMergeClassesPolicy(policy || {});
  const list = pathsOf(files);
  if (list.length !== 1) return null;
  if (classOfPath(list[0], p.repos?.[repo]) !== 'b') return null;
  for (const d of p.depth0 || []) {
    if (d.class !== 'a' || d.label || d.kind !== SPOKE_PACK_PIN) continue;
    if (!d.repos?.includes(repo)) continue;
    if (matchesAny(list[0], d.paths || [])) return d;
  }
  return null;
}

/**
 * Rebuild the base text of one file from its head text and GitHub's unified `patch`.
 * Null when the patch does not apply to that head text exactly.
 */
export function reverseApplyPatch(afterText, patch) {
  const after = String(afterText ?? '').split('\n');
  const lines = String(patch ?? '').split('\n');
  const out = [];
  let cursor = 0;
  let i = 0;
  if (!lines.length || !lines[0].startsWith('@@')) return null;
  while (i < lines.length) {
    const head = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]);
    if (!head) return null;
    const newStart = Number(head[1]);
    const newCount = head[2] == null ? 1 : Number(head[2]);
    const start = newCount === 0 ? newStart : newStart - 1;
    if (start < cursor || start > after.length) return null;
    while (cursor < start) out.push(after[cursor++]);
    i += 1;
    for (; i < lines.length && !lines[i].startsWith('@@'); i += 1) {
      const line = lines[i];
      const op = line[0];
      const text = line.slice(1);
      if (op === '\\') continue; // \ No newline at end of file
      if (op === '-') out.push(text);
      else if (op === ' ' || op === '+') {
        if (after[cursor] !== text) return null;
        if (op === ' ') out.push(text);
        cursor += 1;
      } else if (line === '' && i === lines.length - 1) continue;
      else return null;
    }
  }
  while (cursor < after.length) out.push(after[cursor++]);
  return out.join('\n');
}

function isMap(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, k) => deepEqual(x, b[k]))
    );
  }
  if (!isMap(a) || !isMap(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

/**
 * True when, in parsed YAML, the only differences are pack.version (semver to another semver)
 * and pack.image (a /packs/...@sha256:<64 hex> digest to another). Comments and a folded
 * `image: >-` scalar do not change the parsed value, so they pass; any other key fails.
 */
export function onlyPackPinChanged(beforeText, afterText) {
  let before;
  let after;
  try {
    before = parseYamlDoc(String(beforeText));
    after = parseYamlDoc(String(afterText));
  } catch {
    return false;
  }
  if (!isMap(before) || !isMap(after) || !isMap(before.pack) || !isMap(after.pack)) return false;
  const bv = String(before.pack.version ?? '');
  const av = String(after.pack.version ?? '');
  const bi = String(before.pack.image ?? '');
  const ai = String(after.pack.image ?? '');
  if (!SEMVER_RE.test(bv) || !SEMVER_RE.test(av) || bv === av) return false;
  if (!PACK_IMAGE_RE.test(bi) || !PACK_IMAGE_RE.test(ai) || bi === ai) return false;
  const strip = (doc) => {
    const { version: _v, image: _i, ...pack } = doc.pack;
    return { ...doc, pack };
  };
  return deepEqual(strip(before), strip(after));
}

/**
 * Label-free spoke-pack-pin lift for one changed file ({ filename, patch }) whose head text is
 * `afterText`. Every changed line must match the entry's `hunk`, the patch must rebuild the base
 * text, and only pack.version and pack.image may differ in parsed YAML. Returns the yellow colour
 * or null (the caller keeps the path class).
 */
export function liftedClass(repo, file, afterText, policy) {
  const d = liftCandidate(repo, [file], policy);
  if (!d || !file?.patch || afterText == null) return null;
  let re;
  try {
    re = new RegExp(d.hunk);
  } catch {
    return null;
  }
  const changed = String(file.patch)
    .split('\n')
    .filter((l) => l.startsWith('+') || l.startsWith('-'));
  if (!changed.length || !changed.every((l) => re.test(l.replace(/\r$/, '')))) return null;
  const before = reverseApplyPatch(afterText, file.patch);
  if (before == null || !onlyPackPinChanged(before, afterText)) return null;
  return { colour: 'yellow', mergeClass: 'a', lift: d.kind };
}

/**
 * colourOf, then the label-free lift when the path class is b and one file could qualify. Reads the
 * PR's file patch and the file at `headSha` through `github` (pullRequestFilesPage, getFile). Any
 * error, a moved head, or a shape miss keeps the path colour (fails closed).
 */
export async function colourWithLift({ github, repo, number, headSha, files, policy }) {
  const base = colourOf(repo, files, policy);
  if (base.mergeClass !== 'b' || !headSha || !liftCandidate(repo, files, policy)) return base;
  if (typeof github?.pullRequestFilesPage !== 'function' || typeof github?.getFile !== 'function')
    return base;
  try {
    const page = await github.pullRequestFilesPage(repo, number, { perPage: 5, page: 1 });
    const list = Array.isArray(page?.files) ? page.files : [];
    if (list.length !== 1 || list[0].status !== 'modified') return base;
    const head = await github.getFile(repo, list[0].filename, headSha);
    if (!head?.text) return base;
    return liftedClass(repo, list[0], head.text, policy) || base;
  } catch {
    return base;
  }
}

let cache = { key: '', policy: null, at: 0 };

/** Drop the in-process policy cache (tests). */
export function clearMergeClassesCache() {
  cache = { key: '', policy: null, at: 0 };
}

/**
 * Load policy from the fleet repo the Control API already reads (requests.js / delegation).
 */
export async function loadMergeClasses({
  github,
  fleet,
  path = DEFAULT_POLICY_PATH,
  cacheMs = 60_000,
} = {}) {
  if (!github || typeof github.getFile !== 'function') {
    throw new Error('loadMergeClasses requires github.getFile');
  }
  const repo = fleet?.repo || '';
  const ref = fleet?.base || 'main';
  if (!repo) throw new Error('loadMergeClasses requires fleet.repo');
  const key = `${repo}|${path}|${ref}`;
  const now = Date.now();
  if (cache.policy && cache.key === key && now - cache.at < cacheMs) return cache.policy;
  const file = await github.getFile(repo, path, ref);
  if (!file?.text) throw new Error(`merge-classes policy missing at ${repo}@${ref}:${path}`);
  const policy = parseMergeClassesPolicy(file.text);
  cache = { key, policy, at: now };
  return policy;
}
