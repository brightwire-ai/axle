/**
 * Query projection, compact opportunity audit formatting, and bounded valid-JSON
 * response serialization for crm_query_records.
 */
import type { TwentyPageInfo } from './twenty.js';

export const MAX_QUERY_RESPONSE_CHARS = 12000;

const OPPORTUNITY_CORE_FIELDS = new Set([
  'id',
  'name',
  'stage',
  'amount',
  'closeDate',
  'companyId',
  'pointOfContactId',
  'ownerId',
  'createdBy',
  'updatedAt',
]);

const OWNER_FIELD_RE = /(?:owner|assign|pointofcontact)/i;
const NEXT_STEP_FIELD_RE = /(?:next[_-]?step|next[_-]?action|follow[_-]?up)/i;
const CLOSE_DATE_FIELD_RE = /close.*date/i;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isPrimitive(val: unknown): boolean {
  return (
    val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
  );
}

/** True when a field value represents an expanded relation object or relation array. */
export function isRelationGraphValue(val: unknown): boolean {
  if (Array.isArray(val)) {
    return val.some((item) => item !== null && typeof item === 'object');
  }
  if (isPlainObject(val)) {
    return typeof val.id === 'string' && val.id.length > 0;
  }
  return false;
}

/** Extract a minimal scalar reference ({ id, name?, email? }) from an expanded relation record. */
export function summarizeCompactRef(val: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof val.id === 'string') out.id = val.id;

  if (typeof val.name === 'string' && val.name.trim()) {
    out.name = val.name.trim();
  } else if (isPlainObject(val.name)) {
    const first = typeof val.name.firstName === 'string' ? val.name.firstName.trim() : '';
    const last = typeof val.name.lastName === 'string' ? val.name.lastName.trim() : '';
    const full = `${first} ${last}`.trim();
    if (full) out.name = full;
  }

  if (typeof val.userEmail === 'string' && val.userEmail.trim()) {
    out.email = val.userEmail.trim();
  } else if (typeof val.email === 'string' && val.email.trim()) {
    out.email = val.email.trim();
  } else if (
    isPlainObject(val.emails) &&
    typeof val.emails.primaryEmail === 'string' &&
    val.emails.primaryEmail.trim()
  ) {
    out.email = val.emails.primaryEmail.trim();
  }

  return out;
}

/** Keep only scalar properties from a Twenty composite value (currency, fullName, actor, bodyV2). */
function stripCompositeToScalars(val: unknown): unknown {
  if (isPrimitive(val)) return val;
  if (Array.isArray(val)) {
    return val.filter((item) => isPrimitive(item));
  }
  if (!isPlainObject(val)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v === undefined) continue;
    if (isPrimitive(v)) {
      out[k] = v;
    } else if (Array.isArray(v) && v.every((item) => isPrimitive(item))) {
      out[k] = v;
    }
  }
  return out;
}

export function isOpportunityObject(object: string): boolean {
  const norm = object.trim().toLowerCase();
  return norm === 'opportunities' || norm === 'opportunity';
}

/**
 * Project a Twenty opportunity record down to audit fields (id, name, stage,
 * amount, closeDate, owner/assignee/pointOfContact, and dated next-step fields)
 * without expanded relation graphs.
 */
export function projectCompactOpportunity(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    const isCore = OPPORTUNITY_CORE_FIELDS.has(key);
    const isOwner = OWNER_FIELD_RE.test(key);
    const isNextStep = NEXT_STEP_FIELD_RE.test(key);
    const isCloseDate = CLOSE_DATE_FIELD_RE.test(key);
    if (!isCore && !isOwner && !isNextStep && !isCloseDate) continue;

    if (isPrimitive(value)) {
      out[key] = value;
      continue;
    }
    if (Array.isArray(value)) {
      if (value.every((item) => isPrimitive(item))) {
        out[key] = value;
      }
      continue;
    }
    if (isPlainObject(value)) {
      if (isRelationGraphValue(value)) {
        if (isOwner) {
          out[key] = summarizeCompactRef(value);
        }
        continue;
      }
      out[key] = stripCompositeToScalars(value);
    }
  }
  return out;
}

/** Strip relation graphs and noisy searchVector from any non-opportunity record. */
export function projectCompactGeneric(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || key === 'searchVector') continue;
    if (isRelationGraphValue(value)) continue;
    if (isPrimitive(value)) {
      out[key] = value;
    } else if (Array.isArray(value)) {
      if (value.every((item) => isPrimitive(item))) out[key] = value;
    } else if (isPlainObject(value)) {
      out[key] = stripCompositeToScalars(value);
    }
  }
  return out;
}

/** Project explicit top-level fields from a record (optionally stripping relation graphs when compact). */
export function projectFields(
  record: Record<string, unknown>,
  fields: readonly string[],
  compact: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of fields) {
    if (!(key in record)) continue;
    const value = record[key];
    if (value === undefined) continue;
    if (!compact) {
      out[key] = value;
      continue;
    }
    if (isRelationGraphValue(value)) {
      if (isPlainObject(value)) {
        out[key] = summarizeCompactRef(value);
      }
      continue;
    }
    out[key] = stripCompositeToScalars(value);
  }
  return out;
}

