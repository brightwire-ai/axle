/**
 * Per-tenant policy for mcp-mail (hub-held guardrail, the mcp-outlook / mcp-gmail pattern).
 *
 * The hub chart renders fleet values mcp.servers.mail.tenantPolicy.<slug> into ConfigMap
 * mcp-mail-tenant-policy, mounted at MCP_TENANT_POLICY_DIR (`<slug>.json`), read AT REQUEST TIME
 * so a merged fleet change applies without a restart.
 *
 *   {
 *     "allowedRecipientDomains": ["example.test"]  // replaces MAIL_ALLOWED_RECIPIENT_DOMAINS for this tenant
 *   }
 *
 * Precedence:
 *   - A loaded file that sets allowedRecipientDomains replaces the env list for that tenant.
 *     An empty array means no extra domain limit (any domain the built-in deny rules allow).
 *   - A missing file, or a loaded file that omits the key, falls back to the env list.
 *   - No MCP_TENANT_POLICY_DIR: every tenant uses the env list (behaviour before this module).
 *   - Unreadable JSON, an unknown key, a wrong type or a non-bare domain fails closed: every
 *     send for that tenant is refused and mail_status reports the error.
 *
 * Built-in deny rules (the tenant's own address, agent-to-agent loops, machine senders) still
 * run first. Other mcp servers have no deniedRecipientDomains key; mail keeps deny patterns on
 * MAIL_DENIED_RECIPIENT_PATTERNS.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type MailPolicy, normalizeDomain } from './policy.js';
import { SLUG_RE } from './tenant-header.js';

const MAX_POLICY_BYTES = 64 * 1024;
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);

export const TENANT_POLICY_KEYS: readonly string[] = ['allowedRecipientDomains'];

export type TenantPolicy = {
  /** Lowercased bare domains; empty = no extra domain limit. */
  allowedRecipientDomains?: string[];
};

export type TenantPolicyStatus = {
  /**
   * none: no tenant policies on this server (env behaviour); missing: directory is set but
   * this tenant has no file (env fallback); loaded; invalid (fail closed).
   */
  state: 'none' | 'missing' | 'loaded' | 'invalid';
  source: string;
  policy: TenantPolicy;
  error?: string;
};

export const NO_TENANT_POLICY: TenantPolicyStatus = { state: 'none', source: 'none', policy: {} };

/** True when `d` is a lowercase bare hostname of two or more labels (no '@', no wildcard). */
export function isBareDomain(d: string): boolean {
  if (!d || d.length > 253 || !DOMAIN_RE.test(d)) return false;
  return /^[a-z]/.test(d.slice(d.lastIndexOf('.') + 1));
}

/** Validate a parsed policy document; throws on an unknown key, a wrong type or a bad domain. */
export function parseTenantPolicy(raw: unknown): TenantPolicy {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tenant policy must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj)
    .filter((k) => !TENANT_POLICY_KEYS.includes(k))
    .sort();
  if (unknown.length > 0) {
    throw new Error(
      `unknown key(s) ${unknown.join(', ')} (known: ${TENANT_POLICY_KEYS.join(', ')})`,
    );
  }
  const out: TenantPolicy = {};
  if (obj.allowedRecipientDomains !== undefined) {
    if (!Array.isArray(obj.allowedRecipientDomains)) {
      throw new Error('allowedRecipientDomains must be an array of bare domains');
    }
    const domains: string[] = [];
    for (const v of obj.allowedRecipientDomains) {
      if (typeof v !== 'string') {
        throw new Error(
          `allowedRecipientDomains entry ${JSON.stringify(v)} is not a bare domain (no '@', no wildcard)`,
        );
      }
      const d = normalizeDomain(v);
      if (!isBareDomain(d)) {
        throw new Error(
          `allowedRecipientDomains entry ${JSON.stringify(v)} is not a bare domain (no '@', no wildcard)`,
        );
      }
      if (!domains.includes(d)) domains.push(d);
    }
    out.allowedRecipientDomains = domains;
  }
  return out;
}

export interface TenantPolicySource {
  load(slug: string): TenantPolicyStatus;
  describe(): string;
}

export class NoTenantPolicySource implements TenantPolicySource {
  load(_slug?: string): TenantPolicyStatus {
    return { ...NO_TENANT_POLICY };
  }
  describe(): string {
    return 'none';
  }
}

/** Mounted directory of `<slug>.json` files, read on every call. */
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
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { state: 'missing', source: file, policy: {} };
      }
      return { state: 'invalid', source: file, policy: {}, error: 'cannot read the policy file' };
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) {
      return { state: 'invalid', source: file, policy: {}, error: 'policy file too large' };
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { state: 'invalid', source: file, policy: {}, error: 'policy file is not valid JSON' };
    }
    try {
      return { state: 'loaded', source: file, policy: parseTenantPolicy(json) };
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

export function tenantPolicySourceFromEnv(env: NodeJS.ProcessEnv): TenantPolicySource {
  const dir = (env.MCP_TENANT_POLICY_DIR ?? '').trim();
  return dir ? new DirTenantPolicySource(dir) : new NoTenantPolicySource();
}

export type EffectiveMailPolicy = MailPolicy & {
  allowedRecipientDomainsSource: string;
  tenant: TenantPolicyStatus;
};

/**
 * Combine the platform env policy with one tenant's file. A loaded
 * allowedRecipientDomains list replaces the env list; otherwise the env list
 * stands. Invalid files are not merged: the caller fails closed.
 */
export function effectiveMailPolicy(
  global: MailPolicy,
  st: TenantPolicyStatus,
): EffectiveMailPolicy {
  if (st.state === 'loaded' && st.policy.allowedRecipientDomains !== undefined) {
    return {
      ...global,
      allowedRecipientDomains: st.policy.allowedRecipientDomains,
      allowedRecipientDomainsSource: `tenant allowedRecipientDomains (${st.source})`,
      tenant: st,
    };
  }
  return {
    ...global,
    allowedRecipientDomainsSource: 'MAIL_ALLOWED_RECIPIENT_DOMAINS',
    tenant: st,
  };
}

/** Refusal text when the tenant file cannot be used; null when send/status may proceed. */
export function tenantPolicyGate(
  st: TenantPolicyStatus,
  slug: string,
  action: string,
): string | null {
  if (st.state !== 'invalid') return null;
  return `mail tenant policy for '${slug}' is invalid (${st.error}; ${st.source}); refusing ${action} without calling Mailgun (fail closed)`;
}
