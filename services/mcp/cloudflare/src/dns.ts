/**
 * Cloudflare DNS helpers with safety guards for mcp-cloudflare.
 *
 * Safety:
 *   - Always refuse NS / SOA mutations
 *   - Refuse MX unless force=true
 *   - Safety rules apply to the record being changed, not only the caller-supplied type
 *   - Default allowlist for writes: A / AAAA / CNAME / TXT
 *   - If tenant has zoneId pin, reject other zone ids
 *   - zone_id, record_id, and the configured zone pin must be 32-character hex ids
 *   - Default proxied=false (DNS-only); do not force orange-cloud
 */

import {
  type CfDnsRecord,
  type CfZone,
  cfCreateDnsRecord,
  cfDeleteDnsRecord,
  cfGetDnsRecord,
  cfListDnsRecords,
  cfListZones,
  cfUpdateDnsRecord,
} from './cloudflare.js';
import type { TenantCreds } from './tenants.js';

export const FORBIDDEN_WRITE_TYPES = new Set(['NS', 'SOA']);
export const DEFAULT_ALLOWED_WRITE_TYPES = new Set(['A', 'AAAA', 'CNAME', 'TXT']);
export const PROTECTED_UNLESS_FORCE = new Set(['MX']);

export class DnsSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DnsSafetyError';
  }
}

export function normalizeZoneId(id: string): string {
  return (id ?? '').trim();
}

const CF_ID_RE = /^[0-9a-f]{32}$/;

/** Cloudflare zone and DNS record ids are 32 lowercase hex characters. */
export function assertCloudflareId(id: string, label: string): string {
  const v = normalizeZoneId(id);
  if (!CF_ID_RE.test(v)) {
    throw new DnsSafetyError(`${label} must be a 32-character lowercase hex id`);
  }
  return v;
}

/**
 * Resolve the zone id for a call.
 * - If caller supplies zone id and pin is set: must match pin.
 * - If caller omits zone id: use pin if present, else throw.
 */
export function resolveZoneId(creds: TenantCreds, requested?: string | null): string {
  const pin = creds.zoneId ? assertCloudflareId(creds.zoneId, 'zone pin') : undefined;
  const req = requested ? assertCloudflareId(requested, 'zone_id') : '';

  if (req) {
    if (pin && req !== pin) {
      throw new DnsSafetyError(
        `Zone '${req}' is not allowed for tenant '${creds.slug}' (pinned to '${pin}')`,
      );
    }
    return req;
  }

  if (pin) return pin;
  throw new DnsSafetyError(
    `zone_id is required (tenant '${creds.slug}' has no CLOUDFLARE_ZONE_ID pin)`,
  );
}

export function assertWriteRecordType(type: string, opts: { force?: boolean } = {}): string {
  const t = (type ?? '').trim().toUpperCase();
  if (!t) throw new DnsSafetyError('record type is required');

  if (FORBIDDEN_WRITE_TYPES.has(t)) {
    throw new DnsSafetyError(`Refusing to mutate ${t} records (zone apex integrity)`);
  }

  if (PROTECTED_UNLESS_FORCE.has(t) && !opts.force) {
    throw new DnsSafetyError(`Refusing to mutate ${t} records unless force=true (mail protection)`);
  }

  if (!DEFAULT_ALLOWED_WRITE_TYPES.has(t) && !(PROTECTED_UNLESS_FORCE.has(t) && opts.force)) {
    throw new DnsSafetyError(
      `Record type '${t}' is not in the default allowlist (A/AAAA/CNAME/TXT). ` +
        `MX requires force=true; NS/SOA are never allowed.`,
    );
  }

  return t;
}

function normalizeName(name: string): string {
  const n = (name ?? '').trim().toLowerCase();
  if (!n) throw new DnsSafetyError('record name is required');
  // CF accepts with or without trailing dot; normalize without trailing dot for match
  return n.endsWith('.') ? n.slice(0, -1) : n;
}

export async function listZones(creds: TenantCreds): Promise<CfZone[]> {
  return cfListZones(creds);
}

export async function listRecords(
  creds: TenantCreds,
  zoneId?: string | null,
  opts: { name?: string; type?: string; maxItems?: number } = {},
): Promise<{ zoneId: string; records: CfDnsRecord[] }> {
  const zid = resolveZoneId(creds, zoneId);
  const records = await cfListDnsRecords(creds, zid, {
    name: opts.name,
    type: opts.type,
    perPage: opts.maxItems && opts.maxItems > 0 ? Math.min(100, opts.maxItems) : 100,
  });
  const limited = opts.maxItems && opts.maxItems > 0 ? records.slice(0, opts.maxItems) : records;
  return { zoneId: zid, records: limited };
}

export async function getRecord(
  creds: TenantCreds,
  opts: {
    zoneId?: string | null;
    recordId?: string | null;
    name?: string;
    type?: string;
  },
): Promise<{ zoneId: string; record: CfDnsRecord | null }> {
  const zid = resolveZoneId(creds, opts.zoneId);

  if (opts.recordId) {
    const recordId = assertCloudflareId(opts.recordId, 'record_id');
    const record = await cfGetDnsRecord(creds, zid, recordId);
    return { zoneId: zid, record };
  }

  const name = opts.name ? normalizeName(opts.name) : '';
  const type = (opts.type ?? '').trim().toUpperCase();
  if (!name || !type) {
    throw new DnsSafetyError('get_record requires record_id OR (name + type)');
  }

  const records = await cfListDnsRecords(creds, zid, { name, type, perPage: 20 });
  const match =
    records.find((r) => normalizeName(r.name) === name && (r.type ?? '').toUpperCase() === type) ??
    null;
  return { zoneId: zid, record: match };
}

