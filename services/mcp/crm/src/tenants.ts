/**
 * Per-tenant credential selection for mcp-crm (`credsFor()` pattern, as mcp-planka).
 *
 * slug -> { apiUrl, apiKey }. The slug is resolved by the governed gateway
 * (tenant-header.ts); credentials are looked up from the RESOLVED slug only, never from
 * a caller-supplied value. A tenant with no API key fails closed with a message naming
 * the missing Secret Manager entry; it can never fall through to another tenant's CRM.
 *
 * Credentials are read AT REQUEST TIME from the mounted directory (one optional projected
 * Secret per tenant credential), so a tenant whose secret lands after the pod started
 * works without a restart.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR   files `<slug>__API_KEY` (required; ExternalSecret from
 *                          int--crm--<slug>--API_KEY) and `<slug>__URL` (optional override)
 *   CRM_URL_TEMPLATE       e.g. http://twenty-api.spoke-{slug}.svc.cluster.local:3000
 *                          (the tenant's module-twenty API Service)
 *   CRM__<SLUG>__{API_KEY,URL}   env fallback for local runs and tests
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVER = 'crm';
export const KEY_NAME = 'API_KEY';
export const URL_KEY = 'URL';
const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantCreds {
  slug: string;
  apiUrl: string; // no trailing slash
  apiKey: string;
}

export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function urlFromTemplate(template: string | undefined, slug: string): string {
  return (template ?? '')
    .replace(/\{slug\}/g, slug)
    .trim()
    .replace(/\/+$/, '');
}

export interface CredSource {
  get(slug: string, key: string): string | null;
  describe(): string;
}

export class DirCredSource implements CredSource {
  constructor(private readonly dir: string) {}
  get(slug: string, key: string): string | null {
    if (!SLUG_RE.test(slug) || !/^[A-Z][A-Z0-9_]*$/.test(key)) return null;
    try {
      const v = readFileSync(join(this.dir, `${slug}__${key}`), 'utf8').trim();
      return v || null;
    } catch {
      return null;
    }
  }
  describe(): string {
    return `dir:${this.dir}`;
  }
}

export class EnvCredSource implements CredSource {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly prefix = 'CRM',
  ) {}
  get(slug: string, key: string): string | null {
    if (!SLUG_RE.test(slug)) return null;
    const v = (this.env[`${this.prefix}__${slugEnvKey(slug)}__${key}`] ?? '').trim();
    return v || null;
  }
  describe(): string {
    return `env:${this.prefix}__<SLUG>__<KEY>`;
  }
}

export function credSourceFromEnv(env: NodeJS.ProcessEnv): CredSource {
  const dir = (env.MCP_TENANT_CREDS_DIR ?? '').trim();
  return dir ? new DirCredSource(dir) : new EnvCredSource(env);
}

export class NotConfiguredError extends Error {
  constructor(
    readonly slug: string,
    readonly secretName: string,
  ) {
    super(
      `CRM is not configured for tenant '${slug}': Secret Manager entry ${secretName} is missing (a Twenty workspace API key from the tenant's own CRM). Ask the hub operator to add it; no CRM call was made.`,
    );
    this.name = 'NotConfiguredError';
  }
}

export class TenantResolver {
  constructor(
    private readonly source: CredSource,
    private readonly urlTemplate: string | undefined,
  ) {}

  /** Downstream creds for a RESOLVED slug. Throws NotConfiguredError when unconfigured; never another tenant's. */
  credsFor(slug: string): TenantCreds {
    if (!SLUG_RE.test(slug))
      throw new NotConfiguredError(slug, `int--${SERVER}--<slug>--${KEY_NAME}`);
    const apiKey = this.source.get(slug, KEY_NAME);
    if (!apiKey) throw new NotConfiguredError(slug, `int--${SERVER}--${slug}--${KEY_NAME}`);
    const apiUrl = (
      this.source.get(slug, URL_KEY) ?? urlFromTemplate(this.urlTemplate, slug)
    ).replace(/\/+$/, '');
    if (!apiUrl)
      throw new Error(
        `CRM upstream URL is not configured for tenant '${slug}' (set CRM_URL_TEMPLATE or int--${SERVER}--${slug}--${URL_KEY})`,
      );
    return { slug, apiUrl, apiKey };
  }

  hasCreds(slug: string): boolean {
    try {
      this.credsFor(slug);
      return true;
    } catch {
      return false;
    }
  }

  get sourceDescription(): string {
    return this.source.describe();
  }
}
