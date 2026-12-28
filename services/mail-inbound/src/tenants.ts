/**
 * Per-tenant configuration for mail-inbound, read from a mounted directory at
 * request time (same shape as mcp-outlook `loadTenantCredsFromDir`):
 *
 *   <slug>__GATEWAY_HOOKS_TOKEN   bearer token for the tenant gateway hooks endpoint;
 *                                 its presence enables the tenant
 *   <slug>__ALLOWED_SENDERS       optional CSV of addresses or `@domain`
 *
 * Only the slug from the URL is ever looked up; a tenant without a token file
 * fails closed (406, Mailgun does not retry).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSenderList } from './config.js';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,22}$/;

export interface TenantConfig {
  slug: string;
  hooksToken: string;
  allowedSenders: string[] | null;
}

function readTrimmed(dir: string, name: string): string | null {
  try {
    return readFileSync(join(dir, name), 'utf8').trim();
  } catch {
    return null;
  }
}

export function loadTenant(dir: string, slug: string): TenantConfig | null {
  if (!SLUG_RE.test(slug)) return null;
  const token = readTrimmed(dir, `${slug}__GATEWAY_HOOKS_TOKEN`);
  if (!token) return null;
  const allow = readTrimmed(dir, `${slug}__ALLOWED_SENDERS`);
  return {
    slug,
    hooksToken: token,
    allowedSenders: allow === null ? null : parseSenderList(allow),
  };
}

/** Number of tenants with a non-empty token file (for /healthz). */
export function countTenants(dir: string): number {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let n = 0;
  for (const f of names) {
    const m = /^([a-z][a-z0-9-]{1,22})__GATEWAY_HOOKS_TOKEN$/.exec(f);
    if (!m) continue;
    const v = readTrimmed(dir, f);
    if (v) n++;
  }
  return n;
}
