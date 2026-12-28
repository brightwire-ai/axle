/**
 * Environment and file configuration for site-forms.
 *
 * Limits and trusted CIDRs are fixed at boot. The tenant catalog is re-read
 * from SITE_FORMS_CONFIG_FILE on each request so `enabled: false` takes effect
 * without a restart. `summary()` is the boot log: slug and form id only.
 */
import { readFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;
export const FORM_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const DEFAULT_MAX_PER_CLIENT_HOUR = 5;
export const DEFAULT_MAX_PER_FORM_HOUR = 30;
export const DEFAULT_MAX_BODY_BYTES = 8192;

export interface FormConfig {
  id: string;
  origins: string[];
  /** Empty means this form does not send mail (`mail: skipped`). */
  mailbox: string;
  store: 'twenty' | 'bucket';
  card: boolean;
}

export interface TenantConfig {
  slug: string;
  enabled: boolean;
  forms: FormConfig[];
}

export interface Catalog {
  tenants: TenantConfig[];
}

export interface Config {
  port: number;
  configFile: string;
  trustedCidrs: string[];
  maxPerClientHour: number;
  maxPerFormHour: number;
  maxBodyBytes: number;
}

interface FileDoc {
  trustedCidrs?: unknown;
  maxPerClientHour?: unknown;
  maxPerFormHour?: unknown;
  maxBodyBytes?: unknown;
  tenants?: unknown;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
  const raw = (env[name] ?? '').trim();
  if (!raw) return dflt;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.floor(n);
}

function intValue(raw: unknown, dflt: number, name: string): number {
  if (raw === undefined || raw === null || raw === '') return dflt;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.floor(n);
}

/** True when `cidr` is a network BlockList will accept. */
export function validCidr(cidr: string): boolean {
  const slash = cidr.lastIndexOf('/');
  if (slash <= 0) return false;
  const base = cidr.slice(0, slash);
  const bits = Number(cidr.slice(slash + 1));
  const family = isIP(base);
  if ((family !== 4 && family !== 6) || !Number.isInteger(bits)) return false;
  const max = family === 4 ? 32 : 128;
  if (bits < 0 || bits > max) return false;
  try {
    const bl = new BlockList();
    bl.addSubnet(base, bits, family === 4 ? 'ipv4' : 'ipv6');
    return true;
  } catch {
    return false;
  }
}

export function parseCidrList(csv: string | undefined): string[] {
  return (csv ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function assertCidrs(cidrs: string[]): void {
  for (const c of cidrs) {
    if (!validCidr(c)) throw new Error('trusted CIDR list contains an invalid entry');
  }
}

export function readFormsFile(file: string): { ok: true; doc: FileDoc } | { ok: false } {
  if (!file) return { ok: true, doc: {} };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
    return { ok: true, doc: parsed as FileDoc };
  } catch {
    return { ok: false };
  }
}

function asStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string');
}

/** Parse the tenant catalog. Invalid slugs and form ids are dropped, not thrown. */
export function parseCatalog(raw: unknown): Catalog {
  if (!Array.isArray(raw)) return { tenants: [] };
  const tenants: TenantConfig[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const slug = typeof rec.slug === 'string' ? rec.slug : '';
    if (!SLUG_RE.test(slug)) continue;
    const forms: FormConfig[] = [];
    if (Array.isArray(rec.forms)) {
      for (const form of rec.forms) {
        if (!form || typeof form !== 'object' || Array.isArray(form)) continue;
        const f = form as Record<string, unknown>;
        const id = typeof f.id === 'string' ? f.id : '';
        if (!FORM_ID_RE.test(id)) continue;
        const mailbox = typeof f.mailbox === 'string' ? f.mailbox.trim() : '';
        const store =
          f.store === 'twenty' || f.store === 'bucket' ? f.store : mailbox ? 'twenty' : 'bucket';
        forms.push({
          id,
          origins: asStringList(f.origins),
          mailbox,
          store,
          card: f.card === true,
        });
      }
    }
    tenants.push({ slug, enabled: rec.enabled !== false, forms });
  }
  return { tenants };
}

export function loadCatalog(file: string): { ok: true; catalog: Catalog } | { ok: false } {
  const read = readFormsFile(file);
  if (!read.ok) return { ok: false };
  return { ok: true, catalog: parseCatalog(read.doc.tenants) };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const configFile = (env.SITE_FORMS_CONFIG_FILE ?? '').trim();
  const read = readFormsFile(configFile);
  if (configFile && !read.ok)
    throw new Error('SITE_FORMS_CONFIG_FILE is set but could not be read');
  const doc = read.ok ? read.doc : {};

  const trustedCidrs =
    env.SITE_FORMS_TRUSTED_CIDRS !== undefined
      ? parseCidrList(env.SITE_FORMS_TRUSTED_CIDRS)
      : asStringList(doc.trustedCidrs);
  assertCidrs(trustedCidrs);

  const maxPerClientHour =
    env.SITE_FORMS_MAX_PER_CLIENT_HOUR !== undefined &&
    env.SITE_FORMS_MAX_PER_CLIENT_HOUR.trim() !== ''
      ? intEnv(env, 'SITE_FORMS_MAX_PER_CLIENT_HOUR', DEFAULT_MAX_PER_CLIENT_HOUR)
      : intValue(doc.maxPerClientHour, DEFAULT_MAX_PER_CLIENT_HOUR, 'maxPerClientHour');
  const maxPerFormHour =
    env.SITE_FORMS_MAX_PER_FORM_HOUR !== undefined && env.SITE_FORMS_MAX_PER_FORM_HOUR.trim() !== ''
      ? intEnv(env, 'SITE_FORMS_MAX_PER_FORM_HOUR', DEFAULT_MAX_PER_FORM_HOUR)
      : intValue(doc.maxPerFormHour, DEFAULT_MAX_PER_FORM_HOUR, 'maxPerFormHour');
  const maxBodyBytes =
    env.SITE_FORMS_MAX_BODY_BYTES !== undefined && env.SITE_FORMS_MAX_BODY_BYTES.trim() !== ''
      ? intEnv(env, 'SITE_FORMS_MAX_BODY_BYTES', DEFAULT_MAX_BODY_BYTES)
      : intValue(doc.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 'maxBodyBytes');

  return {
    port: intEnv(env, 'PORT', 8080),
    configFile,
    trustedCidrs,
    maxPerClientHour,
    maxPerFormHour,
    maxBodyBytes,
  };
}

/** Boot-log view. Form ids and slugs only: no mailbox, origin, or message. */
export function summary(c: Config, catalog: Catalog): Record<string, unknown> {
  return {
    port: c.port,
    configFileSet: c.configFile.length > 0,
    trustedCidrs: c.trustedCidrs.length,
    maxPerClientHour: c.maxPerClientHour,
    maxPerFormHour: c.maxPerFormHour,
    maxBodyBytes: c.maxBodyBytes,
    tenants: catalog.tenants.map((t) => ({
      slug: t.slug,
      enabled: t.enabled,
      forms: t.forms.map((f) => f.id),
    })),
  };
}
