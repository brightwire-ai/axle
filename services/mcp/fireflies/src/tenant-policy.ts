/**
 * Per-tenant policy for mcp-fireflies (non-secret, reviewed in fleet Git).
 *
 * The hub renders fleet values mcp.servers.fireflies.tenantPolicy.<slug> into a
 * ConfigMap mounted at MCP_TENANT_POLICY_DIR: one `<slug>.json` per tenant, read
 * at request time.
 *
 *   {
 *     "personScope": "off",
 *     "personScopeServiceIdentities": ["ingest"]
 *   }
 *
 * personScope defaults to off. Unknown keys fail closed for transcript reads.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PERSON_SCOPE_KEYS,
  type PersonScopePolicy,
  parsePersonScopeMode,
  parseServiceIdentities,
} from './person-scope.js';

const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
const MAX_POLICY_BYTES = 64 * 1024;
const KNOWN_KEYS = new Set<string>(PERSON_SCOPE_KEYS);

export type FirefliesTenantPolicy = PersonScopePolicy;

export type TenantPolicyStatus =
  | { state: 'none' | 'missing'; policy: FirefliesTenantPolicy }
  | { state: 'ok'; policy: FirefliesTenantPolicy }
  | { state: 'invalid'; policy: FirefliesTenantPolicy; error: string };

export const NO_TENANT_POLICY: TenantPolicyStatus = { state: 'none', policy: {} };

export function parseTenantPolicy(raw: unknown): FirefliesTenantPolicy {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tenant policy must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const unknown = Object.keys(obj)
    .filter((k) => !KNOWN_KEYS.has(k))
    .sort();
  if (unknown.length > 0) {
    throw new Error(
      `unknown key(s) ${unknown.join(', ')} (known: ${PERSON_SCOPE_KEYS.join(', ')})`,
    );
  }
  const policy: FirefliesTenantPolicy = {};
  const mode = parsePersonScopeMode(obj.personScope);
  if (mode !== undefined) policy.personScope = mode;
  const ids = parseServiceIdentities(obj.personScopeServiceIdentities);
  if (ids !== undefined) policy.personScopeServiceIdentities = ids;
  return policy;
}

export interface TenantPolicySource {
  forSlug(slug: string): TenantPolicyStatus;
}

export class DirTenantPolicySource implements TenantPolicySource {
  constructor(private readonly dir: string) {}
  forSlug(slug: string): TenantPolicyStatus {
    if (!SLUG_RE.test(slug))
      return { state: 'invalid', policy: {}, error: 'tenant slug is not valid' };
    const path = join(this.dir, `${slug}.json`);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: 'missing', policy: {} };
      return { state: 'invalid', policy: {}, error: 'cannot read the policy file' };
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) {
      return {
        state: 'invalid',
        policy: {},
        error: `policy file exceeds ${MAX_POLICY_BYTES} bytes`,
      };
    }
    try {
      return { state: 'ok', policy: parseTenantPolicy(JSON.parse(text)) };
    } catch (e: unknown) {
      return {
        state: 'invalid',
        policy: {},
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }
}

export class NoTenantPolicySource implements TenantPolicySource {
  forSlug(_slug?: string): TenantPolicyStatus {
    return { ...NO_TENANT_POLICY };
  }
}

export function tenantPolicySourceFromEnv(env: NodeJS.ProcessEnv): TenantPolicySource {
  const dir = (env.MCP_TENANT_POLICY_DIR ?? '').trim();
  return dir ? new DirTenantPolicySource(dir) : new NoTenantPolicySource();
}

export function personScopePolicy(st: TenantPolicyStatus): PersonScopePolicy {
  if (st.state === 'invalid') return { personScope: 'enforce' };
  return st.policy;
}
