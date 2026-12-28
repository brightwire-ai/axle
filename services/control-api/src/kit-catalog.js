// AX7 Kit Catalog (PRD hub-admin-assistant-kit 9.11, A9, A20):
// Serves baked skills and vetted kit-action.v1 actions directly from /kit/hub-admin-assistant/
// with SHA-256 digests and zero runtime dependency on the platform GitHub repository.
// Optional deployment overlay skills (fleet policies/skills/<name>/SKILL.md) merge alongside kit
// skills and fail closed (409) if any overlay skill name clashes with a baked kit skill name (A9).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { HttpError } from './http.js';
import { loadKitAssets } from './hub-admin-policy.js';

export const SAFE_KIT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const OVERLAY_CACHE_TTL_MS = 60_000;

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(String(text), 'utf8').digest('hex')}`;
}

function sha256Buffer(buf) {
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

/** Return sorted list of skill names present in both kit and overlay (PRD A9). */
export function detectSkillNameClashes(kitNames, overlayNames) {
  const kitSet = new Set(kitNames);
  return [...new Set(overlayNames)].filter((name) => kitSet.has(name)).sort();
}

/** Admit hub token, hub-realm hub-admin, or hub-bound assistant; refuse hub-agent and spoke callers. */
export function requireKitReader(principal) {
  if (!principal || typeof principal !== 'object') {
    throw new HttpError(403, 'kit catalog caller not accepted');
  }
  if (principal.kind === 'hub-token' || principal.role === 'hub-token') return;
  if (
    principal.kind === 'human' &&
    principal.role === 'hub-admin' &&
    (!principal.binding || principal.binding === 'hub')
  ) {
    return;
  }
  if (principal.kind === 'assistant' && (!principal.binding || principal.binding === 'hub')) {
    return;
  }
  throw new HttpError(403, 'caller is not accepted on hub kit catalog');
}

export class KitCatalog {
  /**
   * @param {object} [o]
   * @param {string} [o.kitDir] override baked kit directory
   * @param {{ list: Function, read: Function } | null} [o.overlayDocs] optional fleet docs reader for overlay skills
   * @param {string} [o.overlayRepo] fleet repository slug for overlay skills
   * @param {string} [o.overlayPath] path in fleet repo (default 'policies/skills')
   * @param {string} [o.overlayRef] git ref in fleet repo (default 'main')
   * @param {Function} [o.now]
   */
  constructor({
    kitDir = '',
    overlayDocs = null,
    overlayRepo = '',
    overlayPath = 'policies/skills',
    overlayRef = 'main',
    now = Date.now,
  } = {}) {
    this.kitDir = kitDir;
    this.overlayDocs = overlayDocs;
    this.overlayRepo = overlayRepo;
    this.overlayPath = overlayPath;
    this.overlayRef = overlayRef;
    this.now = now;
    this.overlayCache = null;
  }

  loadKitSkills() {
    const kit = loadKitAssets(this.kitDir);
    const skillsDir = path.join(kit.dir, 'skills');
    const out = new Map();
    if (existsSync(skillsDir)) {
      for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (!entry.isDirectory() || !SAFE_KIT_NAME_RE.test(entry.name)) continue;
        const skillFile = path.join(skillsDir, entry.name, 'SKILL.md');
        if (!existsSync(skillFile)) continue;
        const text = readFileSync(skillFile, 'utf8');
        out.set(entry.name, {
          name: entry.name,
          source: 'kit',
          sha256: sha256Text(text),
          path: `skills/${entry.name}/SKILL.md`,
          text,
        });
      }
    }
    return { kit, skills: out };
  }

  async loadOverlaySkills() {
    if (!this.overlayDocs?.list || !this.overlayDocs?.read || !this.overlayRepo) {
      return new Map();
    }
    if (this.overlayCache && this.overlayCache.exp > this.now()) {
      return this.overlayCache.map;
    }
    let listing;
    try {
      listing = await this.overlayDocs.list({
        repo: this.overlayRepo,
        path: this.overlayPath,
        ref: this.overlayRef,
      });
    } catch (err) {
      if (err?.status === 404 || /404|not found/i.test(String(err?.message || ''))) {
        const empty = new Map();
        this.overlayCache = { map: empty, exp: this.now() + OVERLAY_CACHE_TTL_MS };
        return empty;
      }
      throw err;
    }
    const map = new Map();
    for (const entry of listing?.entries || []) {
      if (entry.type !== 'dir' || !SAFE_KIT_NAME_RE.test(entry.name)) continue;
      const skillPath = `${this.overlayPath}/${entry.name}/SKILL.md`;
      try {
        const file = await this.overlayDocs.read({
          repo: this.overlayRepo,
          path: skillPath,
          ref: this.overlayRef,
        });
        const text = String(file?.text ?? '');
        map.set(entry.name, {
          name: entry.name,
          source: 'overlay',
          sha256: sha256Text(text),
          path: skillPath,
          text,
        });
      } catch (err) {
        if (err?.status === 404 || /404|not found/i.test(String(err?.message || ''))) continue;
        throw err;
      }
    }
    this.overlayCache = { map, exp: this.now() + OVERLAY_CACHE_TTL_MS };
    return map;
  }

  async mergedSkills() {
    const { kit, skills: kitSkills } = this.loadKitSkills();
    const overlaySkills = await this.loadOverlaySkills();
    const clashes = detectSkillNameClashes([...kitSkills.keys()], [...overlaySkills.keys()]);
    if (clashes.length > 0) {
      throw new HttpError(
        409,
        `overlay skill name(s) clash with baked kit skill(s): ${clashes.join(', ')}`,
      );
    }
    const combined = new Map([...kitSkills.entries(), ...overlaySkills.entries()]);
    return { kit, combined };
  }

  async listSkills(principal) {
    requireKitReader(principal);
    const { kit, combined } = await this.mergedSkills();
    const skills = [...combined.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, source, sha256, path: relPath }) => ({ name, source, sha256, path: relPath }));
    return {
      kitVersion: kit.version,
      kitSha: kit.sha,
      skills,
    };
  }

  async getSkill(principal, name) {
    requireKitReader(principal);
    const clean = String(name || '').trim();
    if (!SAFE_KIT_NAME_RE.test(clean)) {
      throw new HttpError(400, `invalid skill name: ${clean}`);
    }
    const { kit, combined } = await this.mergedSkills();
    const item = combined.get(clean);
    if (!item) {
      throw new HttpError(404, `skill not found: ${clean}`);
    }
    return {
      kitVersion: kit.version,
      kitSha: kit.sha,
      name: item.name,
      source: item.source,
      sha256: item.sha256,
      path: item.path,
      text: item.text,
    };
  }

  async getAction(principal, id) {
    requireKitReader(principal);
    const clean = String(id || '').trim();
    if (!SAFE_KIT_NAME_RE.test(clean)) {
      throw new HttpError(400, `invalid action id: ${clean}`);
    }
    const kit = loadKitAssets(this.kitDir);
    const action = kit.actions?.[clean];
    if (!action) {
      throw new HttpError(404, `kit action not found: ${clean}`);
    }
    const actionFile = path.join(kit.dir, 'actions', clean, 'action.yaml');
    const sha256 = existsSync(actionFile) ? sha256Buffer(readFileSync(actionFile)) : '';
    const scriptFile = path.join(kit.dir, 'actions', clean, 'run.sh');
    const scriptSha256 = existsSync(scriptFile) ? sha256Buffer(readFileSync(scriptFile)) : null;
    return {
      kitVersion: kit.version,
      kitSha: kit.sha,
      id: clean,
      action,
      sha256,
      scriptSha256,
    };
  }
}
