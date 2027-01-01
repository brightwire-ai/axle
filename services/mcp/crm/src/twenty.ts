/**
 * Thin Twenty CRM REST client, bound to a single tenant's creds.
 *
 * Twenty exposes a REST API at `<apiUrl>/rest/<object>` and GraphQL at
 * `<apiUrl>/graphql`, both authenticated with `Authorization: Bearer <apiKey>`
 * (a workspace API key minted in Twenty Settings -> API & Webhooks).
 *
 * We use REST for predictable, typed-ish access. Every call is bound to ONE
 * tenant's creds (passed in by the resolver) — there is no ambient/default
 * endpoint.
 */
import type { TenantCreds } from './tenants.js';

const TIMEOUT_MS = 15000;
const MAX_SEARCH_SCAN_PAGES = 5;

/** CRM plural API names: people, companies, opportunities, or custom camelCase objects. */
const OBJECT_NAME_RE = /^[a-z][A-Za-z0-9]{0,62}$/;
const RECORD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Workspace administration objects. Writes stay on the CRM data plane. */
const SYSTEM_WRITE_OBJECTS: ReadonlySet<string> = new Set([
  'webhooks',
  'apiKeys',
  'workspaceMembers',
]);

/**
 * Trim and require a CRM plural API name. Throws before any network call.
 */
export function validateObjectName(object: string): string {
  if (typeof object !== 'string') {
    throw new Error(
      "Invalid object name: expected a CRM plural API name such as 'people', 'companies', or a camelCase custom object",
    );
  }
  const name = object.trim();
  if (!OBJECT_NAME_RE.test(name)) {
    throw new Error(
      "Invalid object name: expected a CRM plural API name such as 'people', 'companies', or a camelCase custom object",
    );
  }
  return name;
}

/** Require a record UUID. Throws before any network call. */
export function validateRecordId(id: string): string {
  if (typeof id !== 'string') {
    throw new Error('Invalid record id: expected a UUID');
  }
  const value = id.trim();
  if (!RECORD_ID_RE.test(value)) {
    throw new Error('Invalid record id: expected a UUID');
  }
  return value;
}

function refuseSystemWrite(object: string): void {
  if (SYSTEM_WRITE_OBJECTS.has(object)) {
    throw new Error(`Refusing write to system object '${object}'`);
  }
}

function pathHasDotSegment(path: string): boolean {
  for (const segment of path.split('/')) {
    if (!segment) continue;
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      /* keep the raw segment when it is not valid encoding */
    }
    if (segment === '.' || segment === '..' || decoded === '.' || decoded === '..') {
      return true;
    }
  }
  return false;
}

/**
 * Build a CRM REST URL and refuse anything that would leave the configured
 * base path plus `/rest/`, including `.` or `..` segments in the original path.
 */
export function crmRestUrl(apiUrl: string, path: string): URL {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('Invalid CRM REST path');
  }
  if (pathHasDotSegment(path)) {
    throw new Error('Invalid CRM REST path: dot segments are not allowed');
  }
  const restPath = path.startsWith('/') ? path : `/${path}`;
  const url = new URL(`${apiUrl}/rest${restPath}`);
  const base = new URL(apiUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const requiredPrefix = `${basePath}/rest/`;
  if (url.origin !== base.origin || !url.pathname.startsWith(requiredPrefix)) {
    throw new Error('Invalid CRM REST path: request must stay under /rest/');
  }
  return url;
}

export interface TwentyPageInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
}

export interface ListObjectsOptions {
  limit?: number;
  depth?: number;
  filter?: string;
  search?: string;
  orderBy?: string;
  startingAfter?: string;
  endingBefore?: string;
}

export interface ListObjectsPage {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; Twenty records are dynamic per workspace schema
  records: any[];
  pageInfo: TwentyPageInfo | null;
  totalCount: number | null;
  searchTruncated?: boolean;
  searchTruncatedReason?: string;
}

/** Validate and clamp Twenty REST relation depth into 0..2 (default 1 when omitted). */
export function normalizeDepth(depth?: number): number {
  if (depth === undefined || depth === null || !Number.isFinite(depth)) return 1;
  return Math.min(2, Math.max(0, Math.trunc(depth)));
}

