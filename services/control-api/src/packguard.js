// Structural guard for the pack repository (P2b, D3). The one merge this service makes may land a
// pack *release* — the `version`, `files` and `skills` keys of a pack.yaml — and nothing else.
// Plugins, tools, the local agent overlay and every other pack.yaml key are structure a human
// reviews, so a PR that touches them never auto-merges, whatever the reviewer said.
//
// Pure: the caller passes the PR's changed files with their unified-diff hunks
// ([{ filename, status, patch }]; `patch` is null when GitHub does not show the diff).
import { matchesAny } from './globs.js';

function normalizeRepo(value, fallback = '') {
  return (
    String(value ?? '')
      .trim()
      .toLowerCase() || fallback
  );
}

export const DEFAULT_PACK_REPO = 'your-org/agent-packs';
export const PACK_REPO = normalizeRepo(process.env.PACK_REPO, DEFAULT_PACK_REPO);
/** The only top-level pack.yaml keys an auto-merge may change. */
export const RELEASE_KEYS = Object.freeze(['version', 'files', 'skills']);

// Plugins, tool wiring and the local agent overlay: structure wherever they sit in the pack tree.
const STRUCTURAL_GLOBS = Object.freeze([
  '*/plugins/**',
  'tenants/*/plugins/**',
  'departments/*/plugins/**',
  '*/tools/**',
  '*/defaults/agents.local.json5*',
]);

// A top-level YAML key: column 0 of the line's content, optionally carrying the diff's +/- marker.
const TOP_LEVEL_KEY = /^[+-]?([A-Za-z_][A-Za-z0-9_-]*):/;
const HUNK_HEADER = /^@@[^@]*@@ ?(.*)$/;

/** True for the repository this guard applies to. */
export function isPackRepo(repo, packRepo = process.env.PACK_REPO || PACK_REPO) {
  const target = normalizeRepo(packRepo, DEFAULT_PACK_REPO);
  return normalizeRepo(repo) === target;
}

/**
 * Walk one pack.yaml patch and report every changed line whose enclosing top-level key is not a
 * release key. A hunk that starts inside an indented block takes its key from the hunk header's
 * trailing context; a hunk whose section cannot be resolved counts as structural.
 */
function scanPackYaml(path, patch, push) {
  let key = null;
  for (const line of String(patch).split('\n')) {
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      const ctx = TOP_LEVEL_KEY.exec(hunk[1]);
      key = ctx ? ctx[1] : null;
      continue;
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    const marker = line[0] === '+' || line[0] === '-' || line[0] === ' ' ? line[0] : '';
    const top = TOP_LEVEL_KEY.exec(marker ? line.slice(1) : line);
    if (top) key = top[1];
    if (marker !== '+' && marker !== '-') continue;
    if (!key)
      push(`pack.yaml ${path}: change outside version/files/skills (unresolved hunk context)`);
    else if (!RELEASE_KEYS.includes(key)) push(`pack.yaml ${path}: key ${key} changed`);
  }
}

/**
 * The structural changes in a PR's files, or null when every change is a pack release.
 * @param {Array<{ filename: string, status?: string, patch?: string|null }>} files
 * @returns {{ reasons: string[] }|null}
 */
export function packStructuralChange(files) {
  const reasons = [];
  const push = (r) => {
    if (!reasons.includes(r)) reasons.push(r);
  };
  for (const f of Array.isArray(files) ? files : []) {
    const filename = typeof f === 'string' ? f : String(f?.filename || '');
    if (!filename) continue;
    if (matchesAny(filename, STRUCTURAL_GLOBS)) {
      push(`plugin/tool/overlay change: ${filename}`);
      continue;
    }
    if (filename.split('/').pop() !== 'pack.yaml') continue;
    const patch = typeof f === 'string' ? null : f?.patch;
    // Too large for GitHub to show: the keys it touches are unknown, so it is structural.
    if (typeof patch !== 'string' || !patch) {
      push(`pack.yaml ${filename}: diff unavailable`);
      continue;
    }
    scanPackYaml(filename, patch, push);
  }
  return reasons.length ? { reasons } : null;
}
