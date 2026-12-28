/**
 * Per-tenant write-mode policy for mcp-crm.
 *
 *   none  -> read-only (search/get/query/list-metadata only)
 *   safe  -> create + update; DELETE denied
 *   full  -> create + update + delete
 *
 * Resolution order (most specific wins):
 *   MCP_CRM_WRITE_MODE__<SLUG_UPPER_UNDERSCORED>  (per tenant)
 *   MCP_CRM_WRITE_MODE                            (global default)
 *   built-in default: "none"  (fail-safe: writes are off unless configured)
 *
 * Back-compat: legacy MCP_CRM_ALLOW_WRITES=true maps to a global "safe" default
 * when MCP_CRM_WRITE_MODE is unset.
 */

export type WriteMode = 'none' | 'safe' | 'full';

const VALID: ReadonlySet<string> = new Set(['none', 'safe', 'full']);

function norm(v: string | undefined): WriteMode | null {
  if (!v) return null;
  const s = v.trim().toLowerCase();
  return VALID.has(s) ? (s as WriteMode) : null;
}

function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export class WriteModePolicy {
  private global: WriteMode;
  private perSlug: Map<string, WriteMode>;

  constructor(env: NodeJS.ProcessEnv) {
    const legacy = env.MCP_CRM_ALLOW_WRITES === 'true' ? 'safe' : null;
    this.global = norm(env.MCP_CRM_WRITE_MODE) ?? legacy ?? 'none';
    this.perSlug = new Map();
    const prefix = 'MCP_CRM_WRITE_MODE__';
    for (const [k, v] of Object.entries(env)) {
      if (k.startsWith(prefix)) {
        const mode = norm(v);
        if (mode) this.perSlug.set(k.slice(prefix.length), mode);
      }
    }
  }

  modeFor(slug: string): WriteMode {
    return this.perSlug.get(slugEnvKey(slug)) ?? this.global;
  }

  /** Can this slug perform a given action class? */
  can(slug: string, action: 'read' | 'create' | 'update' | 'delete'): boolean {
    const m = this.modeFor(slug);
    if (action === 'read') return true;
    if (action === 'delete') return m === 'full';
    // create/update
    return m === 'safe' || m === 'full';
  }
}