/** Collect leaf string/number values from a record for case-insensitive text search (never object keys or booleans). */
function collectSearchableValues(
  value: unknown,
  out: string[],
  maxDepth: number,
  seen: Set<unknown>,
): void {
  if (value === null || value === undefined || maxDepth < 0) return;
  if (typeof value === 'string') {
    if (value) out.push(value.toLowerCase());
    return;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.push(String(value));
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSearchableValues(item, out, maxDepth - 1, seen);
    }
    return;
  }
  for (const v of Object.values(value as Record<string, unknown>)) {
    collectSearchableValues(v, out, maxDepth - 1, seen);
  }
}

/**
 * Case-insensitive token-AND match against a record's scalar values.
 * Every whitespace-separated term must appear in at least one string/number value.
 */
export function recordMatchesSearch(record: unknown, query: string): boolean {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (terms.length === 0) return true;
  const values: string[] = [];
  collectSearchableValues(record, values, 5, new Set());
  if (values.length === 0) return false;
  const haystack = values.join('\n');
  return terms.every((term) => haystack.includes(term));
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; Twenty responses are untyped JSON
function extractRecords(data: any): any[] {
  // Twenty wraps collections as { data: { <object>: [...] } } or { data: [...] }.
  const d = data?.data ?? data;
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object') {
    const firstArray = Object.values(d).find((v) => Array.isArray(v));
    if (Array.isArray(firstArray)) return firstArray;
  }
  return [];
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; Twenty responses are untyped JSON
function extractPageInfo(data: any): TwentyPageInfo | null {
  const raw = data?.pageInfo;
  if (!raw || typeof raw !== 'object') return null;
  return {
    hasNextPage: Boolean(raw.hasNextPage),
    hasPreviousPage: Boolean(raw.hasPreviousPage),
    startCursor: typeof raw.startCursor === 'string' && raw.startCursor ? raw.startCursor : null,
    endCursor: typeof raw.endCursor === 'string' && raw.endCursor ? raw.endCursor : null,
  };
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; Twenty responses are untyped JSON
function extractTotalCount(data: any): number | null {
  return typeof data?.totalCount === 'number' && Number.isFinite(data.totalCount)
    ? data.totalCount
    : null;
}

async function twentyFetch(
  creds: TenantCreds,
  path: string,
  init: RequestInit & { searchParams?: Record<string, string> } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const url = crmRestUrl(creds.apiUrl, path);
  for (const [k, v] of Object.entries(init.searchParams ?? {})) {
    if (v != null && v !== '') url.searchParams.set(k, v);
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    let attempt = 0;
    const maxAttempts = 3;
    while (true) {
      attempt++;
      const res = await fetch(url, {
        ...init,
        headers: {
          Authorization: `Bearer ${creds.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(init.headers ?? {}),
        },
        signal: ctrl.signal,
      });
      if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        const ra = parseInt(res.headers.get('retry-after') ?? '0', 10);
        const waitMs = ra > 0 ? ra * 1000 : Math.min(4000, 400 * 2 ** (attempt - 1));
        console.warn(
          `[${creds.slug}] Twenty ${res.status}, backoff ${waitMs}ms (attempt ${attempt})`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      const body = await res.text();
      if (!res.ok) {
        throw new Error(`Twenty HTTP ${res.status} (${creds.slug}): ${body.slice(0, 300)}`);
      }
      return body ? JSON.parse(body) : {};
    }
  } finally {
    clearTimeout(t);
  }
}

/**
 * List/filter/page a Twenty object collection, preserving Twenty REST pageInfo and totalCount.
 *
 * Note on `search`: Twenty REST collection endpoints (`/rest/<object>`) silently ignore
 * unknown query params such as `?search=`. Instead of forwarding `?search=` and returning
 * unrelated records on a miss, `search` is verified client-side over paged upstream reads
 * (composing with server-side `filter` and `orderBy`).
 */
export async function listObjectsPage(
  creds: TenantCreds,
  object: string,
  opts: ListObjectsOptions = {},
): Promise<ListObjectsPage> {
  const name = validateObjectName(object);
  const limit = opts.limit ?? 10;
  const depth = normalizeDepth(opts.depth);
  const search = opts.search?.trim() ?? '';
  const path = `/${encodeURIComponent(name)}`;

  const fetchOnePage = async (
    pageLimit: number,
    startingAfter?: string,
    endingBefore?: string,
  ): Promise<ListObjectsPage> => {
    const sp: Record<string, string> = {
      limit: String(pageLimit),
      depth: String(depth),
    };
    if (opts.filter) sp.filter = opts.filter;
    // Twenty REST order_by, e.g. `updatedAt[DescNullsLast]` (field[AscNullsFirst|AscNullsLast|DescNullsFirst|DescNullsLast]).
    if (opts.orderBy) sp.order_by = opts.orderBy;
    if (startingAfter) sp.starting_after = startingAfter;
    if (endingBefore) sp.ending_before = endingBefore;
    const data = await twentyFetch(creds, path, { method: 'GET', searchParams: sp });
    return {
      records: extractRecords(data),
      pageInfo: extractPageInfo(data),
      totalCount: extractTotalCount(data),
    };
  };

  if (!search) {
    return fetchOnePage(limit, opts.startingAfter, opts.endingBefore);
  }

  if (opts.endingBefore) {
    const page = await fetchOnePage(limit, undefined, opts.endingBefore);
    return {
      records: page.records.filter((r) => recordMatchesSearch(r, search)),
      pageInfo: page.pageInfo,
      totalCount: null,
    };
  }

  // Forward search: scan up to MAX_SEARCH_SCAN_PAGES upstream pages until we collect `limit`
  // matches or exhaust upstream pages.
  const scanLimit = Math.min(100, Math.max(limit, 50));
  // biome-ignore lint/suspicious/noExplicitAny: existing any; Twenty records are dynamic per workspace schema
  const matched: any[] = [];
  let cursor = opts.startingAfter;
  let lastPageInfo: TwentyPageInfo | null = null;
  let scannedPages = 0;

  while (scannedPages < MAX_SEARCH_SCAN_PAGES) {
    scannedPages++;
    const page = await fetchOnePage(scanLimit, cursor, undefined);
    lastPageInfo = page.pageInfo;
    for (const rec of page.records) {
      if (recordMatchesSearch(rec, search)) {
        matched.push(rec);
      }
    }

    if (matched.length > limit) {
      return {
        records: matched.slice(0, limit),
        pageInfo: lastPageInfo
          ? { ...lastPageInfo, hasNextPage: true, endCursor: null }
          : {
              hasNextPage: true,
              hasPreviousPage: Boolean(opts.startingAfter),
              startCursor: null,
              endCursor: null,
            },
        totalCount: null,
        searchTruncated: true,
        searchTruncatedReason:
          'More search matches found than limit within scanned pages; raise limit or narrow with filter.',
      };
    }

    if (matched.length === limit) {
      break;
    }

    if (!lastPageInfo?.hasNextPage || !lastPageInfo.endCursor || page.records.length === 0) {
      break;
    }

    if (lastPageInfo.endCursor === cursor) {
      return {
        records: matched,
        pageInfo: { ...lastPageInfo, hasNextPage: true, endCursor: null },
        totalCount: null,
        searchTruncated: true,
        searchTruncatedReason:
          'Upstream pagination cursor did not advance during search; narrow with filter.',
      };
    }

    cursor = lastPageInfo.endCursor;
  }

  const hitScanCap = scannedPages >= MAX_SEARCH_SCAN_PAGES && Boolean(lastPageInfo?.hasNextPage);
  return {
    records: matched,
    pageInfo: lastPageInfo,
    totalCount: null,
    ...(hitScanCap
      ? {
          searchTruncated: true,
          searchTruncatedReason:
            'Search reached the scan page cap before the end of the collection; pass nextCursor to continue or use filter for server-side filtering.',
        }
      : {}),
  };
}

/** List/search a Twenty object collection. depth defaults to 1 (0..2). */
export async function listObjects(
  creds: TenantCreds,
  object: string,
  opts: ListObjectsOptions = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const page = await listObjectsPage(creds, object, opts);
  return page.records;
}

/** Unwrap Twenty's `{ data: { <op><Object>: {...} } }` envelope to the record. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function unwrapRecord(data: any): any {
  const d = data?.data ?? data;
  if (d && typeof d === 'object' && !d.id) {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const inner = Object.values(d).find((v) => v && typeof v === 'object' && (v as any).id);
    if (inner) return inner;
  }
  return d;
}

/** Fetch one record by id. depth=1 pulls related records. */
export async function getObject(
  creds: TenantCreds,
  object: string,
  id: string,
  opts: { depth?: number } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const name = validateObjectName(object);
  const recordId = validateRecordId(id);
  const data = await twentyFetch(
    creds,
    `/${encodeURIComponent(name)}/${encodeURIComponent(recordId)}`,
    {
      method: 'GET',
      searchParams: { depth: String(normalizeDepth(opts.depth)) },
    },
  );
  return unwrapRecord(data);
}

/** Create a record in a Twenty object collection. */
export async function createObject(
  creds: TenantCreds,
  object: string,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const name = validateObjectName(object);
  refuseSystemWrite(name);
  const data = await twentyFetch(creds, `/${encodeURIComponent(name)}`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return unwrapRecord(data);
}

/** Partial-update a record by id (Twenty REST uses PATCH). */
export async function updateObject(
  creds: TenantCreds,
  object: string,
  id: string,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const name = validateObjectName(object);
  const recordId = validateRecordId(id);
  refuseSystemWrite(name);
  const data = await twentyFetch(
    creds,
    `/${encodeURIComponent(name)}/${encodeURIComponent(recordId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
  return unwrapRecord(data);
}

/** Delete a record by id. Returns the deleted id on success. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteObject(creds: TenantCreds, object: string, id: string): Promise<any> {
  const name = validateObjectName(object);
  const recordId = validateRecordId(id);
  refuseSystemWrite(name);
  const data = await twentyFetch(
    creds,
    `/${encodeURIComponent(name)}/${encodeURIComponent(recordId)}`,
    {
      method: 'DELETE',
    },
  );
  return unwrapRecord(data) ?? { id: recordId };
}

/**
 * Introspect the workspace schema: list object types + their fields.
 *
 * The data-plane API key does NOT authorize Twenty's metadata API
 * (`/rest/metadata/*` and GraphQL `/metadata` return FORBIDDEN). The OpenAPI
 * spec at `/open-api/core` IS authorized by the same key and carries the full
 * object + field surface, so we derive the schema from it. Returns a compact
 * [{ namePlural, fields:[{name,type}] }] with `batch/`, `duplicates`, `merge`,
 * etc. helper paths filtered out.
 */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function listObjectMetadata(creds: TenantCreds): Promise<any[]> {
  const url = new URL(`${creds.apiUrl}/open-api/core`);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${creds.apiKey}`, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    const body = await res.text();
    if (!res.ok)
      throw new Error(`Twenty open-api HTTP ${res.status} (${creds.slug}): ${body.slice(0, 300)}`);
    const spec = body ? JSON.parse(body) : {};
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const schemas: Record<string, any> = spec?.components?.schemas ?? {};
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const paths: Record<string, any> = spec?.paths ?? {};

    // Collection object paths look like "/companies", "/people" (no params, no
    // batch/duplicates/merge/groupBy or prefix/suffix restore helpers).
    const HELPERS = /(^batch\/|\/duplicates$|\/merge$|\/groupBy$|^restore\/|\/restore$|^open-api)/;
    const objectNames = Object.keys(paths)
      .map((p) => p.replace(/^\//, ''))
      .filter((p) => p && !p.includes('{') && !HELPERS.test(p));

    // Resolve a $ref string like "#/components/schemas/Company" to its schema name.
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const refName = (ref: any): string | undefined =>
      typeof ref === 'string' ? ref.split('/').pop() : undefined;

    // Map each collection path -> its base schema via the POST requestBody $ref
    // (authoritative; avoids guessing plural/singular). Falls back to the GET
    // response schema, then a name heuristic.
    function schemaForPath(namePlural: string): string | undefined {
      const op = paths[`/${namePlural}`] ?? {};
      // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
      const postRef = op?.post?.requestBody?.content?.['application/json']?.schema?.['$ref'];
      const fromPost = refName(postRef);
      if (fromPost && schemas[fromPost]) return fromPost;
      // GET list response often wraps items; try to find a *ForResponse base.
      const guess = Object.keys(schemas).find(
        (s) =>
          !/(ForUpdate|ForResponse)$/.test(s) &&
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          s.toLowerCase().replace(/y$/, 'ie') + 's' === namePlural.toLowerCase(),
      );
      return guess;
    }

    return objectNames.map((namePlural) => {
      const schemaName = schemaForPath(namePlural);
      const schema = schemaName ? schemas[schemaName] : undefined;
      const props = schema?.properties ?? {};
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const fields = Object.entries(props).map(([name, def]: [string, any]) => ({
        name,
        // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
        type: def?.type ?? refName(def?.['$ref']) ?? 'object',
      }));
      return { namePlural, nameSingular: schemaName ?? namePlural, fields };
    });
  } finally {
    clearTimeout(t);
  }
}

/** Liveness check against the tenant's Twenty (cheap call). */
export async function pingTenant(creds: TenantCreds): Promise<boolean> {
  try {
    await twentyFetch(creds, `/people`, { method: 'GET', searchParams: { limit: '1' } });
    return true;
  } catch {
    return false;
  }
}
