/**
 * Per-tenant policy for mcp-github (hub-held guardrail, matching mcp-gmail / mcp-outlook).
 *
 * The hub chart renders fleet values `mcp.servers.github.tenantPolicy.<slug>` into
 * ConfigMap `mcp-github-tenant-policy`, mounted at `MCP_TENANT_POLICY_DIR` (`<slug>.json`),
 * read AT REQUEST TIME.
 *
 *   {
 *     "customerOrgEnabled": true,
 *     "writesEnabled": false,
 *     "destructiveEnabled": false,
 *     "allowPullMerge": false,
 *     "orgs": ["customer-org"],
 *     "repos": ["customer-org/app"]
 *   }
 *
 * Semantics (fail-closed, narrowing only):
 *   - Unknown keys, malformed JSON, wrong types, or non-ENOENT read errors return
 *     `state: 'invalid'` and fail closed without calling any backend.
 *   - `writesEnabled` and `destructiveEnabled` only NARROW global kill switches
 *     (`MCP_GITHUB_WRITES_ENABLED` / `MCP_GITHUB_DESTRUCTIVE_ENABLED`), never widen false -> true.
 *   - `allowPullMerge` defaults false: `github_pull_merge` on customer-owned repos is
 *     hard-refused unless BOTH global destructive is enabled AND `allowPullMerge === true`.
 *   - `orgs` and `repos` intersect with (narrow, never widen) the tenant's credential
 *     `ORGS`/`REPOS` allowlist.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateRepo } from './control-api.js';
import { SLUG_RE } from './tenant-header.js';
import { ORG_RE } from './tenants.js';

const MAX_POLICY_BYTES = 64 * 1024;

export const TENANT_POLICY_KEYS: readonly string[] = [
  'customerOrgEnabled',
  'writesEnabled',
  'destructiveEnabled',
  'allowPullMerge',
  'orgs',
  'repos',
];

export interface TenantPolicy {
  customerOrgEnabled?: boolean;
  writesEnabled?: boolean;
  destructiveEnabled?: boolean;
  allowPullMerge?: boolean;
  /** Lowercased exact GitHub org/owner logins; narrows credential ORGS/REPOS. */
  orgs?: string[];
  /** Lowercased exact `owner/name` repositories; narrows credential ORGS/REPOS. */
  repos?: string[];
}

export interface TenantPolicyStatus {
  state: 'none' | 'missing' | 'loaded' | 'invalid';
  source: string;
  policy: TenantPolicy;
  error?: string;
}

/** Strictly validate a parsed policy document; throws on any unknown key or invalid entry. */
export function parseTenantPolicy(raw: unknown): TenantPolicy {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tenant policy must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => !TENANT_POLICY_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Error(
      `unknown key(s) ${unknown.join(', ')} (known: ${TENANT_POLICY_KEYS.join(', ')})`,
    );
  }

  const out: TenantPolicy = {};
  for (const key of [
    'customerOrgEnabled',
    'writesEnabled',
    'destructiveEnabled',
    'allowPullMerge',
  ] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== 'boolean') {
        throw new Error(`${key} must be a boolean`);
      }
      out[key] = obj[key];
    }
  }

  if (obj.orgs !== undefined) {
    if (!Array.isArray(obj.orgs) || obj.orgs.length === 0) {
      throw new Error('orgs must be a non-empty array of GitHub org logins');
    }
    const orgs: string[] = [];
    for (const v of obj.orgs) {
      const s = typeof v === 'string' ? v.trim() : '';
      if (!s || !ORG_RE.test(s) || s.endsWith('-')) {
        throw new Error(`orgs entry ${JSON.stringify(v)} is not a valid GitHub org login`);
      }
      const lower = s.toLowerCase();
      if (!orgs.includes(lower)) orgs.push(lower);
    }
    out.orgs = orgs;
  }

  if (obj.repos !== undefined) {
    if (!Array.isArray(obj.repos) || obj.repos.length === 0) {
      throw new Error('repos must be a non-empty array of owner/name repositories');
    }
    const repos: string[] = [];
    for (const v of obj.repos) {
      const s = typeof v === 'string' ? v.trim() : '';
      if (!s || s.includes('*')) {
        throw new Error(`repos entry ${JSON.stringify(v)} is not a valid owner/name repository`);
      }
      let validated: string;
      try {
        validated = validateRepo(s);
      } catch {
        throw new Error(`repos entry ${JSON.stringify(v)} is not a valid owner/name repository`);
      }
      const lower = validated.toLowerCase();
      if (!repos.includes(lower)) repos.push(lower);
    }
    out.repos = repos;
  }

  return out;
}

