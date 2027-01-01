/**
 * Route 53 helpers with safety guards for mcp-aws.
 *
 * Safety:
 *   - Always refuse NS / SOA mutations
 *   - Refuse MX unless force=true
 *   - Refuse mail-authentication records unless force=true
 *   - Multi-value TXT replace requires expected_values matching the current set
 *   - Default allowlist for writes: A / AAAA / CNAME / TXT
 *   - If tenant has route53HostedZoneId pin, reject other zone ids
 */

import {
  type ChangeInfo,
  type HostedZone,
  type ResourceRecordSet,
  type RRType,
  r53ChangeResourceRecordSets,
  r53GetHostedZone,
  r53ListHostedZones,
  r53ListResourceRecordSets,
} from './aws.js';
import type { TenantCreds } from './tenants.js';

export const FORBIDDEN_WRITE_TYPES = new Set(['NS', 'SOA']);
export const DEFAULT_ALLOWED_WRITE_TYPES = new Set(['A', 'AAAA', 'CNAME', 'TXT']);
export const PROTECTED_UNLESS_FORCE = new Set(['MX']);

export class Route53SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Route53SafetyError';
  }
}

export function normalizeHostedZoneId(id: string): string {
  const t = id.trim();
  if (!t) return t;
  // Accept "/hostedzone/Z..." or bare "Z..."
  return t.replace(/^\/hostedzone\//i, '');
}

/**
 * Resolve the hosted zone id for a call.
 * - If caller supplies zone id and pin is set: must match pin.
 * - If caller omits zone id: use pin if present, else throw.
 */
export function resolveHostedZoneId(creds: TenantCreds, requested?: string | null): string {
  const pin = creds.route53HostedZoneId
    ? normalizeHostedZoneId(creds.route53HostedZoneId)
    : undefined;
  const req = requested ? normalizeHostedZoneId(requested) : '';

  if (req) {
    if (pin && req !== pin) {
      throw new Route53SafetyError(
        `Hosted zone '${req}' is not allowed for tenant '${creds.slug}' (pinned to '${pin}')`,
      );
    }
    return req;
  }

  if (pin) return pin;
  throw new Route53SafetyError(
    `hosted_zone_id is required (tenant '${creds.slug}' has no ROUTE53_HOSTED_ZONE_ID pin)`,
  );
}

export function assertWriteRecordType(type: string, opts: { force?: boolean } = {}): string {
  const t = (type ?? '').trim().toUpperCase();
  if (!t) throw new Route53SafetyError('record type is required');

  if (FORBIDDEN_WRITE_TYPES.has(t)) {
    throw new Route53SafetyError(`Refusing to mutate ${t} records (zone apex integrity)`);
  }

  if (PROTECTED_UNLESS_FORCE.has(t) && !opts.force) {
    throw new Route53SafetyError(
      `Refusing to mutate ${t} records unless force=true (mail protection)`,
    );
  }

  if (!DEFAULT_ALLOWED_WRITE_TYPES.has(t) && !(PROTECTED_UNLESS_FORCE.has(t) && opts.force)) {
    throw new Route53SafetyError(
      `Record type '${t}' is not in the default allowlist (A/AAAA/CNAME/TXT). ` +
        `MX requires force=true; NS/SOA are never allowed.`,
    );
  }

  return t;
}

function ensureFqdn(name: string): string {
  const n = name.trim();
  if (!n) throw new Route53SafetyError('record name is required');
  return n.endsWith('.') ? n : `${n}.`;
}

/** Marker for a decoded `\056` so a literal dot inside a label is not a separator. */
const ESCAPED_DOT = '\u0000';

function decodeRoute53OctalEscapes(name: string): string {
  return name.replace(/\\([0-7]{3})/g, (_match, oct: string) => {
    const code = Number.parseInt(oct, 8);
    if (code === 0o056) return ESCAPED_DOT;
    return String.fromCharCode(code);
  });
}

/**
 * Canonical Route 53 name for safety comparisons: trim, decode octal escapes,
 * lowercase, collapse repeated trailing dots, strip a leading dot, one trailing dot.
 */
export function canonicalRecordName(name: string): string {
  let n = (name ?? '').trim();
  if (!n) throw new Route53SafetyError('record name is required');
  n = decodeRoute53OctalEscapes(n).toLowerCase();
  n = n.replace(/^\.+/, '').replace(/\.+$/, '');
  if (!n) throw new Route53SafetyError('record name is required');
  return `${n}.`;
}

function dnsLabels(name: string): string[] {
  return canonicalRecordName(name).replace(/\.$/, '').split('.').filter(Boolean);
}

function isDmarcName(name: string): boolean {
  return dnsLabels(name)[0] === '_dmarc';
}

function hasDomainkeyLabel(name: string): boolean {
  return dnsLabels(name).includes('_domainkey');
}

function recordValues(record: ResourceRecordSet | null): string[] {
  return (record?.ResourceRecords ?? []).map((r) => String(r.Value ?? '').trim()).filter(Boolean);
}

function sameValues(left: string[], right: string[]): boolean {
  const a = left
    .map((v) => String(v).trim())
    .filter(Boolean)
    .sort();
  const b = right
    .map((v) => String(v).trim())
    .filter(Boolean)
    .sort();
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

type RequestCache = {
  zoneName?: string;
};

async function hostedZoneApex(
  creds: TenantCreds,
  zoneId: string,
  cache: RequestCache,
): Promise<string> {
  if (cache.zoneName) return cache.zoneName;
  const zone = await r53GetHostedZone(creds, zoneId);
  const name = (zone.Name ?? '').trim();
  if (!name) {
    throw new Route53SafetyError('hosted zone name is unavailable');
  }
  cache.zoneName = canonicalRecordName(name);
  return cache.zoneName;
}

async function assertMailAuthWrite(
  creds: TenantCreds,
  zoneId: string,
  name: string,
  type: string,
  force: boolean | undefined,
  cache: RequestCache,
): Promise<void> {
  if (force) return;
  const fqdn = canonicalRecordName(name);
  const t = type.toUpperCase();
  let mailAuth = isDmarcName(fqdn);
  if (!mailAuth && (t === 'TXT' || t === 'CNAME') && hasDomainkeyLabel(fqdn)) {
    mailAuth = true;
  }
  if (!mailAuth && t === 'TXT') {
    const apex = await hostedZoneApex(creds, zoneId, cache);
    mailAuth = fqdn === apex;
  }
  if (mailAuth) {
    throw new Route53SafetyError(
      `Refusing to mutate ${t} records unless force=true (mail protection)`,
    );
  }
}

async function assertTxtReplaceGuard(
  creds: TenantCreds,
  zoneId: string,
  name: string,
  type: string,
  expectedValues: string[] | undefined,
): Promise<void> {
  if (type !== 'TXT') return;
  const { record } = await getRecord(creds, { hostedZoneId: zoneId, name, type });
  const current = recordValues(record);
  if (expectedValues != null) {
    if (!sameValues(expectedValues, current)) {
      throw new Route53SafetyError('expected_values does not match the current TXT record set');
    }
    return;
  }
  if (current.length > 1) {
    throw new Route53SafetyError(
      'Refusing to replace a multi-value TXT set without expected_values; fetch with aws_route53_get_record first',
    );
  }
}

function buildRecordSet(opts: {
  name: string;
  type: string;
  ttl: number;
  values: string[];
}): ResourceRecordSet {
  const name = ensureFqdn(opts.name);
  const type = opts.type.toUpperCase() as RRType;
  const values = opts.values.map((v) => String(v).trim()).filter(Boolean);
  if (values.length === 0) {
    throw new Route53SafetyError('at least one record value is required');
  }
  return {
    Name: name,
    Type: type,
    TTL: opts.ttl,
    ResourceRecords: values.map((Value) => ({ Value })),
  };
}

export async function listHostedZones(creds: TenantCreds): Promise<HostedZone[]> {
  return r53ListHostedZones(creds);
}

export async function listResourceRecordSets(
  creds: TenantCreds,
  hostedZoneId?: string | null,
  opts: { startRecordName?: string; maxItems?: number } = {},
): Promise<{ hostedZoneId: string; records: ResourceRecordSet[] }> {
  const zoneId = resolveHostedZoneId(creds, hostedZoneId);
  const records = await r53ListResourceRecordSets(creds, zoneId, opts);
  return { hostedZoneId: zoneId, records };
}

export async function getRecord(
  creds: TenantCreds,
  opts: { hostedZoneId?: string | null; name: string; type: string },
): Promise<{ hostedZoneId: string; record: ResourceRecordSet | null }> {
  const zoneId = resolveHostedZoneId(creds, opts.hostedZoneId);
  const wantName = canonicalRecordName(opts.name);
  const wantType = (opts.type ?? '').trim().toUpperCase();
  if (!wantType) throw new Route53SafetyError('record type is required');

  // Start listing near the name for efficiency; filter exact match.
  const records = await r53ListResourceRecordSets(creds, zoneId, {
    startRecordName: wantName,
    startRecordType: wantType,
    maxItems: 100,
  });
  const match =
    records.find((r) => {
      try {
        return (
          canonicalRecordName(r.Name ?? '') === wantName &&
          (r.Type ?? '').toUpperCase() === wantType
        );
      } catch {
        return false;
      }
    }) ?? null;
  return { hostedZoneId: zoneId, record: match };
}

export type UpsertInput = {
  hostedZoneId?: string | null;
  name: string;
  type: string;
  ttl?: number;
  values: string[];
  expected_values?: string[];
  force?: boolean;
  comment?: string;
  /** When false, skip the change call (used by write gate tests / dry paths). Default true. */
  execute?: boolean;
};

export async function upsertRecord(
  creds: TenantCreds,
  input: UpsertInput,
): Promise<{ hostedZoneId: string; change?: ChangeInfo; record: ResourceRecordSet }> {
  const type = assertWriteRecordType(input.type, { force: input.force });
  const zoneId = resolveHostedZoneId(creds, input.hostedZoneId);
  const cache: RequestCache = {};
  await assertMailAuthWrite(creds, zoneId, input.name, type, input.force, cache);
  await assertTxtReplaceGuard(creds, zoneId, input.name, type, input.expected_values);
  const ttl = input.ttl != null && input.ttl > 0 ? input.ttl : 300;
  const record = buildRecordSet({
    name: input.name,
    type,
    ttl,
    values: input.values,
  });

  if (input.execute === false) {
    return { hostedZoneId: zoneId, record };
  }

  const change = await r53ChangeResourceRecordSets(
    creds,
    zoneId,
    'UPSERT',
    record,
    input.comment ?? `mcp-aws upsert ${type} ${record.Name}`,
  );
  return { hostedZoneId: zoneId, change, record };
}

export type DeleteInput = {
  hostedZoneId?: string | null;
  name: string;
  type: string;
  ttl?: number;
  values: string[];
  force?: boolean;
  comment?: string;
  execute?: boolean;
};

export async function deleteRecord(
  creds: TenantCreds,
  input: DeleteInput,
): Promise<{ hostedZoneId: string; change?: ChangeInfo; record: ResourceRecordSet }> {
  const type = assertWriteRecordType(input.type, { force: input.force });
  const zoneId = resolveHostedZoneId(creds, input.hostedZoneId);
  const cache: RequestCache = {};
  await assertMailAuthWrite(creds, zoneId, input.name, type, input.force, cache);
  if (!input.values?.length) {
    throw new Route53SafetyError('delete requires exact values[] to match the existing record set');
  }
  const ttl = input.ttl != null && input.ttl > 0 ? input.ttl : 300;
  const record = buildRecordSet({
    name: input.name,
    type,
    ttl,
    values: input.values,
  });

  if (input.execute === false) {
    return { hostedZoneId: zoneId, record };
  }

  const change = await r53ChangeResourceRecordSets(
    creds,
    zoneId,
    'DELETE',
    record,
    input.comment ?? `mcp-aws delete ${type} ${record.Name}`,
  );
  return { hostedZoneId: zoneId, change, record };
}
