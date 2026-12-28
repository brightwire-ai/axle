// Versioned Agent Profile Catalog and Branch-Scoped Git Push Token Broker (#2328, #2285).
// Serves baked /kit/maintainers/agents/<tool>/ (profile.yaml, runbook.md, skills.md) plus shared
// roles.md with SHA-256 digests, and mints short-lived repo-scoped GitHub App installation
// tokens restricted to `coding-agent` service accounts pushing to `agent/<tool>/*`.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { actorOf } from './auth.js';
import {
  AUDITOR_KIND,
  allowedMcpToolsForLane,
  branchPrefixForTool,
  CODING_AGENT_KIND,
  REPO_FULL_NAME_RE,
  SAFE_AGENT_TOOL_RE,
  validateAgentBranch,
} from './coding-agent-contract.js';
import { HttpError } from './http.js';

export const DEFAULT_AGENT_PROFILES_DIR = '/kit/maintainers/agents';
export const DEFAULT_ROLES_FILE = '/kit/maintainers/roles.md';
export const DEFAULT_FLEET_ROLES_FILE = DEFAULT_ROLES_FILE;
export const DEFAULT_MAINTAINER_DOCS_DIR = '/kit/maintainers';

export const SHARED_MAINTAINER_SKILL_FILES = Object.freeze([
  Object.freeze({ key: 'engineeringGuardrailsMd', filename: 'engineering-guardrails.md' }),
  Object.freeze({ key: 'releaseAndAdoptionMd', filename: 'release-and-adoption.md' }),
  Object.freeze({ key: 'testbedMcpVerificationMd', filename: 'testbed-mcp-verification.md' }),
  Object.freeze({ key: 'internalMaintainersMd', filename: 'internal-maintainers.md' }),
  Object.freeze({ key: 'externalMaintainersMd', filename: 'external-maintainers.md' }),
]);

const REPO_AGENTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../docs/maintainers/agents',
);
const REPO_ROLES_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../docs/maintainers/roles.md',
);
const REPO_MAINTAINER_DOCS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../docs/maintainers',
);

const DEFAULT_MAX_MINTS_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;

// Least-privilege GitHub App installation permissions for branch push + draft PR creation.
// Explicitly omits workflows, actions, administration, secrets, environments, and checks.
export const AGENT_GIT_TOKEN_PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
});

function sha256Text(text) {
  return `sha256:${createHash('sha256').update(String(text), 'utf8').digest('hex')}`;
}

