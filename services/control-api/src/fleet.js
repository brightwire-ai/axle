// Fleet-side application of approved requests (PRD 12.3): textual edits to the
// fleet repo files, one request kind -> one file. Edits are line-level so the
// fleet's comments and layout survive; the request payload is validated before
// any edit. Nothing here touches Secrets, identity or network policy (those
// need a human hub admin per PRD 13.3 and are not request kinds).

import { HttpError } from './http.js';
import { getPath, parseYaml } from './miniyaml.js';
import { MAIN_PROVENANCES } from './releases.js';

export const MODULE_RE = /^[a-z][a-z0-9-]{1,30}$/;
export const POLICY_SET_RE = /^[a-z][a-z0-9-]{1,30}$/;
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
export const PIN_KINDS = Object.freeze(['pack-pin', 'image-pin']);
export const RELEASE_TARGET_NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,120}$/;
export const RELEASE_TARGET_PATH_RE = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z][A-Za-z0-9-]*)+$/;
/** The depth-0 `fleet-pin-bump` hunk shape of policies/merge-classes.yaml: a pin line and nothing else. */
export const PIN_LINE_RE = /^\s*(chartVersion|version|image|digest|tag):\s*\S+\s*$/;

/**
 * RELEASE_TARGETS: JSON {"control-api": "controlApi.image", "mcp-serpapi": "mcp.servers.serpapi.image"}:
 * release name -> dotted path of the `image:` key in hub/values.yaml an image-pin may edit.
 */
export function parseReleaseTargets(raw) {
  if (raw == null || raw === '') return {};
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error('RELEASE_TARGETS must be a JSON object');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('RELEASE_TARGETS must be a JSON object');
  const out = {};
  for (const [name, path] of Object.entries(obj)) {
    if (!RELEASE_TARGET_NAME_RE.test(name))
      throw new Error(`RELEASE_TARGETS key ${JSON.stringify(name)} is not a release name`);
    if (!RELEASE_TARGET_PATH_RE.test(String(path)) || !String(path).endsWith('.image'))
      throw new Error(`RELEASE_TARGETS.${name} must be a dotted path ending in .image`);
    out[name] = String(path);
  }
  return out;
}

/**
 * Replace the scalar at a dotted path in a 2-space-indented YAML file (hub/values.yaml
 * `mcp.servers.serpapi.image`), keeping every other byte. Fails when the path is absent.
 */
export function setPathScalar(text, path, value) {
  const keys = String(path).split('.');
  if (!keys.length || keys.some((k) => !k)) throw new HttpError(400, 'invalid path');
  const lines = text.split('\n');
  let depth = 0; // number of path keys matched so far
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent % 2 !== 0) continue;
    const level = indent / 2;
    if (level > depth) continue; // deeper than the block we are matching: skip
    const m = /^(\s*)([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    depth = level; // a key at this level closes any deeper match
    if (!m || depth >= keys.length) continue;
    if (m[2] !== keys[depth]) continue;
    depth++;
    if (depth === keys.length) {
      if (m[3].trim() === '' || m[3].trim().startsWith('#'))
        throw new HttpError(422, `fleet file ${path} is not a scalar`);
      if (BLOCK_SCALAR_RE.test(m[3].trim()))
        throw new HttpError(
          422,
          `fleet file ${path} is a YAML block scalar; rewrite it as a plain one-line value before a pin can edit it`,
        );
      const comment = /\s+#.*$/.exec(m[3])?.[0] || '';
      lines[i] = `${m[1]}${keys[depth - 1]}: ${value}${comment}`;
      return lines.join('\n');
    }
  }
  throw new HttpError(422, `fleet file has no ${path} to edit`);
}

/** spokes/<slug>/values.yaml: pack.version and pack.image, the two lines of a canary pack pin. */
export function setPackPin(text, { version, image }) {
  return setNestedScalar(setNestedScalar(text, 'pack', 'version', version), 'pack', 'image', image);
}

/** Lines that differ between two texts (same length: a pin bump changes lines in place, never adds). */
export function changedLines(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  if (a.length !== b.length) return null;
  const out = [];
  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i]) out.push({ line: i + 1, before: a[i], after: b[i] });
  return out;
}

/**
 * The apply-time guard behind the depth-0 promise: the edit changed exactly `expected` lines and every one of
 * them is a pin line (PIN_LINE_RE) before and after. Anything else (a reordered file, a block scalar that slipped
 * through, a comment on the pin line) is refused rather than opened as a "pin bump".
 */
export function assertPinHunk(before, after, expected) {
  const diff = changedLines(before, after);
  if (!diff)
    throw new HttpError(
      422,
      'pin edit changed the line count; refusing to open a PR that is not a pin bump',
    );
  if (diff.length !== expected)
    throw new HttpError(
      422,
      `pin edit changed ${diff.length} line(s), expected ${expected}; refusing`,
    );
  for (const l of diff) {
    if (!PIN_LINE_RE.test(l.before) || !PIN_LINE_RE.test(l.after))
      throw new HttpError(
        422,
        `line ${l.line} is not a plain pin line (a trailing comment or non-pin key); refusing`,
      );
  }
  return diff;
}

