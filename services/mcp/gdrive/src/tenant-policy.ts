/**
 * Per-tenant policy for mcp-gdrive (non-secret, reviewed in fleet Git).
 *
 * The hub renders fleet values mcp.servers.gdrive.tenantPolicy.<slug> into a ConfigMap mounted at
 * MCP_TENANT_POLICY_DIR (charts/axle-hub): one `<slug>.json` per tenant, read AT REQUEST TIME so a fleet
 * change applies without a restart.
 *
 *   {
 *     "internalDomains": ["example.com"],  // the tenant's own email domains; turns on internal sharing
 *     "personScope": "off",               // off (default) | enforce: per-person Meet transcript reads
 *     "personScopeServiceIdentities": ["ingest"]
 *   }
 *
 * Sharing is internal-only (Casey 2026-10-08, amending Workspace PRD F23): gdrive_share grants access only to
 * people, groups or a whole domain inside internalDomains (exact domain or a subdomain of one). There is no
 * "anyone with the link" and no external grant on any tenant. Fail closed: no policy directory, no file for
 * the tenant, an unreadable file, an unknown key or an empty list all mean sharing is refused.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PERSON_SCOPE_KEYS,
  type PersonScopeMode,
  parsePersonScopeMode,
  parseServiceIdentities,
} from './person-scope.js';
import { SafetyError } from './policy.js';

const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const KNOWN_KEYS = new Set(['internalDomains', ...PERSON_SCOPE_KEYS]);

export interface GdriveTenantPolicy {
  internalDomains: string[];
  personScope?: PersonScopeMode;
  personScopeServiceIdentities?: string[];
}

export type TenantPolicyStatus =
  | { state: 'ok'; policy: GdriveTenantPolicy }
  | { state: 'none' | 'missing' | 'invalid'; reason: string };

export function normalizeDomain(raw: unknown): string | null {
  const d =
    typeof raw === 'string' ? raw.trim().toLowerCase().replace(/^@/, '').replace(/\.$/, '') : '';
  return DOMAIN_RE.test(d) ? d : null;
}

export function parseTenantPolicy(raw: unknown): GdriveTenantPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('policy must be a JSON object');
  for (const k of Object.keys(raw)) if (!KNOWN_KEYS.has(k)) throw new Error(`unknown key '${k}'`);
  const list = (raw as Record<string, unknown>).internalDomains ?? [];
  if (!Array.isArray(list)) throw new Error('internalDomains must be a list of domains');
  const internalDomains: string[] = [];
  for (const entry of list) {
    const d = normalizeDomain(entry);
    if (!d)
      throw new Error(`internalDomains entry '${String(entry).slice(0, 60)}' is not a domain`);
    if (!internalDomains.includes(d)) internalDomains.push(d);
  }
  const policy: GdriveTenantPolicy = { internalDomains };
  const mode = parsePersonScopeMode((raw as Record<string, unknown>).personScope);
  if (mode !== undefined) policy.personScope = mode;
  const ids = parseServiceIdentities((raw as Record<string, unknown>).personScopeServiceIdentities);
  if (ids !== undefined) policy.personScopeServiceIdentities = ids;
  return policy;
}

export interface TenantPolicySource {
  get(slug: string): TenantPolicyStatus;
}

export class DirTenantPolicySource implements TenantPolicySource {
  constructor(private readonly dir: string) {}
  get(slug: string): TenantPolicyStatus {
    if (!SLUG_RE.test(slug)) return { state: 'invalid', reason: 'invalid tenant slug' };
    let text: string;
    try {
      text = readFileSync(join(this.dir, `${slug}.json`), 'utf8');
    } catch {
      return {
        state: 'missing',
        reason: `no mcp.servers.gdrive.tenantPolicy.${slug} in fleet values`,
      };
    }
    try {
      return { state: 'ok', policy: parseTenantPolicy(JSON.parse(text)) };
    } catch (e: unknown) {
      return {
        state: 'invalid',
        reason: `mcp.servers.gdrive.tenantPolicy.${slug} is invalid: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }
}

/** GDRIVE_TENANT_POLICY__<SLUG> JSON (local runs and tests). */
export class EnvTenantPolicySource implements TenantPolicySource {
  constructor(private readonly env: NodeJS.ProcessEnv) {}
  get(slug: string): TenantPolicyStatus {
    const raw = (
      this.env[`GDRIVE_TENANT_POLICY__${slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`] ?? ''
    ).trim();
    if (!raw)
      return {
        state: 'none',
        reason: 'this server has no tenant policy for the tenant (mcp.servers.gdrive.tenantPolicy)',
      };
    try {
      return { state: 'ok', policy: parseTenantPolicy(JSON.parse(raw)) };
    } catch (e: unknown) {
      return {
        state: 'invalid',
        reason: `tenant policy is invalid: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }
}

export function tenantPolicySourceFromEnv(env: NodeJS.ProcessEnv): TenantPolicySource {
  const dir = (env.MCP_TENANT_POLICY_DIR ?? '').trim();
  return dir ? new DirTenantPolicySource(dir) : new EnvTenantPolicySource(env);
}

/** The tenant's internal domains, or a SafetyError explaining why sharing is off (fail closed). */
export function internalDomainsFor(source: TenantPolicySource, slug: string): string[] {
  const st = source.get(slug);
  if (st.state !== 'ok')
    throw new SafetyError(
      `sharing refused: ${st.reason}; internal sharing needs mcp.servers.gdrive.tenantPolicy.${slug}.internalDomains. No Drive call was made.`,
    );
  if (!st.policy.internalDomains.length)
    throw new SafetyError(
      `sharing refused: mcp.servers.gdrive.tenantPolicy.${slug}.internalDomains is empty. No Drive call was made.`,
    );
  return st.policy.internalDomains;
}

/** True when `domain` is one of `internal` or a subdomain of one (never a lookalike such as example.com.evil.test). */
export function isInternalDomain(domain: string, internal: string[]): boolean {
  const d = normalizeDomain(domain);
  if (!d) return false;
  return internal.some((i) => d === i || d.endsWith(`.${i}`));
}

/** The domain part of a single plain email address, or null. */
export function emailDomain(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const m = s.match(/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([^@\s]+)$/);
  return m ? normalizeDomain(m[1]) : null;
}