function resolveAgentsDir(overrideDir = '') {
  const candidates = [
    overrideDir,
    process.env.AXLE_AGENT_PROFILES_DIR || '',
    DEFAULT_AGENT_PROFILES_DIR,
    REPO_AGENTS_DIR,
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return '';
}

function resolveRolesFile(overrideFile = '') {
  const candidates = [
    overrideFile,
    process.env.AXLE_ROLES_FILE || '',
    process.env.AXLE_FLEET_ROLES_FILE || '',
    DEFAULT_ROLES_FILE,
    REPO_ROLES_FILE,
  ].filter(Boolean);
  for (const file of candidates) {
    if (existsSync(file)) return file;
  }
  return '';
}

function resolveSharedSkillsDir(overrideDir = '') {
  if (overrideDir) {
    return existsSync(overrideDir) ? overrideDir : '';
  }
  const candidates = [
    process.env.AXLE_MAINTAINER_DOCS_DIR || '',
    DEFAULT_MAINTAINER_DOCS_DIR,
    REPO_MAINTAINER_DOCS_DIR,
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return '';
}

function isHubAdminOrAssistant(principal) {
  if (!principal || typeof principal !== 'object') return false;
  if (principal.kind === 'hub-token' || principal.role === 'hub-token') return true;
  if (
    principal.kind === 'human' &&
    principal.role === 'hub-admin' &&
    (!principal.binding || principal.binding === 'hub')
  ) {
    return true;
  }
  if (principal.kind === 'assistant' && (!principal.binding || principal.binding === 'hub')) {
    return true;
  }
  return false;
}

function isAgentLanePrincipal(principal) {
  return (
    Boolean(principal) &&
    (principal.kind === CODING_AGENT_KIND || principal.kind === AUDITOR_KIND) &&
    principal.binding === 'hub' &&
    typeof principal.agentTool === 'string' &&
    SAFE_AGENT_TOOL_RE.test(principal.agentTool)
  );
}

export class AgentProfileCatalog {
  constructor({
    enabled = false,
    gitPushEnabled = false,
    profilesDir = '',
    fleetRolesFile = '',
    sharedSkillsDir = '',
  } = {}) {
    this.enabled = enabled === true;
    this.gitPushEnabled = gitPushEnabled === true;
    this.profilesDir = profilesDir;
    this.fleetRolesFile = fleetRolesFile;
    this.sharedSkillsDir = sharedSkillsDir;
  }

  requireEnabled() {
    if (!this.enabled) {
      throw new HttpError(503, 'agent profiles are not enabled on this hub');
    }
  }

  readToolEntry(dir, tool) {
    const toolDir = path.join(dir, tool);
    const profilePath = path.join(toolDir, 'profile.yaml');
    const runbookPath = path.join(toolDir, 'runbook.md');
    const skillsPath = path.join(toolDir, 'skills.md');
    if (!existsSync(profilePath) || !existsSync(runbookPath) || !existsSync(skillsPath)) {
      return null;
    }
    const profileText = readFileSync(profilePath, 'utf8');
    const runbookText = readFileSync(runbookPath, 'utf8');
    const skillsText = readFileSync(skillsPath, 'utf8');
    let parsed;
    try {
      parsed = parseYaml(profileText);
    } catch (err) {
      throw new HttpError(500, `invalid profile.yaml for ${tool}: ${err.message}`);
    }
    return {
      tool,
      profile: parsed && typeof parsed === 'object' ? parsed : {},
      files: {
        profileYaml: {
          path: `docs/maintainers/agents/${tool}/profile.yaml`,
          sha256: sha256Text(profileText),
          text: profileText,
        },
        runbookMd: {
          path: `docs/maintainers/agents/${tool}/runbook.md`,
          sha256: sha256Text(runbookText),
          text: runbookText,
        },
        skillsMd: {
          path: `docs/maintainers/agents/${tool}/skills.md`,
          sha256: sha256Text(skillsText),
          text: skillsText,
        },
      },
    };
  }

  readRoles() {
    const file = resolveRolesFile(this.fleetRolesFile);
    if (!file) return null;
    const text = readFileSync(file, 'utf8');
    return {
      path: 'docs/maintainers/roles.md',
      sha256: sha256Text(text),
      text,
    };
  }

  readFleetRoles() {
    return this.readRoles();
  }

  readSharedSkills() {
    const dir = resolveSharedSkillsDir(this.sharedSkillsDir);
    if (!dir) return {};
    const out = {};
    for (const { key, filename } of SHARED_MAINTAINER_SKILL_FILES) {
      const fullPath = path.join(dir, filename);
      if (!existsSync(fullPath)) continue;
      const text = readFileSync(fullPath, 'utf8');
      out[key] = {
        path: `docs/maintainers/${filename}`,
        sha256: sha256Text(text),
        text,
      };
    }
    return out;
  }

  listProfiles(principal) {
    this.requireEnabled();
    const isAgent = isAgentLanePrincipal(principal);
    if (!isAgent && !isHubAdminOrAssistant(principal)) {
      throw new HttpError(403, 'caller is not authorized to list agent profiles');
    }
    const dir = resolveAgentsDir(this.profilesDir);
    if (!dir) {
      throw new HttpError(503, 'agent profiles directory is not available');
    }
    const tools = [];
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory() || !SAFE_AGENT_TOOL_RE.test(entry.name)) continue;
      if (isAgent && entry.name !== principal.agentTool) continue;
      const loaded = this.readToolEntry(dir, entry.name);
      if (!loaded) continue;
      tools.push({
        tool: loaded.tool,
        displayName: String(loaded.profile.displayName || loaded.tool),
        lane: String(loaded.profile.lane || ''),
        branchPrefix: String(loaded.profile.branchPrefix || ''),
        profileSha256: loaded.files.profileYaml.sha256,
        runbookSha256: loaded.files.runbookMd.sha256,
        skillsSha256: loaded.files.skillsMd.sha256,
      });
    }
    const sharedSkills = {};
    for (const [key, entry] of Object.entries(this.readSharedSkills())) {
      sharedSkills[key] = { path: entry.path, sha256: entry.sha256 };
    }
    return { profiles: tools, sharedSkills };
  }

  getProfile(principal, requestedTool = '') {
    this.requireEnabled();
    const isAgent = isAgentLanePrincipal(principal);
    if (!isAgent && !isHubAdminOrAssistant(principal)) {
      throw new HttpError(403, 'caller is not authorized to read agent profiles');
    }
    const requested = String(requestedTool || '').trim();
    let tool;
    if (isAgent) {
      if (requested && requested !== principal.agentTool) {
        throw new HttpError(
          403,
          `agent caller ${principal.agentTool} may only read its own profile`,
        );
      }
      tool = principal.agentTool;
    } else {
      if (!requested) {
        throw new HttpError(400, 'tool query parameter is required for hub-admin profile lookup');
      }
      if (!SAFE_AGENT_TOOL_RE.test(requested)) {
        throw new HttpError(400, `invalid tool name: ${requested}`);
      }
      tool = requested;
    }

    const dir = resolveAgentsDir(this.profilesDir);
    if (!dir) {
      throw new HttpError(503, 'agent profiles directory is not available');
    }
    const loaded = this.readToolEntry(dir, tool);
    if (!loaded) {
      throw new HttpError(404, `agent profile not found: ${tool}`);
    }
    const lane = isAgent ? principal.kind : String(loaded.profile.lane || '');
    const branchPrefix =
      lane === CODING_AGENT_KIND
        ? branchPrefixForTool(tool)
        : String(loaded.profile.branchPrefix || '');
    const effectiveTools = allowedMcpToolsForLane(lane, { gitPushEnabled: this.gitPushEnabled });
    const rolesMd = this.readRoles();
    const sharedSkills = this.readSharedSkills();

    return {
      schemaVersion: String(loaded.profile.schemaVersion || 'agent-profile.v1'),
      tool,
      lane,
      branchPrefix,
      gitPushEnabled: this.gitPushEnabled && lane === CODING_AGENT_KIND,
      caller: {
        kind: principal.kind || '',
        role: principal.role || '',
        client: principal.client || '',
        scopes: Array.isArray(principal.scopes) ? [...principal.scopes] : [],
      },
      effectiveTools,
      profile: loaded.profile,
      files: {
        ...loaded.files,
        ...(rolesMd ? { rolesMd, fleetRolesMd: rolesMd } : {}),
        ...sharedSkills,
      },
    };
  }
}

