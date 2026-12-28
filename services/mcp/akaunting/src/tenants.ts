/**
 * Per-tenant credential selection for mcp-akaunting (`credsFor()` pattern, as mcp-planka).
 *
 * slug -> { apiUrl, host, email, pass, company }. The slug is resolved by the governed
 * gateway (tenant-header.ts); credentials are looked up from the RESOLVED slug only,
 * never from a caller-supplied value. A tenant with no credentials fails closed.
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR      directory of files `<slug>__EMAIL`, `<slug>__PASS` (required),
 *                             `<slug>__COMPANY` (default "1"), `<slug>__URL`, `<slug>__HOST`
 *                             (Secret synced by ExternalSecret from int--akaunting--<slug>--<KEY>)
 *   AKAUNTING_URL_TEMPLATE    e.g. http://akaunting-api.spoke-{slug}.svc.cluster.local:8080
 *   AKAUNTING_HOST_TEMPLATE   e.g. {slug}-books.example.com (Akaunting TrustHosts Host header)
 *   AKAUNTING__<SLUG>__{URL,HOST,EMAIL,PASS,COMPANY}   env fallback for local runs and tests
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TenantCreds {
  slug: string;
  apiUrl: string; // no trailing slash, in-cluster service URL
  host: string; // Host header value (Akaunting TrustHosts middleware); "" = none
  email: string;
  pass: string;
  company: string; // X-Company header value
}

export function slugEnvKey(slug: string): string {
  return slug
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function fromTemplate(template: string | undefined, slug: string): string {
  return (template ?? '')
    .replace(/\{slug\}/g, slug)
    .trim()
    .replace(/\/+$/, '');
}

function build(
  slug: string,
  rec: Record<string, string | undefined>,
  env: NodeJS.ProcessEnv,
): TenantCreds | null {
  const apiUrl = (rec.URL ?? fromTemplate(env.AKAUNTING_URL_TEMPLATE, slug)).replace(/\/+$/, '');
  const host = rec.HOST ?? fromTemplate(env.AKAUNTING_HOST_TEMPLATE, slug);
  const email = (rec.EMAIL ?? '').trim();
  const pass = (rec.PASS ?? '').trim();
  const company = (rec.COMPANY ?? '1').trim() || '1';
  if (!apiUrl || !email || !pass) return null;
  return { slug, apiUrl, host, email, pass, company };
}

export function loadTenantCreds(
  env: NodeJS.ProcessEnv,
  slugs: Iterable<string>,
): Map<string, TenantCreds> {
  const m = new Map<string, TenantCreds>();
  for (const slug of slugs) {
    const k = slugEnvKey(slug);
    const rec: Record<string, string | undefined> = {};
    for (const key of ['URL', 'HOST', 'EMAIL', 'PASS', 'COMPANY'])
      rec[key] = env[`AKAUNTING__${k}__${key}`];
    const c = build(slug, rec, env);
    if (c) m.set(slug, c);
  }
  return m;
}

/** Files named `<slug>__<KEY>`; keys EMAIL and PASS (required), COMPANY, URL, HOST (optional). */
export function loadTenantCredsFromDir(
  dir: string,
  env: NodeJS.ProcessEnv,
): Map<string, TenantCreds> {
  const bySlug = new Map<string, Record<string, string>>();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return new Map();
  }
  for (const f of names) {
    const m = /^([a-z][a-z0-9-]{1,22})__([A-Z_]+)$/.exec(f);
    if (!m) continue;
    let v = '';
    try {
      v = readFileSync(join(dir, f), 'utf8').trim();
    } catch {
      continue;
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const rec = bySlug.get(m[1]!) ?? {};
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    rec[m[2]!] = v;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    bySlug.set(m[1]!, rec);
  }
  const out = new Map<string, TenantCreds>();
  for (const [slug, rec] of bySlug) {
    const c = build(slug, rec, env);
    if (c) out.set(slug, c);
  }
  return out;
}

export class TenantResolver {
  constructor(private readonly credsBySlug: Map<string, TenantCreds>) {}

  /** Downstream creds for a RESOLVED slug. Throws when unconfigured; never another tenant's. */
  credsFor(slug: string): TenantCreds {
    const c = this.credsBySlug.get(slug);
    if (!c) throw new Error(`Akaunting not configured for tenant '${slug}'`);
    if (c.slug !== slug)
      throw new Error(`tenant isolation violation: '${slug}' resolved to '${c.slug}'`);
    return c;
  }

  hasCreds(slug: string): boolean {
    return this.credsBySlug.has(slug);
  }

  get tenantCount(): number {
    return this.credsBySlug.size;
  }
}