/** Apply fields and/or compact projection to a list of records. */
export function projectRecords(
  records: unknown[],
  object: string,
  opts: { fields?: readonly string[]; compact?: boolean },
): unknown[] {
  const compact = Boolean(opts.compact);
  const fields = opts.fields && opts.fields.length > 0 ? opts.fields : undefined;
  if (!compact && !fields) return records;

  return records.map((rec) => {
    if (!isPlainObject(rec)) return rec;
    if (fields) return projectFields(rec, fields, compact);
    return isOpportunityObject(object)
      ? projectCompactOpportunity(rec)
      : projectCompactGeneric(rec);
  });
}

export interface QueryResponseInput {
  records: unknown[];
  pageInfo: TwentyPageInfo | null;
  totalCount: number | null;
  limit: number;
  depth: number;
  compact: boolean;
  fields?: readonly string[];
  startingAfter?: string;
  endingBefore?: string;
  searchTruncated?: boolean;
  searchTruncatedReason?: string;
  maxChars?: number;
}

export interface QueryResponseEnvelope {
  records: unknown[];
  totalReturned: number;
  totalCount: number | null;
  hasMore: boolean;
  incomplete: boolean;
  clipped: boolean;
  nextCursor: string | null;
  pageInfo: TwentyPageInfo;
  depth: number;
  compact: boolean;
  fields?: readonly string[];
  droppedByClip?: number;
  hint?: string;
}

/**
 * Serialize a query page as guaranteed valid JSON within maxChars, carrying
 * explicit pagination and completeness metadata instead of silently slicing JSON.
 */
export function formatQueryResponse(input: QueryResponseInput): string {
  const maxChars = input.maxChars ?? MAX_QUERY_RESPONSE_CHARS;
  const {
    records,
    pageInfo,
    totalCount,
    limit,
    depth,
    compact,
    fields,
    startingAfter,
    endingBefore,
    searchTruncated,
    searchTruncatedReason,
  } = input;

  const upstreamHasNext =
    pageInfo !== null
      ? pageInfo.hasNextPage
      : totalCount !== null && !startingAfter && !endingBefore
        ? records.length < totalCount
        : records.length >= limit;

  const baseHasMore = Boolean(upstreamHasNext || searchTruncated);
  const baseNextCursor = upstreamHasNext && pageInfo?.endCursor ? pageInfo.endCursor : null;
  const baseIncomplete = Boolean(baseHasMore || (endingBefore && pageInfo?.hasPreviousPage));

  const buildEnvelope = (
    rows: unknown[],
    clipped: boolean,
    droppedByClip: number,
  ): QueryResponseEnvelope => {
    const hasMore = baseHasMore || clipped;
    const incomplete = baseIncomplete || clipped;
    const nextCursor = clipped ? null : baseNextCursor;
    const effectivePageInfo: TwentyPageInfo = pageInfo
      ? { ...pageInfo }
      : {
          hasNextPage: hasMore,
          hasPreviousPage: Boolean(startingAfter),
          startCursor: null,
          endCursor: nextCursor,
        };

    const env: QueryResponseEnvelope = {
      records: rows,
      totalReturned: rows.length,
      totalCount,
      hasMore,
      incomplete,
      clipped,
      nextCursor,
      pageInfo: effectivePageInfo,
      depth,
      compact,
    };
    if (fields && fields.length > 0) env.fields = fields;
    if (droppedByClip > 0) env.droppedByClip = droppedByClip;

    const hints: string[] = [];
    if (clipped) {
      hints.push(
        `Output clipped to fit ${maxChars}-char limit (${droppedByClip} of ${records.length} fetched records omitted). Re-run with depth=0, compact=true, fields=[...], or a smaller limit.`,
      );
    }
    if (searchTruncated && searchTruncatedReason) {
      hints.push(searchTruncatedReason);
    } else if (hasMore && !nextCursor && !clipped) {
      hints.push(
        'Page may be incomplete without a continuation cursor; narrow with filter or adjust limit.',
      );
    }
    if (hints.length > 0) env.hint = hints.join(' ');
    return env;
  };

  const fullEnvelope = buildEnvelope(records, false, 0);
  const pretty = JSON.stringify(fullEnvelope, null, 2);
  if (pretty.length <= maxChars) return pretty;

  const compactJson = JSON.stringify(fullEnvelope);
  if (compactJson.length <= maxChars) return compactJson;

  // Binary search the maximum prefix of complete records that fits inside maxChars.
  let lo = 1;
  let hi = records.length - 1;
  let bestSerialized = JSON.stringify(buildEnvelope([], true, records.length));

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = JSON.stringify(
      buildEnvelope(records.slice(0, mid), true, records.length - mid),
    );
    if (candidate.length <= maxChars) {
      bestSerialized = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return bestSerialized;
}