export class AgentGitTokenBroker {
  constructor({
    enabled = false,
    allowedRepos = [],
    maxMintsPerHour = DEFAULT_MAX_MINTS_PER_HOUR,
    github = null,
    audit = null,
    now = Date.now,
  } = {}) {
    this.enabled = enabled === true;
    this.allowedRepos = new Set(
      (Array.isArray(allowedRepos) ? allowedRepos : [])
        .map((r) =>
          String(r || '')
            .trim()
            .toLowerCase(),
        )
        .filter((r) => REPO_FULL_NAME_RE.test(r)),
    );
    this.maxMintsPerHour = Math.max(
      1,
      Math.min(200, Number(maxMintsPerHour) || DEFAULT_MAX_MINTS_PER_HOUR),
    );
    this.github = github;
    this.audit = audit;
    this.now = now;
    this.mintTimestampsByClient = new Map();
  }

  checkRateLimit(clientKey) {
    const nowMs = this.now();
    const cutoff = nowMs - HOUR_MS;
    const prev = (this.mintTimestampsByClient.get(clientKey) || []).filter((ts) => ts > cutoff);
    if (prev.length >= this.maxMintsPerHour) {
      throw new HttpError(
        429,
        `agent git push token rate limit exceeded (${this.maxMintsPerHour}/hour for ${clientKey})`,
      );
    }
    prev.push(nowMs);
    this.mintTimestampsByClient.set(clientKey, prev);
  }

  async mintToken(principal, input = {}) {
    if (!this.enabled) {
      throw new HttpError(503, 'agent git push tokens are not enabled on this hub');
    }
    if (
      !principal ||
      principal.kind !== CODING_AGENT_KIND ||
      principal.binding !== 'hub' ||
      !SAFE_AGENT_TOOL_RE.test(String(principal.agentTool || ''))
    ) {
      throw new HttpError(403, 'only coding-agent service accounts may mint branch push tokens');
    }
    if (!this.github?.scopedInstallationToken) {
      throw new HttpError(503, 'GitHub App is not configured for scoped installation tokens');
    }

    const body = input && typeof input === 'object' ? input : {};
    const repoRaw = String(body.repo || '').trim();
    if (!REPO_FULL_NAME_RE.test(repoRaw)) {
      throw new HttpError(400, 'repo must use owner/repo format');
    }
    if (!this.allowedRepos.has(repoRaw.toLowerCase())) {
      throw new HttpError(403, `repo ${repoRaw} is not in AGENT_GIT_ALLOWED_REPOS`);
    }

    let branch;
    try {
      branch = validateAgentBranch(principal.agentTool, body.branch);
    } catch (err) {
      const msg = err.message || 'invalid branch';
      const status = msg.startsWith('branch must start with') ? 403 : 400;
      throw new HttpError(status, msg);
    }

    const clientKey = String(principal.client || principal.subject || principal.agentTool);
    this.checkRateLimit(clientKey);

    const repoName = repoRaw.split('/')[1];
    const minted = await this.github.scopedInstallationToken({
      repositories: [repoName],
      permissions: { ...AGENT_GIT_TOKEN_PERMISSIONS },
    });

    if (this.audit?.append) {
      await this.audit.append({
        slug: null,
        event: 'agent_git.token_minted',
        actor: actorOf(principal),
        subject: `${repoRaw}@${branch}`,
        data: {
          client: principal.client || '',
          tool: principal.agentTool,
          repo: repoRaw,
          branch,
          expiresAt: minted.expiresAt,
          permissions: minted.permissions,
        },
      });
    }

    return {
      token: minted.token,
      expiresAt: minted.expiresAt,
      username: 'x-access-token',
      repo: repoRaw,
      branch,
      branchPrefix: branchPrefixForTool(principal.agentTool),
      permissions: minted.permissions,
    };
  }
}