/**
 * Plan a pin PR for an approved pack-pin / image-pin request against a release row
 * (docs/plan/control-api-provision-plan.md 4.3). Rules: the canary soaks its own tenant pack (ADR-007 (5));
 * manual-submit and manual-hub provenance land on the canary only (MAIN_PROVENANCES may go to any spoke: trigger-main,
 * workflow-main, workflow-tag, imported; plan unit A7); a sha known to be off main never lands.
 */
export function planPinChange(request, release, { canary = '', releaseTargets = {} } = {}) {
  const { slug, kind, payload = {} } = request;
  if (!release) throw new HttpError(422, 'unknown release');
  if (kind === 'pack-pin') {
    if (release.kind !== 'pack')
      throw new HttpError(409, `release ${release.id} is a ${release.kind}, not a pack`);
    const target = String(payload.target || 'canary');
    if (target === 'canary') {
      if (!canary) throw new HttpError(503, 'roster canary unknown (fleet roster.yaml unreadable)');
      if (slug !== canary)
        throw new HttpError(409, `pack-pin target canary is spoke ${canary}, not ${slug}`);
    } else if (target !== `spoke:${slug}`) {
      throw new HttpError(409, `pack-pin target ${target} does not match request tenant ${slug}`);
    }
    if (release.name !== `tenants/${slug}`)
      throw new HttpError(
        409,
        `spoke ${slug} pins its own tenant pack (tenants/${slug}); release ${release.name} is not it (ADR-007 (5))`,
      );
    if (!MAIN_PROVENANCES.includes(release.provenance) && slug !== canary)
      throw new HttpError(
        409,
        `${release.provenance} releases land on the canary only; customer spokes need ${MAIN_PROVENANCES.join(' | ')} provenance`,
      );
    if (release.onMain === false)
      throw new HttpError(409, 'release git sha is not on main of its source repository');
    if (!release.version) throw new HttpError(422, 'release has no version to pin');
    if (!release.image) throw new HttpError(422, 'release has no image reference to pin');
    return {
      path: `spokes/${slug}/values.yaml`,
      edit: (t) => setPackPin(t, { version: release.version, image: release.image }),
      verify: (before, after) => assertPinHunk(before, after, 2),
      summary: `pack ${release.name} ${release.version} (${release.digest.slice(0, 19)}, ${release.provenance})`,
      lines: 2,
    };
  }
  if (kind === 'image-pin') {
    if (release.kind !== 'image')
      throw new HttpError(409, `release ${release.id} is a ${release.kind}, not an image`);
    const target = String(payload.target || release.name);
    const path = Object.hasOwn(releaseTargets, target) ? releaseTargets[target] : null;
    if (!path) throw new HttpError(409, `image-pin target ${target} is not in RELEASE_TARGETS`);
    if (release.name !== target)
      throw new HttpError(409, `release ${release.name} is not the target image ${target}`);
    if (release.onMain === false)
      throw new HttpError(409, 'release git sha is not on main of its source repository');
    if (!release.image) throw new HttpError(422, 'release has no image reference to pin');
    return {
      path: 'hub/values.yaml',
      edit: (t) => setPathScalar(t, path, release.image),
      verify: (before, after) => assertPinHunk(before, after, 1),
      summary:
        `${path} -> ${release.name} ${release.version || ''} (${release.digest.slice(0, 19)}, ${release.provenance})`.replace(
          /\s+\(/,
          ' (',
        ),
      lines: 1,
    };
  }
  throw new HttpError(400, `kind ${kind} is not a pin`);
}

/** A YAML block-scalar indicator (`|`, `>`, with chomping/indent modifiers): the value continues on the next lines. */
export const BLOCK_SCALAR_RE = /^[|>][-+]?[0-9]?(\s+#.*)?$/;

/** Replace the value of `key:` inside the top-level `section:` block, or fail. Refuses block scalars (see fleet spokes writing `image: >-`). */
export function setNestedScalar(text, section, key, value) {
  const lines = text.split('\n');
  let inSection = false;
  let sectionIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    const m = /^(\s*)([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (!inSection) {
      if (m && indent === 0 && m[2] === section) {
        inSection = true;
        sectionIndent = 0;
      }
      continue;
    }
    if (indent <= sectionIndent) break; // left the block
    if (m && m[2] === key) {
      if (BLOCK_SCALAR_RE.test(m[3].trim()))
        throw new HttpError(
          422,
          `fleet file ${section}.${key} is a YAML block scalar (${m[3].trim()}); rewrite it as a plain one-line value before a pin can edit it`,
        );
      const comment = /\s+#.*$/.exec(m[3])?.[0] || '';
      lines[i] = `${m[1]}${key}: ${value}${comment}`;
      return lines.join('\n');
    }
  }
  throw new HttpError(422, `fleet file has no ${section}.${key} to edit`);
}

/** Replace `enabled:` under modules.<name>; add the module block when absent. */
export function setModuleEnabled(text, module, enabled) {
  if (!MODULE_RE.test(module)) throw new HttpError(400, 'invalid module name');
  const lines = text.split('\n');
  let modulesAt = -1;
  let inModule = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    const m = /^(\s*)([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (modulesAt < 0) {
      if (m && indent === 0 && m[2] === 'modules') modulesAt = i;
      continue;
    }
    if (indent === 0) break;
    if (m && indent === 2 && m[2] === module) {
      inModule = true;
      continue;
    }
    if (inModule && indent === 2) break;
    if (inModule && m && m[2] === 'enabled') {
      lines[i] = `${m[1]}enabled: ${enabled ? 'true' : 'false'}`;
      return lines.join('\n');
    }
  }
  if (modulesAt < 0) throw new HttpError(422, 'modules.yaml has no modules: block');
  if (inModule) throw new HttpError(422, `module ${module} has no enabled: key`);
  // Append the module at the end of the modules block.
  let end = modulesAt + 1;
  while (end < lines.length && (lines[end].startsWith('  ') || !lines[end].trim())) end++;
  const insertAt = lines[modulesAt].trim() === 'modules: {}' ? modulesAt : end;
  const block = [`  ${module}:`, `    enabled: ${enabled ? 'true' : 'false'}`];
  if (insertAt === modulesAt) lines.splice(modulesAt, 1, 'modules:', ...block);
  else lines.splice(insertAt, 0, ...block);
  return lines.join('\n');
}

/** hub/values.yaml: governedGateway.tenants.<slug>.policySet */
export function setTenantPolicySet(text, slug, policySet) {
  if (!POLICY_SET_RE.test(policySet)) throw new HttpError(400, 'invalid policy set name');
  const lines = text.split('\n');
  let depth = 0; // 0 outside, 1 governedGateway, 2 tenants, 3 slug
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    const m = /^(\s*)([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    if (indent === 0) depth = m[2] === 'governedGateway' ? 1 : 0;
    else if (depth >= 1 && indent === 2) depth = m[2] === 'tenants' ? 2 : 1;
    else if (depth >= 2 && indent === 4) depth = m[2] === slug ? 3 : 2;
    else if (depth === 3 && indent === 6 && m[2] === 'policySet') {
      lines[i] = `${m[1]}policySet: ${policySet}`;
      return lines.join('\n');
    }
  }
  throw new HttpError(422, `hub/values.yaml has no governedGateway.tenants.${slug}.policySet`);
}

/** Current budgets from spokes/<slug>/values.yaml (parser first, block-level regex as fallback). */
export function readBudgets(text) {
  let b = {};
  try {
    b = getPath(parseYaml(text), 'budgets') || {};
  } catch {
    const m = /^budgets:\n((?:[ \t]+.*\n?)+)/m.exec(text);
    if (m)
      for (const line of m[1].split('\n')) {
        const kv = /^\s+([A-Za-z]+):\s*([^#]+?)\s*(#.*)?$/.exec(line);
        if (kv)
          b[kv[1]] =
            kv[2] === 'true'
              ? true
              : kv[2] === 'false'
                ? false
                : Number.isNaN(Number(kv[2]))
                  ? kv[2]
                  : Number(kv[2]);
      }
  }
  return {
    monthlyUsd: Number(b.monthlyUsd ?? 0),
    maxPersonas: Number(b.maxPersonas ?? 0),
    softAlertPercent: Number(b.softAlertPercent ?? 0),
    hardStop: Boolean(b.hardStop),
  };
}

/** Plan the fleet change for a request; returns { path, edit(text) -> text, summary }. */
export function planFleetChange(request) {
  const { slug, kind, payload } = request;
  if (kind === 'budget') {
    const n = Number(payload.monthlyUsd);
    if (!Number.isFinite(n) || n <= 0 || n > 1_000_000)
      throw new HttpError(400, 'budget request needs payload.monthlyUsd (positive number)');
    return {
      path: `spokes/${slug}/values.yaml`,
      edit: (t) => setNestedScalar(t, 'budgets', 'monthlyUsd', String(n)),
      summary: `budgets.monthlyUsd -> ${n}`,
    };
  }
  if (kind === 'module-optin') {
    const mod = String(payload.module || '');
    if (!MODULE_RE.test(mod)) throw new HttpError(400, 'module-optin request needs payload.module');
    const enabled = payload.enabled !== false;
    return {
      path: `spokes/${slug}/modules.yaml`,
      edit: (t) => setModuleEnabled(t, mod, enabled),
      summary: `modules.${mod}.enabled -> ${enabled}`,
    };
  }
  if (kind === 'policy') {
    const set = String(payload.policySet || '');
    if (!POLICY_SET_RE.test(set))
      throw new HttpError(400, 'policy request needs payload.policySet');
    return {
      path: 'hub/values.yaml',
      edit: (t) => setTenantPolicySet(t, slug, set),
      summary: `governedGateway.tenants.${slug}.policySet -> ${set}`,
    };
  }
  throw new HttpError(400, `kind ${kind} is not applied through the fleet repo`);
}

export const FLEET_KINDS = Object.freeze(['budget', 'module-optin', 'policy']);
export const OVERLAY_KINDS = Object.freeze(['persona']);