export interface TenantPolicySource {
  load(slug: string): TenantPolicyStatus;
  describe(): string;
}

export class NoTenantPolicySource implements TenantPolicySource {
  load(_slug?: string): TenantPolicyStatus {
    return { state: 'none', source: 'none', policy: {} };
  }

  describe(): string {
    return 'none';
  }
}

export class DirTenantPolicySource implements TenantPolicySource {
  constructor(private readonly dir: string) {}

  load(slug: string): TenantPolicyStatus {
    if (!SLUG_RE.test(slug)) {
      return { state: 'invalid', source: this.dir, policy: {}, error: 'invalid tenant slug' };
    }
    const file = join(this.dir, `${slug}.json`);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        return { state: 'missing', source: file, policy: {} };
      }
      return { state: 'invalid', source: file, policy: {}, error: 'cannot read the policy file' };
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) {
      return { state: 'invalid', source: file, policy: {}, error: 'policy file too large' };
    }
    try {
      return { state: 'loaded', source: file, policy: parseTenantPolicy(JSON.parse(text)) };
    } catch (e: unknown) {
      return {
        state: 'invalid',
        source: file,
        policy: {},
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  describe(): string {
    return `dir:${this.dir}`;
  }
}

export function tenantPolicySourceFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): TenantPolicySource {
  const dir = (env.MCP_TENANT_POLICY_DIR ?? '').trim();
  return dir ? new DirTenantPolicySource(dir) : new NoTenantPolicySource();
}

export interface EffectiveScope {
  orgs: string[];
  repos: string[];
}

/**
 * Intersect credential-level `ORGS`/`REPOS` with optional tenantPolicy `orgs`/`repos`.
 * Policy can only narrow the credential allowlist, never widen it:
 *   effective(repo) <=> credMatches(repo) && (!policyScoped || policyMatches(repo))
 */
export function narrowScope(
  credScope: { orgs: string[]; repos: string[] },
  policy: TenantPolicy,
): EffectiveScope {
  const hasPolicyScope = policy.orgs !== undefined || policy.repos !== undefined;
  if (!hasPolicyScope) {
    return {
      orgs: [...credScope.orgs],
      repos: [...credScope.repos],
    };
  }

  const credOrgs = new Set(credScope.orgs);
  const credRepos = new Set(credScope.repos);
  const policyOrgs = new Set(policy.orgs ?? []);
  const policyRepos = new Set(policy.repos ?? []);

  const effOrgs = [...policyOrgs].filter((o) => credOrgs.has(o)).sort();
  const effRepoSet = new Set<string>();

  for (const r of credRepos) {
    const owner = r.split('/')[0] ?? '';
    if (policyRepos.has(r) || policyOrgs.has(owner)) {
      effRepoSet.add(r);
    }
  }
  for (const r of policyRepos) {
    const owner = r.split('/')[0] ?? '';
    if (credOrgs.has(owner)) {
      effRepoSet.add(r);
    }
  }

  return {
    orgs: effOrgs,
    repos: [...effRepoSet].sort(),
  };
}

export interface GlobalPolicyFlags {
  writesEnabled: boolean;
  destructiveEnabled: boolean;
  customerOrgsEnabled?: boolean;
}

export function isEffectiveWritesEnabled(
  global: GlobalPolicyFlags,
  tenantStatus: TenantPolicyStatus,
): boolean {
  if (!global.writesEnabled) return false;
  if (tenantStatus.state === 'invalid') return false;
  if (tenantStatus.policy.writesEnabled === false) return false;
  return true;
}

export function isEffectiveDestructiveEnabled(
  global: GlobalPolicyFlags,
  tenantStatus: TenantPolicyStatus,
): boolean {
  if (!isEffectiveWritesEnabled(global, tenantStatus)) return false;
  if (!global.destructiveEnabled) return false;
  if (tenantStatus.policy.destructiveEnabled === false) return false;
  return true;
}

export function isCustomerPullMergeAllowed(
  global: GlobalPolicyFlags,
  tenantStatus: TenantPolicyStatus,
): boolean {
  if (!isEffectiveDestructiveEnabled(global, tenantStatus)) return false;
  return tenantStatus.state === 'loaded' && tenantStatus.policy.allowPullMerge === true;
}
