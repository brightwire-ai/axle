// Secret naming across clouds (plan unit A1, PRD D6).
//
// The Control API, the charts, the packs and the migration tools all speak one *logical* secret name:
//
//   tenant--<slug>--<KEY>            tenant-owned
//   int--<server>--<slug>--<KEY>     tenant integration credential for an MCP server
//   platform--<group>--<KEY>         platform component
//   admin--<KEY>                     break-glass, never reachable from the Control API
//
// On GCP the logical name is the Secret Manager name and tenancy is an IAM prefix condition. Azure Key Vault
// has no prefix-scoped RBAC and allows only [0-9a-zA-Z-] in a secret name, so on Azure the tenancy boundary is a
// vault per tenant (and one platform vault) and the name inside the vault drops the slug segment and writes the
// KEY with dashes. Slugs, servers and groups are lowercase with dashes and KEYs are uppercase with underscores,
// so the two forms convert both ways without loss; the exact logical name is also written to the secret's
// `axle-name` tag at every write.
//
// Vault names (24 chars max, globally unique): kv-<prefix>-platform, kv-<prefix>-admin,
// kv-<prefix>-t-<first 8 hex of sha1(slug)>; `prefix` is the Terraform `name_prefix` (3-6 lowercase alphanumerics).
// terraform/azure/modules/keyvault derives the same names.

import { createHash } from 'node:crypto';

export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
export const KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const PREFIX_RE = /^[a-z][a-z0-9]{2,5}$/;
export const KEY_VAULT_SECRET_NAME_RE = /^[0-9a-zA-Z-]{1,127}$/;
export const AXLE_NAME_TAG = 'axle-name';
/** The hub's own integration credentials (int--<server>--hub--<KEY>) live in the platform vault, slug kept. */
export const DEFAULT_HUB_SLUG = 'hub';

/** Parses a logical secret name; null when it matches no family. */
export function parseLogicalName(name) {
  const s = String(name || '');
  let m = /^tenant--([a-z][a-z0-9-]{1,30}[a-z0-9])--([A-Z][A-Z0-9_]{1,63})$/.exec(s);
  if (m) return { family: 'tenant', slug: m[1], key: m[2] };
  m = /^int--([a-z][a-z0-9-]{1,25})--([a-z][a-z0-9-]{1,30}[a-z0-9])--([A-Z][A-Z0-9_]{1,63})$/.exec(
    s,
  );
  if (m) return { family: 'int', server: m[1], slug: m[2], key: m[3] };
  m = /^platform--([a-z][a-z0-9-]{1,40})--([A-Z][A-Z0-9_]{1,63})$/.exec(s);
  if (m) return { family: 'platform', group: m[1], key: m[2] };
  m = /^admin--([A-Z][A-Z0-9_]{1,63})$/.exec(s);
  if (m) return { family: 'admin', key: m[1] };
  return null;
}

export function slugHash(slug) {
  if (!SLUG_RE.test(String(slug || '')))
    throw new Error(`invalid tenant slug ${JSON.stringify(slug)}`);
  return createHash('sha1').update(String(slug)).digest('hex').slice(0, 8);
}

export function platformVaultName(prefix) {
  checkPrefix(prefix);
  return `kv-${prefix}-platform`;
}

export function adminVaultName(prefix) {
  checkPrefix(prefix);
  return `kv-${prefix}-admin`;
}

export function tenantVaultName(prefix, slug) {
  checkPrefix(prefix);
  return `kv-${prefix}-t-${slugHash(slug)}`;
}

/** Vault name that holds a logical secret; admin names throw (the Control API never reaches that vault). */
export function vaultNameFor(logicalName, prefix, { hubSlug = DEFAULT_HUB_SLUG } = {}) {
  const p = parseLogicalName(logicalName);
  if (!p)
    throw new Error(`secret name ${JSON.stringify(logicalName)} is not a logical Axle secret name`);
  if (p.family === 'admin')
    throw new Error(`secret ${logicalName} lives in the break-glass vault and is not reachable`);
  if (p.family === 'platform') return platformVaultName(prefix);
  if (p.family === 'int' && p.slug === hubSlug) return platformVaultName(prefix);
  return tenantVaultName(prefix, p.slug);
}

/**
 * Key Vault secret name for a logical name: the tenant slug segment is dropped (tenancy is the vault) and KEY
 * underscores are written as dashes. The hub's own int-- credentials keep their slug: they live in the platform
 * vault next to platform-- names.
 */
export function keyVaultSecretName(logicalName, { hubSlug = DEFAULT_HUB_SLUG } = {}) {
  const p = parseLogicalName(logicalName);
  if (!p)
    throw new Error(`secret name ${JSON.stringify(logicalName)} is not a logical Axle secret name`);
  const key = p.key.replace(/_/g, '-');
  let out;
  if (p.family === 'tenant') out = `tenant--${key}`;
  else if (p.family === 'int')
    out = p.slug === hubSlug ? `int--${p.server}--${p.slug}--${key}` : `int--${p.server}--${key}`;
  else if (p.family === 'platform') out = `platform--${p.group}--${key}`;
  else out = `admin--${key}`;
  if (!KEY_VAULT_SECRET_NAME_RE.test(out)) throw new Error(`key vault name ${out} is out of range`);
  return out;
}

/**
 * Logical name from a Key Vault secret name plus the vault's tenant slug (null for the platform vault). The
 * inverse of keyVaultSecretName; a name that does not follow the scheme answers null (hand-made secrets).
 */
export function logicalNameFrom(kvName, slug = null, { hubSlug = DEFAULT_HUB_SLUG } = {}) {
  const s = String(kvName || '');
  let m = /^tenant--([A-Z][A-Z0-9-]{1,63})$/.exec(s);
  if (m) return slug ? `tenant--${slug}--${m[1].replace(/-/g, '_')}` : null;
  m = /^int--([a-z][a-z0-9-]{1,25})--([a-z][a-z0-9-]{1,30}[a-z0-9])--([A-Z][A-Z0-9-]{1,63})$/.exec(
    s,
  );
  if (m)
    return !slug && m[2] === hubSlug ? `int--${m[1]}--${m[2]}--${m[3].replace(/-/g, '_')}` : null;
  m = /^int--([a-z][a-z0-9-]{1,25})--([A-Z][A-Z0-9-]{1,63})$/.exec(s);
  if (m) return slug ? `int--${m[1]}--${slug}--${m[2].replace(/-/g, '_')}` : null;
  m = /^platform--([a-z][a-z0-9-]{1,40})--([A-Z][A-Z0-9-]{1,63})$/.exec(s);
  if (m) return slug ? null : `platform--${m[1]}--${m[2].replace(/-/g, '_')}`;
  return null;
}

function checkPrefix(prefix) {
  if (!PREFIX_RE.test(String(prefix || '')))
    throw new Error(
      `invalid key vault prefix ${JSON.stringify(prefix)} (3-6 lowercase alphanumerics, letter first)`,
    );
}