export type UpsertInput = {
  zoneId?: string | null;
  recordId?: string | null;
  name: string;
  type: string;
  content: string;
  ttl?: number;
  proxied?: boolean;
  force?: boolean;
  comment?: string;
  /** When false, skip CF call (unit tests). Default true. */
  execute?: boolean;
};

export async function upsertRecord(
  creds: TenantCreds,
  input: UpsertInput,
): Promise<{ zoneId: string; record: CfDnsRecord; action: 'create' | 'update' | 'plan' }> {
  const type = assertWriteRecordType(input.type, { force: input.force });
  const zid = resolveZoneId(creds, input.zoneId);
  const name = normalizeName(input.name);
  const content = String(input.content ?? '').trim();
  if (!content) throw new DnsSafetyError('content is required');

  const ttl = input.ttl != null && input.ttl > 0 ? input.ttl : 300;
  // v1: default DNS-only (proxied false). Explicit true allowed only if caller sets it.
  const proxied = input.proxied === true;

  const body = {
    type,
    name,
    content,
    ttl,
    proxied,
    ...(input.comment ? { comment: input.comment } : {}),
  };

  const requestedRecordId = input.recordId ? assertCloudflareId(input.recordId, 'record_id') : '';

  if (input.execute === false) {
    return {
      zoneId: zid,
      action: 'plan',
      record: {
        id: requestedRecordId || '(planned)',
        type,
        name,
        content,
        ttl,
        proxied,
      },
    };
  }

  let recordId = requestedRecordId;
  if (!recordId) {
    const existing = await cfListDnsRecords(creds, zid, { name, type, perPage: 20 });
    const matches = existing.filter(
      (r) => normalizeName(r.name) === name && (r.type ?? '').toUpperCase() === type,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (matches.length === 1) recordId = assertCloudflareId(matches[0]!.id, 'record_id');
    else if (matches.length > 1) {
      throw new DnsSafetyError(
        `Multiple ${type} records for ${name}; pass record_id to update a specific one`,
      );
    }
  }

  if (recordId) {
    let existing: CfDnsRecord;
    try {
      existing = await cfGetDnsRecord(creds, zid, recordId);
    } catch {
      throw new DnsSafetyError('Could not read the existing DNS record before update');
    }
    assertWriteRecordType(existing.type, { force: input.force });
    const record = await cfUpdateDnsRecord(creds, zid, recordId, body);
    return { zoneId: zid, record, action: 'update' };
  }

  const record = await cfCreateDnsRecord(creds, zid, body);
  return { zoneId: zid, record, action: 'create' };
}

export type DeleteInput = {
  zoneId?: string | null;
  recordId?: string | null;
  name?: string;
  type?: string;
  content?: string;
  force?: boolean;
  execute?: boolean;
};

export async function deleteRecord(
  creds: TenantCreds,
  input: DeleteInput,
): Promise<{ zoneId: string; recordId: string; record?: CfDnsRecord }> {
  const zid = resolveZoneId(creds, input.zoneId);
  let recordId = input.recordId ? assertCloudflareId(input.recordId, 'record_id') : '';
  let snapshot: CfDnsRecord | undefined;

  if (!recordId) {
    const name = input.name ? normalizeName(input.name) : '';
    if (!name || !(input.type ?? '').trim()) {
      throw new DnsSafetyError('delete requires record_id OR (name + type [+ content])');
    }
    const type = assertWriteRecordType(input.type ?? '', { force: input.force });
    const existing = await cfListDnsRecords(creds, zid, { name, type, perPage: 50 });
    let matches = existing.filter(
      (r) => normalizeName(r.name) === name && (r.type ?? '').toUpperCase() === type,
    );
    if (input.content != null && String(input.content).trim()) {
      const want = String(input.content).trim();
      matches = matches.filter((r) => (r.content ?? '').trim() === want);
    }
    if (matches.length === 0) {
      throw new DnsSafetyError(`No matching ${type} record for ${name} to delete`);
    }
    if (matches.length > 1) {
      throw new DnsSafetyError(
        `Multiple matching records; pass record_id or content to disambiguate`,
      );
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    recordId = assertCloudflareId(matches[0]!.id, 'record_id');
    snapshot = matches[0];
  }

  if (input.execute === false) {
    return { zoneId: zid, recordId, record: snapshot };
  }

  // Safety uses the record being changed. Ignore a caller-supplied type when deleting by id.
  if (!snapshot) {
    try {
      snapshot = await cfGetDnsRecord(creds, zid, recordId);
    } catch {
      throw new DnsSafetyError('Could not read the existing DNS record before delete');
    }
  }
  if (!snapshot) {
    throw new DnsSafetyError('Could not read the existing DNS record before delete');
  }
  assertWriteRecordType(snapshot.type, { force: input.force });

  await cfDeleteDnsRecord(creds, zid, recordId);
  return { zoneId: zid, recordId, record: snapshot };
}
