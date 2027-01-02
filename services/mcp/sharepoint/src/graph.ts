/**
 * Microsoft Graph client for mcp-sharepoint (raw fetch — no @azure packages).
 *
 * Credentials always come from TenantCreds (resolved slug). Callers never
 * supply client secrets. Secrets are never logged or returned.
 * Response bodies are untrusted user data.
 *
 * Auth: client_credentials. Graph calls use https://graph.microsoft.com/.default.
 * A site-create status poll on this tenant's SharePoint host uses
 * https://{that-host}/.default and never sends the Graph token there.
 * Token cache: until exp - 60s (isolated by tenant, application, credential and scope).
 */
import { createHash } from 'node:crypto';
import { actorAccess, enforceActorSite, siteMatches } from './actor-access.js';
import { googleAssertion } from './federation.js';
import { SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';
import { assertOoxmlMagicIfNeeded, defaultContentTypeForName } from './upload.js';

export { SafetyError } from './policy.js';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';
const TOKEN_SKEW_MS = 60_000;
/** One DNS label plus .sharepoint.com. The admin center is {label}-admin.sharepoint.com. */
const SHAREPOINT_TENANT_HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.sharepoint\.com$/;
const PROVISION_STATUS_HOPS = 3;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function isGuid(value: string): boolean {
  return GUID_RE.test(value.trim());
}

/** A path segment the WHATWG URL parser treats as . or .. (also %2e forms). */
function isDotSegment(seg: string): boolean {
  let d = seg;
  try {
    d = decodeURIComponent(seg);
  } catch {
    d = seg;
  }
  return d === '.' || d === '..';
}

const USER_BIND = (id: string) => `https://graph.microsoft.com/v1.0/users/${id}`;

type CachedToken = { accessToken: string; expiresAtMs: number };

const tokenCache = new Map<string, CachedToken>();

function cacheKey(creds: TenantCreds, scope: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        creds.slug,
        creds.tenantId,
        creds.clientId,
        creds.clientSecret,
        creds.federatedGsaEmail,
        scope,
      ]),
    )
    .digest('hex');
}

/** Graph, or https://{one-label}.sharepoint.com/.default (the admin host's label ends in -admin). */
function assertAppTokenScope(scope: string): void {
  if (scope === GRAPH_SCOPE) return;
  let url: URL;
  try {
    url = new URL(scope);
  } catch {
    throw new SafetyError('refusing a token scope that is not Graph or a SharePoint host');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    url.pathname !== '/.default'
  ) {
    throw new SafetyError('refusing a token scope that is not Graph or a SharePoint host');
  }
  if (!SHAREPOINT_TENANT_HOST.test(url.hostname.toLowerCase())) {
    throw new SafetyError('refusing a token scope that is not Graph or a SharePoint host');
  }
}

/** Clear token cache (tests). */
export function clearTokenCache(): void {
  tokenCache.clear();
}

/**
 * Obtain an app-only access token via client_credentials.
 * Cached until exp-60s.
 */
export async function getAppToken(
  creds: TenantCreds,
  scope: string = GRAPH_SCOPE,
): Promise<string> {
  assertAppTokenScope(scope);
  const key = cacheKey(creds, scope);
  const now = Date.now();
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAtMs - TOKEN_SKEW_MS > now) {
    return hit.accessToken;
  }

  const url = `https://login.microsoftonline.com/${encodeURIComponent(creds.tenantId)}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    client_id: creds.clientId,
    scope,
    grant_type: 'client_credentials',
  });

  if (creds.federatedGsaEmail) {
    if (creds.clientSecret) throw new Error('Ambiguous SharePoint authentication');
    body.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    body.set('client_assertion', await googleAssertion(creds.federatedGsaEmail));
  } else {
    if (!creds.clientSecret) throw new Error('Missing SharePoint authentication');
    body.set('client_secret', creds.clientSecret);
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });

  const audience = scope === GRAPH_SCOPE ? 'Graph' : 'SharePoint';
  if (!res.ok) {
    // Provider error bodies may echo credentials/assertions. Never expose them.
    throw new Error(`${audience} token request failed HTTP ${res.status}`);
  }

  let json: { access_token?: string; expires_in?: number };
  try {
    json = await res.json();
  } catch {
    throw new Error(`${audience} token response is malformed`);
  }
  if (!json || typeof json.access_token !== 'string' || !json.access_token) {
    throw new Error(`${audience} token response missing access_token`);
  }
  const expiresInSec =
    typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600;
  tokenCache.set(key, {
    accessToken: json.access_token,
    expiresAtMs: now + expiresInSec * 1000,
  });
  return json.access_token;
}

export type GraphFetchInit = RequestInit & {
  /** Max 429 retries (default 3). */
  maxRetries?: number;
};

/**
 * Authenticated Graph fetch with 429 Retry-After (max 3 by default).
 * `path` is relative to /v1.0 (e.g. "/sites?search=*") or absolute graph URL.
 */
export async function graphFetch(
  creds: TenantCreds,
  path: string,
  init: GraphFetchInit = {},
): Promise<Response> {
  const maxRetries = init.maxRetries ?? 3;
  const { maxRetries: _drop, ...reqInit } = init;
  const absolute = path.startsWith('http://') || path.startsWith('https://');
  // fetch resolves . and .. segments before sending, so one in a built path would leave the
  // resource that was checked; ids are encoded, but encodeURIComponent keeps "..".
  if (!absolute && (path.split(/[?#]/, 1)[0] ?? '').split(/[\\/]/).some(isDotSegment)) {
    throw new SafetyError('refusing a Graph path with a . or .. segment; no Graph call was made');
  }
  const url = absolute ? path : `${GRAPH_BASE}${path.startsWith('/') ? path : `/${path}`}`;

  let attempt = 0;
  while (true) {
    const token = await getAppToken(creds);
    const headers = new Headers(reqInit.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');

    const res = await fetch(url, { ...reqInit, headers });

    if (res.status !== 429 || attempt >= maxRetries) {
      return res;
    }

    const ra = res.headers.get('Retry-After');
    let delayMs = 1000 * (attempt + 1);
    if (ra) {
      const sec = parseInt(ra, 10);
      if (!Number.isNaN(sec) && sec >= 0) {
        delayMs = sec * 1000;
      } else {
        const when = Date.parse(ra);
        if (!Number.isNaN(when)) delayMs = Math.max(0, when - Date.now());
      }
    }
    // Cap sleep to 30s per attempt to avoid hanging forever in unit/dev.
    delayMs = Math.min(delayMs, 30_000);
    await new Promise((r) => setTimeout(r, delayMs));
    attempt += 1;
  }
}

export async function graphJson<T>(
  creds: TenantCreds,
  path: string,
  init?: GraphFetchInit,
): Promise<T> {
  const res = await graphFetch(creds, path, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(
      `Graph ${init?.method ?? 'GET'} ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`,
    );
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// ─── Allowlist ───────────────────────────────────────────────────────────────

/**
 * If allowlist is empty, allow. Else require match by:
 *   - exact site id, or
 *   - host+path against webUrl (entry like hostname:/sites/path), on whole path segments:
 *     the site is the entry or sits under it (subsites), so /sites/pilot never allows
 *     /sites/pilot2 or /sites/pilotarchive
 */
/**
 * True when hostPath is the entry or below it. An entry naming a host (first segment has a
 * dot) is anchored at the start, so it never matches a crafted path on another host; only a
 * host-less entry (sites/x or /sites/x) matches whole segments anywhere in the path.
 */
function underAllowEntry(hostPath: string, needle: string): boolean {
  if (hostPath === needle || hostPath.startsWith(`${needle}/`)) return true;
  if (/^[^/]*\./.test(needle)) return false;
  const n = needle.replace(/^\/+/, '');
  if (!n) return false;
  return hostPath.endsWith(`/${n}`) || hostPath.includes(`/${n}/`);
}

/** Normalize allowlist entry for comparison (hostname:/path → hostname/path). */
export function normalizeAllowEntry(entry: string): string {
  return entry
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^([^/]+):(\/)/, '$1$2') // hostname:/sites/... → hostname/sites/...
    .toLowerCase()
    .replace(/\/+$/, '');
}

export function assertSiteAllowed(
  creds: TenantCreds,
  site: { id?: string | null; webUrl?: string | null } | string,
): void {
  const allow = creds.siteAllowlist ?? [];
  if (allow.length === 0) return;

  const siteId = typeof site === 'string' ? site : (site.id ?? '');
  const webUrl = typeof site === 'string' ? '' : (site.webUrl ?? '');

  let hostPath = '';
  if (webUrl) {
    try {
      const u = new URL(webUrl);
      hostPath = `${u.hostname}${u.pathname}`.toLowerCase().replace(/\/+$/, '');
    } catch {
      hostPath = webUrl.toLowerCase();
    }
  }

  for (const entry of allow) {
    const raw = entry.trim();
    if (!raw) continue;
    // Exact site id match (preserve original case-sensitive Graph ids)
    if (siteId && raw === siteId) return;

    const needle = normalizeAllowEntry(raw);
    if (!needle) continue;

    // Allowlist entry is a host+path the site must equal or sit under (whole segments;
    // a plain substring let /sites/pilot allow /sites/pilotarchive).
    if (hostPath && underAllowEntry(hostPath, needle)) return;
    // Bare id compared case-insensitively after normalize
    if (siteId && siteId.toLowerCase() === needle) return;
  }

  throw new SafetyError(
    `Site not on allowlist for tenant '${creds.slug}'` +
      (siteId ? ` (site id=${siteId})` : '') +
      (webUrl ? ` (webUrl=${webUrl})` : ''),
  );
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname : '';
  } catch {
    return '';
  }
}

/** assertSiteAllowed as a boolean (list filter, create_site's allowlist note); true without an allowlist. */
export function siteAllowed(
  creds: TenantCreds,
  site: { id?: string | null; webUrl?: string | null } | string,
): boolean {
  try {
    assertSiteAllowed(creds, site);
    return true;
  } catch (e) {
    if (e instanceof SafetyError) return false;
    throw e;
  }
}

// ─── Graph resource helpers ──────────────────────────────────────────────────

export type GraphSite = {
  id?: string;
  name?: string;
  displayName?: string;
  webUrl?: string;
  siteCollection?: { hostname?: string };
};

export type GraphDrive = {
  id?: string;
  name?: string;
  driveType?: string;
  webUrl?: string;
  /** Only returned when $select-ed (drive owner lookup, assertDriveAllowed). */
  sharePointIds?: { siteId?: string; siteUrl?: string; webId?: string };
  owner?: { user?: { id?: string; displayName?: string } };
};

export type GraphDriveItem = {
  id?: string;
  name?: string;
  size?: number;
  webUrl?: string;
  file?: { mimeType?: string };
  folder?: { childCount?: number };
  parentReference?: { driveId?: string; id?: string; path?: string; siteId?: string };
  createdDateTime?: string;
  lastModifiedDateTime?: string;
};

type ODataList<T> = { value?: T[]; '@odata.nextLink'?: string };

/** Most items a list tool reads across @odata.nextLink pages (keeps tool output readable). */
export const MAX_LIST_ITEMS = 500;

/** A Graph collection read across pages; truncated = Graph has more than `items` holds. */
export type GraphList<T> = { items: T[]; truncated: boolean };

/**
 * GET a Graph collection and follow @odata.nextLink up to maxItems, so a folder or search with
 * more than one page (200 children by default) is not silently cut short. Only links on the
 * Graph v1.0 base are followed (the app token never goes elsewhere); any other link stops the
 * walk and the list is reported truncated.
 */
async function graphList<T>(
  creds: TenantCreds,
  path: string,
  maxItems = MAX_LIST_ITEMS,
): Promise<GraphList<T>> {
  const items: T[] = [];
  let next: string | undefined = path;
  while (next) {
    const data: ODataList<T> = await graphJson<ODataList<T>>(creds, next);
    items.push(...(data.value ?? []));
    next = data['@odata.nextLink'];
    if (items.length >= maxItems)
      return { items: items.slice(0, maxItems), truncated: items.length > maxItems || !!next };
    if (next && !next.startsWith(`${GRAPH_BASE}/`)) return { items, truncated: true };
  }
  return { items, truncated: false };
}

export async function listSites(creds: TenantCreds, search = '*'): Promise<GraphList<GraphSite>> {
  // Sites.Selected cannot call the tenant-wide /sites?search endpoint. Resolve
  // the enrolled roots directly; never broaden consent to make discovery work.
  let sites: GraphSite[];
  let truncated = false;
  if (creds.federatedGsaEmail) {
    if (!creds.siteAllowlist.length)
      throw new SafetyError('Federated document readers require explicit site roots');
    sites = [];
    for (const root of [...new Set(creds.siteAllowlist)].slice(0, MAX_LIST_ITEMS)) {
      sites.push(await graphJson<GraphSite>(creds, resolveSiteGraphPath(root)));
    }
    truncated = creds.siteAllowlist.length > MAX_LIST_ITEMS;
    sites = [...new Map(sites.map((s) => [s.id, s])).values()];
    const needle = search.trim().toLowerCase();
    if (needle && needle !== '*')
      sites = sites.filter((s) =>
        [s.name, s.displayName, s.webUrl].some((v) => v?.toLowerCase().includes(needle)),
      );
  } else {
    const q = encodeURIComponent(search || '*');
    ({ items: sites, truncated } = await graphList<GraphSite>(creds, `/sites?search=${q}`));
  }
  let items = sites;
  if ((creds.siteAllowlist ?? []).length > 0) items = items.filter((s) => siteAllowed(creds, s));
  const access = await actorAccess(creds);
  if (access?.index)
    items = items.filter(
      (s) => !/-my\.sharepoint\.com$/i.test(s.siteCollection?.hostname ?? hostOf(s.webUrl)),
    );
  else if (access && !access.admin) items = items.filter((s) => siteMatches(access.sites, s));
  return { items, truncated };
}

/**
 * Resolve a site by Graph site id, or by path form `hostname:/sites/path`
 * / `https://hostname/sites/path` (Graph GET /sites/{hostname}:/{path}).
 */
export function resolveSiteGraphPath(siteIdOrPath: string): string {
  const raw = (siteIdOrPath ?? '').trim();
  if (!raw) throw new SafetyError('site_id is required');

  // Path form: hostname:/sites/... or https://hostname/sites/...
  let host = '';
  let pathPart = '';

  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      host = u.hostname;
      pathPart = u.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    } catch {
      throw new SafetyError(`invalid site URL '${raw}'`);
    }
  } else if (raw.includes(':/')) {
    // hostname:/sites/foo
    const idx = raw.indexOf(':/');
    host = raw.slice(0, idx).trim();
    pathPart = raw
      .slice(idx + 2)
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
  } else if (raw.includes('.sharepoint.com/') || /^[^/]+\/sites\//i.test(raw)) {
    // hostname/sites/foo (no scheme)
    const slash = raw.indexOf('/');
    host = raw.slice(0, slash).trim();
    pathPart = raw
      .slice(slash + 1)
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
  }

  if (host && pathPart) {
    // Graph: /sites/{hostname}:/{server-relative-path}
    // Do not over-encode colon path — encode host + path segments carefully.
    const segs = pathPart.split('/').filter(Boolean);
    // encodeURIComponent keeps "..", and fetch would resolve it out of /sites/ (any Graph GET).
    if ([host, ...segs].some(isDotSegment)) {
      throw new SafetyError('site path must not contain . or .. segments');
    }
    const encHost = encodeURIComponent(host);
    const encPath = segs.map((s) => encodeURIComponent(s)).join('/');
    return `/sites/${encHost}:/${encPath}`;
  }

  if (isDotSegment(raw)) throw new SafetyError('site_id must not be . or ..');
  // Composite Graph site ids contain commas — encodeURIComponent is correct.
  return `/sites/${encodeURIComponent(raw)}`;
}

export async function getSite(creds: TenantCreds, siteIdOrPath: string): Promise<GraphSite> {
  const path = resolveSiteGraphPath(siteIdOrPath);
  const site = await graphJson<GraphSite>(creds, path);
  assertSiteAllowed(creds, site);
  await enforceActorSite(creds, site);
  return site;
}

// ─── Drive → site binding ────────────────────────────────────────────────────

/**
 * Drive/item tools take site_id AND drive_id, but Graph addresses items by drive alone
 * (/drives/{d}/...), so an allowed site_id proves nothing about drive_id. When the tenant
 * has a site allowlist, every drive/item call also resolves the drive's OWNING site
 * (GET /drives/{d}?$select=id,driveType,webUrl,sharePointIds) and runs assertSiteAllowed on
 * it before any item call. OneDrive (personal) drives live on <host>-my.sharepoint.com
 * /personal/<user> sites, which no team-site entry matches, so they are refused unless an
 * entry names that personal site (or the -my host). With no allowlist every site the app
 * can see is allowed (unchanged) and no lookup is made.
 *
 * Cached per TenantCreds object: credsFor() builds a fresh one for every tool call, so the
 * cache lives exactly one request (download = get + content, copy polls) and never serves
 * another request or tenant.
 */
const driveOwnerCache = new WeakMap<TenantCreds, Map<string, GraphDrive>>();

/** OneDrive for Business / consumer drive, or any drive on a personal (-my) site. */
export function isPersonalDrive(drive: GraphDrive): boolean {
  const type = (drive.driveType ?? '').toLowerCase();
  if (type === 'business' || type === 'personal') return true;
  try {
    const u = new URL(drive.sharePointIds?.siteUrl || drive.webUrl || '');
    return /-my\.sharepoint\./i.test(u.hostname) || /^\/personal\//i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * The site that owns a drive, shaped for assertSiteAllowed: composite Graph site id
 * (`hostname,siteCollectionId,webId`, the form sharepoint_list_sites prints) plus the site
 * URL. Falls back to the drive webUrl (a library URL always sits under its site URL).
 * Null when Graph returned neither (the caller fails closed).
 */
export function driveOwningSite(drive: GraphDrive): { id: string; webUrl: string } | null {
  const ids = drive.sharePointIds ?? {};
  const siteUrl = (ids.siteUrl ?? '').trim();
  let host = '';
  try {
    host = siteUrl ? new URL(siteUrl).hostname : '';
  } catch {
    host = '';
  }
  const id = host && ids.siteId && ids.webId ? `${host},${ids.siteId},${ids.webId}` : '';
  const webUrl = siteUrl || (drive.webUrl ?? '').trim();
  if (!id && !webUrl) return null;
  return { id, webUrl };
}

/**
 * The drive Graph returns for one id, cached on this request's creds object (see assertDriveAllowed).
 * Always asks for webUrl so a library allowlist can match the document library, not only the site.
 */
export async function loadDrive(creds: TenantCreds, driveId: string): Promise<GraphDrive> {
  const id = (driveId ?? '').trim();
  if (!id) throw new SafetyError('drive_id is required');
  let cache = driveOwnerCache.get(creds);
  if (!cache) {
    cache = new Map();
    driveOwnerCache.set(creds, cache);
  }
  let drive = cache.get(id);
  if (!drive) {
    const aclOn = creds.actorAcl?.enabled === true;
    const select = aclOn
      ? 'id,driveType,webUrl,sharePointIds,owner'
      : 'id,driveType,webUrl,sharePointIds';
    drive = await graphJson<GraphDrive>(
      creds,
      `/drives/${encodeURIComponent(id)}?$select=${select}`,
    );
    cache.set(id, drive);
  }
  return drive;
}

/** Refuse a drive whose owning site is not on the tenant's allowlist (no-op without one). */
export async function assertDriveAllowed(creds: TenantCreds, driveId: string): Promise<void> {
  const aclOn = creds.actorAcl?.enabled === true;
  if ((creds.siteAllowlist ?? []).length === 0 && !aclOn) return;
  const id = (driveId ?? '').trim();
  if (!id) throw new SafetyError('drive_id is required');

  const drive = await loadDrive(creds, id);

  const site = driveOwningSite(drive);
  if (!site && (creds.siteAllowlist ?? []).length > 0) {
    throw new SafetyError(
      `Cannot resolve the site that owns drive ${id} for tenant '${creds.slug}'; refusing because a site allowlist is set`,
    );
  }
  if ((creds.siteAllowlist ?? []).length > 0 && site) {
    try {
      assertSiteAllowed(creds, site);
    } catch (e) {
      if (!(e instanceof SafetyError)) throw e;
      const kind = isPersonalDrive(drive) ? 'OneDrive (personal) drive' : 'Drive';
      throw new SafetyError(
        `${kind} ${id} belongs to a site that is not on the allowlist for tenant '${creds.slug}'; refusing without touching it. ` +
          'Use sharepoint_list_drives on an allowed site; OneDrive drives are refused unless the personal site is allowlisted.',
      );
    }
  }
  if (aclOn) {
    if (!site) {
      throw new SafetyError(
        `Cannot resolve the site that owns drive ${id}; refusing while team membership checks are on`,
      );
    }
    await enforceActorSite(creds, site, drive);
  }
}

/** Allowlist gate for drive/item tools: site_id must be allowed AND drive_id must belong to an allowed site. */
export async function gateDrive(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
): Promise<void> {
  await getSite(creds, siteId);
  await assertDriveAllowed(creds, driveId);
}

export async function listDrives(
  creds: TenantCreds,
  siteId: string,
): Promise<GraphList<GraphDrive>> {
  const site = await getSite(creds, siteId); // allowlist gate
  // List the drives of the site that was checked (its Graph id; a path-form site_id is resolved).
  return graphList<GraphDrive>(creds, `/sites/${encodeURIComponent(site.id || siteId)}/drives`);
}

export async function listChildren(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId?: string | null,
): Promise<GraphList<GraphDriveItem>> {
  await gateDrive(creds, siteId, driveId);
  const path = itemId
    ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/children`
    : `/drives/${encodeURIComponent(driveId)}/root/children`;
  return graphList<GraphDriveItem>(creds, path);
}

export async function getItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
): Promise<GraphDriveItem> {
  await gateDrive(creds, siteId, driveId);
  return graphJson<GraphDriveItem>(
    creds,
    `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}`,
  );
}

export async function searchSite(
  creds: TenantCreds,
  siteId: string,
  query: string,
): Promise<GraphList<GraphDriveItem>> {
  const site = await getSite(creds, siteId);
  const q = (query ?? '').trim();
  if (!q) throw new SafetyError('search query is required');
  // GET /sites/{id}/drive/root/search(q='...') on the site that was checked (its default drive).
  // The query is ONE encoded segment: raw, a "/.." walked out of the site to any Graph GET and
  // "#" / "?" / "%" cut or broke the URL. OData doubles single quotes inside the literal.
  const path = `/sites/${encodeURIComponent(site.id || siteId)}/drive/root/search(q='${encodeURIComponent(q.replace(/'/g, "''"))}')`;
  return graphList<GraphDriveItem>(creds, path);
}

export type DownloadResult = {
  buffer: ArrayBuffer;
  contentType: string;
  size: number;
};

export async function downloadItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  maxBytes: number,
): Promise<DownloadResult> {
  await gateDrive(creds, siteId, driveId);
  const meta = await getItem(creds, siteId, driveId, itemId);
  if (meta.folder) {
    throw new SafetyError('Cannot download a folder; use sharepoint_list_folder');
  }
  if (typeof meta.size === 'number' && meta.size > maxBytes) {
    throw new SafetyError(`File size ${meta.size} exceeds MAX_DOWNLOAD_BYTES (${maxBytes})`);
  }

  const res = await graphFetch(
    creds,
    `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`,
    { redirect: 'follow' },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Graph download → HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new SafetyError(
      `Downloaded size ${buf.byteLength} exceeds MAX_DOWNLOAD_BYTES (${maxBytes})`,
    );
  }
  return { buffer: buf, contentType, size: buf.byteLength };
}

export type ArchiveSource = {
  name: string;
  size: number;
  /** The archive's parent folder id (default extraction target). */
  parentId: string | null;
  /** Bytes [start, end) of the file, fetched with an HTTP Range request. */
  read: (start: number, end: number) => Promise<Buffer>;
};

/**
 * Opens a drive file for ranged reads (archive browsing): same allowlist and actor gates as downloadItem,
 * but only the byte ranges asked for cross the wire, so an archive up to maxArchiveBytes can be browsed
 * while each member read stays under MAX_DOWNLOAD_BYTES. If the store ignores Range, the whole file is
 * read once (still capped at maxArchiveBytes) and sliced.
 */
export async function openRangedItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  maxArchiveBytes: number,
): Promise<ArchiveSource> {
  const meta = await getItem(creds, siteId, driveId, itemId);
  if (meta.folder)
    throw new SafetyError('Cannot open a folder as an archive; use sharepoint_list_folder');
  if (typeof meta.size !== 'number') throw new SafetyError('Graph did not report the file size');
  if (meta.size > maxArchiveBytes) {
    throw new SafetyError(
      `Archive size ${meta.size} exceeds MAX_ARCHIVE_BYTES (${maxArchiveBytes})`,
    );
  }
  const size = meta.size;
  const contentPath = `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/content`;
  let whole: Buffer | null = null;

  const read = async (start: number, end: number): Promise<Buffer> => {
    if (start < 0 || end > size || start > end)
      throw new SafetyError(`range ${start}-${end} outside the file`);
    if (start === end) return Buffer.alloc(0);
    if (whole) return whole.subarray(start, end);
    const res = await graphFetch(creds, contentPath, {
      redirect: 'follow',
      headers: { Range: `bytes=${start}-${end - 1}`, Accept: '*/*' },
    });
    if (res.status === 206) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length !== end - start)
        throw new Error(`Graph range read returned ${buf.length} bytes, expected ${end - start}`);
      return buf;
    }
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxArchiveBytes) {
        throw new SafetyError(
          `Downloaded size ${buf.length} exceeds MAX_ARCHIVE_BYTES (${maxArchiveBytes})`,
        );
      }
      whole = buf;
      return buf.subarray(start, end);
    }
    const text = await res.text().catch(() => '');
    throw new Error(`Graph download → HTTP ${res.status}: ${text.slice(0, 300)}`);
  };
  return { name: meta.name ?? '', size, parentId: meta.parentReference?.id ?? null, read };
}

export async function createFolder(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  name: string,
  parentItemId?: string | null,
): Promise<GraphDriveItem> {
  await gateDrive(creds, siteId, driveId);
  const folderName = (name ?? '').trim();
  if (!folderName) throw new SafetyError('folder name is required');
  if (folderName.includes('/') || folderName.includes('\\') || folderName.includes('..')) {
    throw new SafetyError('folder name must be a single path segment (no / \\ ..)');
  }

  const parentPath = parentItemId
    ? `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(parentItemId)}/children`
    : `/drives/${encodeURIComponent(driveId)}/root/children`;

  return graphJson<GraphDriveItem>(creds, parentPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: folderName,
      folder: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    }),
  });
}

export type ConflictBehavior = 'fail' | 'replace' | 'rename';

export async function uploadSmallFile(
  creds: TenantCreds,
  opts: {
    siteId: string;
    driveId: string;
    parentItemId?: string | null;
    name: string;
    content: Buffer | Uint8Array;
    conflict?: ConflictBehavior;
    maxBytes: number;
    contentType?: string;
  },
): Promise<GraphDriveItem> {
  await gateDrive(creds, opts.siteId, opts.driveId);
  const fileName = (opts.name ?? '').trim();
  if (!fileName) throw new SafetyError('file name is required');
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new SafetyError('file name must be a single path segment (no / \\ ..)');
  }
  if (opts.content.byteLength > opts.maxBytes) {
    throw new SafetyError(
      `Upload size ${opts.content.byteLength} exceeds MAX_UPLOAD_BYTES (${opts.maxBytes})`,
    );
  }

  const conflict: ConflictBehavior = opts.conflict ?? 'fail';
  if (!['fail', 'replace', 'rename'].includes(conflict)) {
    throw new SafetyError(`Invalid conflict behavior '${conflict}' (use fail|replace|rename)`);
  }

  // PUT .../root:/{name}:/content or .../items/{parent}:/{name}:/content
  const encodedName = encodeURIComponent(fileName);
  let path: string;
  if (opts.parentItemId) {
    path =
      `/drives/${encodeURIComponent(opts.driveId)}/items/${encodeURIComponent(opts.parentItemId)}:` +
      `/${encodedName}:/content?@microsoft.graph.conflictBehavior=${conflict}`;
  } else {
    path =
      `/drives/${encodeURIComponent(opts.driveId)}/root:/${encodedName}:/content` +
      `?@microsoft.graph.conflictBehavior=${conflict}`;
  }

  const buf = Buffer.isBuffer(opts.content)
    ? opts.content
    : Buffer.from(opts.content.buffer, opts.content.byteOffset, opts.content.byteLength);
  // Ensure a contiguous copy so fetch sends exact bytes (avoid SharedArrayBuffer / pool views).
  const body = Uint8Array.from(buf);

  return graphJson<GraphDriveItem>(creds, path, {
    method: 'PUT',
    headers: {
      'Content-Type': opts.contentType ?? 'application/octet-stream',
      // Prevent intermediaries from charset-transcoding binary Office packages.
      'Content-Length': String(body.byteLength),
    },
    body,
  });
}

const VERSION_ID_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

/** Version ids come from sharepoint_list_versions. Refuse anything that could change the Graph path. */
export function assertVersionId(versionId: string): string {
  const id = (versionId ?? '').trim();
  if (!VERSION_ID_RE.test(id) || id.includes('..')) {
    throw new SafetyError('version_id must be an id printed by sharepoint_list_versions');
  }
  return id;
}

/** Check-in comment stored on the new SharePoint version. */
export function assertCheckinComment(comment: string | undefined | null): string | undefined {
  if (comment == null || comment === '') return undefined;
  if (
    typeof comment !== 'string' ||
    comment.length > 1000 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(comment)
  ) {
    throw new SafetyError('comment must be at most 1000 characters');
  }
  return comment;
}

function itemActionPath(driveId: string, itemId: string, action: string): string {
  const drive = (driveId ?? '').trim();
  const item = (itemId ?? '').trim();
  if (!drive || !item) throw new SafetyError('drive_id and item_id are required');
  if (drive.length > 2048 || item.length > 2048)
    throw new SafetyError('drive_id or item_id is too long');
  const base = `/drives/${encodeURIComponent(drive)}/items/${encodeURIComponent(item)}`;
  return action ? `${base}/${action}` : base;
}

export type DriveItemVersion = {
  id?: string;
  size?: number;
  lastModifiedDateTime?: string;
  lastModifiedBy?: { user?: { displayName?: string; email?: string } };
};

/** Version history, newest first. SharePoint creates these when versioning is on for the library. */
export async function listItemVersions(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
): Promise<DriveItemVersion[]> {
  await gateDrive(creds, siteId, driveId);
  const page = await graphJson<{ value?: DriveItemVersion[] }>(
    creds,
    itemActionPath(driveId, itemId, 'versions'),
  );
  return (page.value ?? []).slice(0, MAX_LIST_ITEMS);
}

/** Makes an older version the current file. SharePoint keeps that as a new current version. */
export async function restoreItemVersion(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  versionId: string,
): Promise<void> {
  await gateDrive(creds, siteId, driveId);
  const id = assertVersionId(versionId);
  await graphJson(
    creds,
    itemActionPath(driveId, itemId, `versions/${encodeURIComponent(id)}/restoreVersion`),
    { method: 'POST' },
  );
}

/**
 * Read-only download of one historical drive item version.
 * Uses the same drive gate as listItemVersions. Returns bytes to the caller only;
 * redirect targets and signed download URLs are never copied into errors.
 */
export async function downloadItemVersion(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  versionId: string,
  maxBytes: number,
): Promise<DownloadResult> {
  await gateDrive(creds, siteId, driveId);
  const meta = await getItem(creds, siteId, driveId, itemId);
  if (meta.folder) {
    throw new SafetyError('Cannot download a folder version; use sharepoint_list_folder');
  }
  const id = assertVersionId(versionId);
  const res = await graphFetch(
    creds,
    itemActionPath(driveId, itemId, `versions/${encodeURIComponent(id)}/content`),
    { redirect: 'follow' },
  );
  if (!res.ok) {
    await res.arrayBuffer().catch(() => undefined);
    throw new Error(`Graph version download → HTTP ${res.status}`);
  }

  const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new SafetyError(
      `Downloaded size ${buf.byteLength} exceeds MAX_DOWNLOAD_BYTES (${maxBytes})`,
    );
  }
  return { buffer: buf, contentType, size: buf.byteLength };
}

/** Exclusive lock: others cannot edit until check-in or discard. Application permission can lock a file. */
export async function checkoutItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
): Promise<void> {
  await gateDrive(creds, siteId, driveId);
  await graphJson(creds, itemActionPath(driveId, itemId, 'checkout'), { method: 'POST' });
}

export async function checkinItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  comment?: string | null,
  checkInAs?: string | null,
): Promise<void> {
  await gateDrive(creds, siteId, driveId);
  const body: { comment?: string; checkInAs?: 'published' } = {};
  const note = assertCheckinComment(comment);
  if (note) body.comment = note;
  if (checkInAs != null && checkInAs !== '') {
    if (checkInAs !== 'published')
      throw new SafetyError('check_in_as must be published or omitted');
    body.checkInAs = 'published';
  }
  await graphJson(creds, itemActionPath(driveId, itemId, 'checkin'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Releases a checkout and drops unpublished edits. Application permission can release any checkout. */
export async function discardCheckoutItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
): Promise<void> {
  await gateDrive(creds, siteId, driveId);
  await graphJson(creds, itemActionPath(driveId, itemId, 'discardCheckout'), { method: 'POST' });
}

type GraphIdentity = { displayName?: string; id?: string; email?: string };

/** Graph publication facet. level "checkout" is the exclusive lock; checkedOutBy is who holds it. */
export type ItemPublication = {
  level?: string;
  versionId?: string;
  checkedOutBy?: { user?: GraphIdentity; application?: GraphIdentity };
  /** Some Graph responses use this alias of checkedOutBy. */
  checkoutBy?: { user?: GraphIdentity; application?: GraphIdentity };
};

export type FileStatusItem = {
  id?: string;
  name?: string;
  file?: { mimeType?: string };
  folder?: { childCount?: number };
  publication?: ItemPublication | null;
  /** List fields. EditorLookupId is the last editor, never the checkout holder. */
  fields?: Record<string, unknown> | null;
  /** Newest /versions id, used only when the item itself has no version id. */
  newestVersionId?: string;
};

export type FileStatus = {
  id?: string;
  name?: string;
  checkedOut: boolean;
  versionId?: string;
  /** Present only when SharePoint sent a display name. Never a lookup id. */
  holder?: string;
};

function cleanLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  const line = value.split(/[\u0000-\u001f]/, 1)[0]?.trim() ?? '';
  return line || undefined;
}

function lookupPresent(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.trim() !== '';
  return false;
}

/** A display name SharePoint put on a checkout field. LookupId / EditorLookupId are not names. */
function nameFromCheckoutField(value: unknown): string | undefined {
  if (typeof value === 'string') return cleanLine(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      const name = nameFromCheckoutField(entry);
      if (name) return name;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return cleanLine(obj.LookupValue) ?? cleanLine(obj.displayName) ?? cleanLine(obj.Title);
  }
  return undefined;
}

function checkoutFieldPresent(fields: Record<string, unknown> | undefined): boolean {
  if (!fields) return false;
  if (lookupPresent(fields.CheckoutUserLookupId)) return true;
  const user = fields.CheckoutUser;
  if (typeof user === 'string' && user.trim()) return true;
  if (Array.isArray(user)) {
    return user.some(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        lookupPresent((entry as Record<string, unknown>).LookupId),
    );
  }
  if (user && typeof user === 'object' && lookupPresent((user as Record<string, unknown>).LookupId))
    return true;
  return typeof fields.CheckedOutTitle === 'string' && fields.CheckedOutTitle.trim() !== '';
}

/**
 * Checked-out state, current version id, and holder display name.
 * EditorLookupId is ignored: it is the last editor, and a lookup id is not a name.
 */
export function fileStatusFromItem(item: FileStatusItem): FileStatus {
  const fields = item.fields ?? undefined;
  const publication = item.publication ?? undefined;
  const level = (publication?.level ?? '').trim().toLowerCase();
  const checkedOut = level === 'checkout' || checkoutFieldPresent(fields);
  const by = publication?.checkedOutBy ?? publication?.checkoutBy;
  const holder = checkedOut
    ? (cleanLine(by?.user?.displayName) ??
      cleanLine(by?.application?.displayName) ??
      nameFromCheckoutField(fields?.CheckoutUser) ??
      nameFromCheckoutField(fields?.CheckedOutTitle))
    : undefined;
  const versionId =
    cleanLine(publication?.versionId) ??
    cleanLine(fields?._UIVersionString) ??
    cleanLine(item.newestVersionId);
  return {
    id: item.id,
    name: cleanLine(item.name),
    checkedOut,
    versionId,
    ...(holder ? { holder } : {}),
  };
}

/** One line per fact. Holder is omitted when SharePoint did not send a display name. */
export function formatFileStatus(status: FileStatus): string {
  const lines = [
    `file status${status.name ? ` ${status.name}` : ''} id=${status.id ?? '?'}`,
    `checked_out=${status.checkedOut ? 'true' : 'false'}`,
    `version_id=${status.versionId ?? '?'}`,
  ];
  if (status.holder) lines.push(`holder=${status.holder}`);
  return lines.join('\n');
}

function isGraphNotFound(err: unknown): boolean {
  return err instanceof Error && /HTTP 404\b/.test(err.message);
}

/**
 * Read checkout state for one file. Does not check out, check in, or resolve a user from a lookup id.
 * Version id prefers the publication facet, then the list version string, then the newest version.
 */
export async function getFileStatus(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
): Promise<FileStatus> {
  await gateDrive(creds, siteId, driveId);
  const item = await graphJson<FileStatusItem>(
    creds,
    `${itemActionPath(driveId, itemId, '')}?$select=id,name,file,folder,publication`,
  );
  if (item.folder && !item.file)
    throw new SafetyError('sharepoint_file_status reads a file, not a folder');
  let fields: Record<string, unknown> | undefined;
  try {
    fields = await graphJson<Record<string, unknown>>(
      creds,
      itemActionPath(driveId, itemId, 'listItem/fields'),
    );
  } catch (err) {
    if (!isGraphNotFound(err)) throw err;
  }
  let newestVersionId: string | undefined;
  const preview = fileStatusFromItem({ ...item, fields });
  if (!preview.versionId) {
    const page = await graphJson<{ value?: DriveItemVersion[] }>(
      creds,
      itemActionPath(driveId, itemId, 'versions'),
    );
    newestVersionId = page.value?.[0]?.id;
  }
  return fileStatusFromItem({ ...item, fields, newestVersionId });
}

function graphHttpStatus(err: unknown): number | undefined {
  if (!(err instanceof Error)) return undefined;
  const match = / → HTTP (\d{3})\b/.exec(err.message);
  return match ? Number(match[1]) : undefined;
}

/** PUT the bytes of a drive item that already exists. Does not create a second file. */
async function putExistingItemContent(
  creds: TenantCreds,
  driveId: string,
  itemId: string,
  content: Buffer,
  contentType: string,
): Promise<GraphDriveItem> {
  const body = Uint8Array.from(content);
  return graphJson<GraphDriveItem>(creds, itemActionPath(driveId, itemId, 'content'), {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(body.byteLength),
    },
    body,
  });
}

/**
 * Replace the bytes of an existing file: checkout, upload, check in.
 * A .docx that is not a ZIP/OOXML package is refused before checkout.
 * HTTP 423 (held by another account) uploads nothing and does not discard that hold.
 * If this call took the checkout and the upload fails, that checkout is discarded.
 * A failed check-in is not an upload failure: the new bytes stay, and the checkout is left in place.
 */
export async function replaceItemContent(
  creds: TenantCreds,
  opts: {
    siteId: string;
    driveId: string;
    itemId: string;
    content: Buffer;
    maxBytes: number;
    contentType?: string;
    comment?: string | null;
    checkInAs?: string | null;
  },
): Promise<GraphDriveItem> {
  assertCheckinComment(opts.comment);
  if (opts.checkInAs != null && opts.checkInAs !== '' && opts.checkInAs !== 'published') {
    throw new SafetyError('check_in_as must be published or omitted');
  }
  await gateDrive(creds, opts.siteId, opts.driveId);
  const existing = await graphJson<GraphDriveItem>(
    creds,
    itemActionPath(opts.driveId, opts.itemId, ''),
  );
  if (existing.folder && !existing.file)
    throw new SafetyError('sharepoint_replace_file replaces a file, not a folder');
  const name = (existing.name ?? '').trim();
  if (!name) throw new SafetyError('the file has no name; refusing to replace it');
  if (opts.content.byteLength > opts.maxBytes) {
    throw new SafetyError(
      `Upload size ${opts.content.byteLength} exceeds MAX_UPLOAD_BYTES (${opts.maxBytes})`,
    );
  }
  assertOoxmlMagicIfNeeded(name, opts.content);

  let tookCheckout = false;
  try {
    await checkoutItem(creds, opts.siteId, opts.driveId, opts.itemId);
    tookCheckout = true;
  } catch (err) {
    if (graphHttpStatus(err) === 423) {
      throw new SafetyError('This file is checked out by another account; nothing was uploaded');
    }
    throw err;
  }

  let uploaded: GraphDriveItem;
  try {
    uploaded = (await putExistingItemContent(
      creds,
      opts.driveId,
      opts.itemId,
      opts.content,
      opts.contentType?.trim() || defaultContentTypeForName(name),
    )) ?? { id: existing.id, name: existing.name };
  } catch (err) {
    if (tookCheckout) {
      try {
        await discardCheckoutItem(creds, opts.siteId, opts.driveId, opts.itemId);
      } catch (discardErr) {
        const uploadMsg = err instanceof Error ? err.message : String(err);
        const discardMsg = discardErr instanceof Error ? discardErr.message : String(discardErr);
        throw new Error(
          `upload failed (${uploadMsg}); discard checkout also failed (${discardMsg})`,
        );
      }
    }
    throw err;
  }
  await checkinItem(creds, opts.siteId, opts.driveId, opts.itemId, opts.comment, opts.checkInAs);
  return uploaded.id ? uploaded : { ...uploaded, id: existing.id, name };
}

/**
 * Pure write-gate helper (unit-tested). Returns error message or null if allowed.
 */
export function writesGateMessage(writesEnabled: boolean, action: string): string | null {
  if (!writesEnabled) {
    return `SharePoint writes disabled (SHAREPOINT_WRITES_ENABLED!=true); refusing ${action} without calling Graph`;
  }
  return null;
}

/** Single path segment name (no / \\ ..). Pure — unit-tested. */
export function assertSingleSegmentName(name: string, label = 'name'): string {
  const n = (name ?? '').trim();
  if (!n) throw new SafetyError(`${label} is required`);
  if (n.includes('/') || n.includes('\\') || n.includes('..')) {
    throw new SafetyError(`${label} must be a single path segment (no / \\ ..)`);
  }
  return n;
}

/** Resolve drive root item id (for parentReference when destination is root). */
async function getDriveRootId(creds: TenantCreds, driveId: string): Promise<string> {
  const root = await graphJson<GraphDriveItem>(
    creds,
    `/drives/${encodeURIComponent(driveId)}/root`,
  );
  if (!root?.id) {
    throw new Error(`Graph drive root missing id for drive ${driveId}`);
  }
  return root.id;
}

/**
 * Soft-delete a driveItem (file or folder). SharePoint Graph DELETE sends the
 * item to the site recycle bin (not permanent purge); a person can restore it from there.
 * confirmName is required and must equal the item's current name (read first), so a wrong
 * or stale id never deletes something else.
 */
export async function deleteItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  opts: { confirmName: string },
): Promise<{ deleted: true; id: string; name?: string }> {
  await gateDrive(creds, siteId, driveId);
  const confirm = (opts?.confirmName ?? '').trim();
  if (!confirm)
    throw new SafetyError(
      "confirm_name is required and must equal the item's current name; nothing was deleted",
    );
  const meta = await getItem(creds, siteId, driveId, itemId);
  const actual = (meta.name ?? '').trim();
  if (actual !== confirm) {
    throw new SafetyError(
      `confirm_name mismatch: expected '${confirm}' but item name is '${actual || '?'}'; nothing was deleted`,
    );
  }

  const path = `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}`;
  const res = await graphFetch(creds, path, { method: 'DELETE' });
  if (!res.ok && res.status !== 204) {
    const text = await res.text().catch(() => '');
    throw new Error(`Graph DELETE ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return { deleted: true, id: itemId, name: meta.name };
}

/**
 * Move and optionally rename a driveItem within a drive via PATCH.
 * destinationParentItemId omit/null/empty = drive root (GET /drives/{id}/root).
 */
export async function moveItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  opts: {
    destinationParentItemId?: string | null;
    newName?: string;
  } = {},
): Promise<GraphDriveItem> {
  await gateDrive(creds, siteId, driveId);
  const body: Record<string, unknown> = {};

  const destParent = (opts.destinationParentItemId ?? '').trim();
  if (destParent) {
    body.parentReference = { id: destParent };
  } else {
    // Prefer concrete root id over path form for broad Graph compatibility.
    const rootId = await getDriveRootId(creds, driveId);
    body.parentReference = { id: rootId };
  }

  if (opts.newName != null && String(opts.newName).trim() !== '') {
    body.name = assertSingleSegmentName(String(opts.newName), 'new_name');
  }

  const path = `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}`;
  return graphJson<GraphDriveItem>(creds, path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Rename only (PATCH name) — does not change parent. */
export async function renameItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  newName: string,
): Promise<GraphDriveItem> {
  await gateDrive(creds, siteId, driveId);
  const name = assertSingleSegmentName(newName, 'new_name');
  const path = `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}`;
  return graphJson<GraphDriveItem>(creds, path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

/** Sharing link type for createLink (view|edit). */
export type ShareLinkType = 'view' | 'edit';

/** Sharing link scope for createLink (organization|anonymous). */
export type ShareLinkScope = 'organization' | 'anonymous';

export type CreateLinkResult = {
  webUrl: string;
  type: ShareLinkType;
  scope: ShareLinkScope;
  id?: string;
  shareId?: string;
};

/**
 * Pure validator for createLink type/scope (unit-tested).
 * Defaults: type=view, scope=organization (prefer org over anonymous).
 */
export function validateCreateLinkArgs(
  opts: { type?: string | null; scope?: string | null } = {},
): { type: ShareLinkType; scope: ShareLinkScope } {
  const rawType = (opts.type ?? 'view').toString().trim().toLowerCase();
  const rawScope = (opts.scope ?? 'organization').toString().trim().toLowerCase();

  if (rawType !== 'view' && rawType !== 'edit') {
    throw new SafetyError(`Invalid createLink type '${opts.type ?? ''}' (use view|edit)`);
  }
  if (rawScope !== 'organization' && rawScope !== 'anonymous') {
    throw new SafetyError(
      `Invalid createLink scope '${opts.scope ?? ''}' (use organization|anonymous; prefer organization)`,
    );
  }
  return { type: rawType as ShareLinkType, scope: rawScope as ShareLinkScope };
}

/**
 * Create a sharing link for a driveItem via Graph createLink.
 * POST /drives/{driveId}/items/{itemId}/createLink
 * Body: { type: view|edit, scope: organization|anonymous }
 *
 * Prefer organization scope for human-facing Office deliverables.
 * Anonymous may be refused by tenant policy under app-only auth.
 * Enforces the site allowlist on site_id and on the drive's owning site (same as other item tools).
 */
export async function createLink(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  opts: {
    type?: string | null;
    scope?: string | null;
  } = {},
): Promise<CreateLinkResult> {
  await getSite(creds, siteId);
  const drive = (driveId ?? '').trim();
  const item = (itemId ?? '').trim();
  if (!drive) throw new SafetyError('drive_id is required');
  if (!item) throw new SafetyError('item_id is required');
  await assertDriveAllowed(creds, drive);

  const { type, scope } = validateCreateLinkArgs(opts);
  const path = `/drives/${encodeURIComponent(drive)}/items/${encodeURIComponent(item)}/createLink`;

  const data = await graphJson<{
    id?: string;
    shareId?: string;
    link?: {
      type?: string;
      scope?: string;
      webUrl?: string;
    };
    // Some Graph shapes put webUrl at top level
    webUrl?: string;
  }>(creds, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, scope }),
  });

  const webUrl = (data.link?.webUrl ?? data.webUrl ?? '').trim();
  if (!webUrl) {
    throw new Error('Graph createLink response missing link.webUrl');
  }

  const respTypeRaw = (data.link?.type ?? type).toString().trim().toLowerCase();
  const respScopeRaw = (data.link?.scope ?? scope).toString().trim().toLowerCase();
  const respType: ShareLinkType = respTypeRaw === 'edit' ? 'edit' : 'view';
  const respScope: ShareLinkScope = respScopeRaw === 'anonymous' ? 'anonymous' : 'organization';

  return {
    webUrl,
    type: respType,
    scope: respScope,
    id: data.id,
    shareId: data.shareId,
  };
}

export type CopyMonitorStatus = 'completed' | 'failed' | 'running' | 'unknown';

/** Pure classifier for Graph long-running operation JSON (unit-tested). */
export function classifyCopyMonitor(body: unknown): {
  status: CopyMonitorStatus;
  percent?: number;
  error?: string;
  resourceId?: string;
} {
  if (!body || typeof body !== 'object') return { status: 'unknown' };
  const o = body as Record<string, unknown>;
  const statusRaw = String(o.status ?? o.phase ?? '').toLowerCase();
  const percent =
    typeof o.percentageComplete === 'number'
      ? o.percentageComplete
      : typeof o.percentComplete === 'number'
        ? o.percentComplete
        : undefined;
  const resourceIdRaw =
    o.resourceId ??
    (typeof o.id === 'string' &&
    (statusRaw === 'completed' ||
      statusRaw === 'succeeded' ||
      statusRaw === 'success' ||
      percent === 100)
      ? o.id
      : undefined);
  const resourceId =
    resourceIdRaw != null && String(resourceIdRaw).trim() !== ''
      ? String(resourceIdRaw)
      : undefined;

  if (
    statusRaw === 'completed' ||
    statusRaw === 'succeeded' ||
    statusRaw === 'success' ||
    percent === 100
  ) {
    return { status: 'completed', percent: percent ?? 100, resourceId };
  }
  if (statusRaw === 'failed' || statusRaw === 'fail' || statusRaw === 'error') {
    const errObj = o.error as { message?: string } | undefined;
    const err =
      (typeof o.error === 'string' ? o.error : errObj?.message) ||
      (typeof o.statusDescription === 'string' ? o.statusDescription : undefined) ||
      'copy failed';
    return { status: 'failed', percent, error: err };
  }
  if (
    statusRaw === 'inprogress' ||
    statusRaw === 'in progress' ||
    statusRaw === 'running' ||
    statusRaw === 'notstarted' ||
    statusRaw === 'not started' ||
    statusRaw === 'pending'
  ) {
    return { status: 'running', percent };
  }
  if (percent != null && percent >= 0 && percent < 100) {
    return { status: 'running', percent };
  }
  return { status: 'unknown', percent, resourceId };
}

/**
 * Pure poll-loop gate for copy monitor (unit-tested).
 * Continue while status is in-flight and elapsed time is under timeout.
 */
export function shouldContinueCopyPoll(
  status: CopyMonitorStatus | string,
  elapsedMs: number,
  timeoutMs: number,
): boolean {
  if (elapsedMs >= timeoutMs) return false;
  const s = String(status ?? '').toLowerCase();
  if (s === 'completed' || s === 'failed') return false;
  // running / unknown / empty → keep polling until timeout
  return true;
}

export type CopyItemResult =
  | GraphDriveItem
  | {
      status: 'completed' | 'failed' | 'running' | 'unknown';
      monitor?: string;
      percent?: number;
      resourceId?: string;
      message: string;
    };

const DEFAULT_COPY_TIMEOUT_MS = 60_000;
const COPY_POLL_MS = 1_500;

function extractResourceId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const o = body as Record<string, unknown>;
  const candidates = [o.resourceId, o.id, o.resourceLocation];
  for (const c of candidates) {
    if (c == null) continue;
    const s = String(c).trim();
    if (!s) continue;
    // resourceLocation may be a URL ending with the item id
    if (s.includes('/items/')) {
      const m = s.match(/\/items\/([^/?#]+)/);
      if (m?.[1]) return decodeURIComponent(m[1]);
    }
    if (!s.startsWith('http://') && !s.startsWith('https://')) return s;
  }
  return undefined;
}

/**
 * Server-side copy (Graph POST .../copy). Does not stream bytes through the agent.
 * Polls the async monitor Location until completed/failed or timeout.
 * On success prefers returning the resulting GraphDriveItem when resolvable.
 */
export async function copyItem(
  creds: TenantCreds,
  siteId: string,
  driveId: string,
  itemId: string,
  opts: {
    destinationParentItemId?: string | null;
    newName?: string;
    timeoutMs?: number;
  } = {},
): Promise<CopyItemResult> {
  await gateDrive(creds, siteId, driveId);

  const parentRef: Record<string, string> = { driveId };
  const destParent = (opts.destinationParentItemId ?? '').trim();
  if (destParent) {
    parentRef.id = destParent;
  } else {
    const rootId = await getDriveRootId(creds, driveId);
    parentRef.id = rootId;
  }

  const body: Record<string, unknown> = { parentReference: parentRef };
  if (opts.newName != null && String(opts.newName).trim() !== '') {
    body.name = assertSingleSegmentName(String(opts.newName), 'new_name');
  }

  const path = `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/copy`;
  const res = await graphFetch(creds, path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'respond-async',
    },
    body: JSON.stringify(body),
  });

  if (res.status !== 202 && res.status !== 200) {
    const text = await res.text().catch(() => '');
    throw new Error(`Graph POST ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  const monitorUrl = res.headers.get('Location') || res.headers.get('location') || undefined;
  if (res.status === 200 && !monitorUrl) {
    const json = (await res.json().catch(() => null)) as GraphDriveItem | null;
    if (json?.id) return json;
    return {
      status: 'completed',
      message: 'copy completed (sync)',
    };
  }

  if (!monitorUrl) {
    return {
      status: 'unknown',
      message: 'copy accepted (HTTP 202) but no monitor Location header; check destination folder',
    };
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_COPY_TIMEOUT_MS;
  const started = Date.now();
  let lastPercent: number | undefined;
  let lastStatus: CopyMonitorStatus = 'running';
  let lastResourceId: string | undefined;

  // SharePoint often returns a *.sharepoint.com monitor URL that rejects the
  // Graph app token (invalidAudienceUri). Detect that and fall back to listing
  // the destination folder for the expected name instead of polling the monitor.
  const monitorIsSharePointHost = (() => {
    try {
      const u = new URL(monitorUrl);
      return /\.sharepoint\.com$/i.test(u.hostname) || /sharepoint/i.test(u.hostname);
    } catch {
      return /sharepoint\.com/i.test(monitorUrl);
    }
  })();

  /** Poll destination children for copied item (by newName or source name). */
  async function findCopiedInDestination(): Promise<GraphDriveItem | null> {
    let expectedName: string | undefined;
    if (opts.newName != null && String(opts.newName).trim() !== '') {
      expectedName = assertSingleSegmentName(String(opts.newName), 'new_name');
    } else {
      try {
        const src = await getItem(creds, siteId, driveId, itemId);
        expectedName = src.name;
      } catch {
        expectedName = undefined;
      }
    }
    if (!expectedName) return null;
    const parentId = destParent || (await getDriveRootId(creds, driveId));
    const { items: kids } = await listChildren(creds, siteId, driveId, parentId);
    return kids.find((k) => (k.name ?? '') === expectedName) ?? null;
  }

  if (monitorIsSharePointHost) {
    while (Date.now() - started < timeoutMs) {
      const hit = await findCopiedInDestination();
      if (hit?.id) return hit;
      await new Promise((r) => setTimeout(r, COPY_POLL_MS));
    }
    const late = await findCopiedInDestination();
    if (late?.id) return late;
    return {
      status: 'running',
      monitor: monitorUrl.slice(0, 200),
      message:
        `copy monitor is SharePoint-hosted (Graph token cannot poll); ` +
        `destination item not visible after ${timeoutMs}ms — verify manually`,
    };
  }

  while (shouldContinueCopyPoll(lastStatus, Date.now() - started, timeoutMs)) {
    const mon = await graphFetch(creds, monitorUrl, { method: 'GET' });
    if (mon.status === 202) {
      lastStatus = 'running';
    } else if (mon.status >= 200 && mon.status < 300) {
      const json = await mon.json().catch(() => null);
      const classified = classifyCopyMonitor(json);
      lastStatus = classified.status;
      lastPercent = classified.percent ?? lastPercent;
      lastResourceId = classified.resourceId ?? extractResourceId(json) ?? lastResourceId;

      if (classified.status === 'completed') {
        const rid = lastResourceId;
        if (rid) {
          try {
            return await getItem(creds, siteId, driveId, rid);
          } catch {
            return {
              status: 'completed',
              monitor: monitorUrl.slice(0, 200),
              percent: lastPercent ?? 100,
              resourceId: rid,
              message: `copy completed resourceId=${rid}`,
            };
          }
        }
        return {
          status: 'completed',
          monitor: monitorUrl.slice(0, 200),
          percent: lastPercent ?? 100,
          message: 'copy completed',
        };
      }
      if (classified.status === 'failed') {
        // Still try destination listing — monitor JSON can be wrong/empty
        const hit = await findCopiedInDestination();
        if (hit?.id) return hit;
        return {
          status: 'failed',
          monitor: monitorUrl.slice(0, 200),
          percent: lastPercent,
          message: `copy failed: ${classified.error ?? 'unknown'}`,
        };
      }
    } else if (mon.status === 404) {
      // Some tenants remove monitor after success
      if (lastResourceId) {
        try {
          return await getItem(creds, siteId, driveId, lastResourceId);
        } catch {
          /* fall through */
        }
      }
      const hit = await findCopiedInDestination();
      if (hit?.id) return hit;
      return {
        status: 'completed',
        monitor: monitorUrl.slice(0, 200),
        percent: lastPercent ?? 100,
        resourceId: lastResourceId,
        message: 'copy monitor gone (404) — treating as completed; verify destination',
      };
    } else if (mon.status === 401 || mon.status === 403) {
      // Wrong audience (SharePoint monitor + Graph token) or ACL — fall back
      while (Date.now() - started < timeoutMs) {
        const hit = await findCopiedInDestination();
        if (hit?.id) return hit;
        await new Promise((r) => setTimeout(r, COPY_POLL_MS));
      }
      const late = await findCopiedInDestination();
      if (late?.id) return late;
      const text = await mon.text().catch(() => '');
      return {
        status: 'failed',
        monitor: monitorUrl.slice(0, 200),
        message:
          `copy monitor HTTP ${mon.status} (cannot poll monitor with Graph token); ` +
          `destination item not found: ${text.slice(0, 160)}`,
      };
    } else {
      const text = await mon.text().catch(() => '');
      // Last chance: destination listing
      const hit = await findCopiedInDestination();
      if (hit?.id) return hit;
      return {
        status: 'failed',
        monitor: monitorUrl.slice(0, 200),
        message: `copy monitor HTTP ${mon.status}: ${text.slice(0, 200)}`,
      };
    }

    if (!shouldContinueCopyPoll(lastStatus, Date.now() - started, timeoutMs)) break;
    await new Promise((r) => setTimeout(r, COPY_POLL_MS));
  }

  const finalHit = await findCopiedInDestination();
  if (finalHit?.id) return finalHit;

  return {
    status: lastStatus === 'unknown' ? 'running' : lastStatus,
    monitor: monitorUrl.slice(0, 200),
    percent: lastPercent,
    resourceId: lastResourceId,
    message: `copy still ${lastStatus} after ${timeoutMs}ms; monitor=${monitorUrl.slice(0, 120)}`,
  };
}

// ─── Site create (group-backed P1) ───────────────────────────────────────────

export type CreateSiteResult = {
  groupId: string;
  siteId: string;
  webUrl?: string;
  displayName?: string;
  name: string;
  visibility: string;
  /**
   * People who were not added after the site existed. The site is left in place: this server
   * does not delete a site to roll a membership failure back.
   */
  membershipNotes?: string[];
};

/** What createSite reads. Owners/members are optional so the original group-only callers stay valid. */
type GroupSiteInput = {
  displayName: string;
  name: string;
  description?: string;
  owner: string;
  owners?: string[];
  members?: string[];
  visibility: 'Private' | 'Public';
  template: string;
};

/**
 * Resolve a user UPN or object id to an AAD object id.
 * GUID input is returned as-is (no network).
 */
export async function resolveUserId(creds: TenantCreds, user: string): Promise<string> {
  const raw = (user ?? '').trim();
  if (!raw) throw new SafetyError('owner is required (UPN or AAD object id)');
  if (isGuid(raw)) return raw;
  const u = await graphJson<{ id?: string }>(creds, `/users/${encodeURIComponent(raw)}?$select=id`);
  if (!u?.id) {
    throw new SafetyError(`could not resolve owner '${raw}' to AAD object id`);
  }
  return u.id;
}

/**
 * Poll GET /groups/{id}/sites/root until 200 or timeout.
 * Exported for unit tests with stubbed graphFetch timing.
 */
export async function pollGroupRootSite(
  creds: TenantCreds,
  groupId: string,
  timing?: { timeoutMs?: number; sleepMs?: number },
): Promise<GraphSite> {
  const timeoutMs = timing?.timeoutMs ?? 180_000;
  const sleepMs = timing?.sleepMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 0;
  let lastBody = '';

  while (Date.now() < deadline) {
    const res = await graphFetch(creds, `/groups/${encodeURIComponent(groupId)}/sites/root`);
    lastStatus = res.status;
    if (res.status === 200) {
      const site = (await res.json()) as GraphSite;
      return site;
    }
    lastBody = await res.text().catch(() => '');
    // 404 / 400 while provisioning — keep polling
    await sleep(sleepMs);
  }

  throw new SafetyError(
    `Timed out after ${timeoutMs}ms waiting for group ${groupId} site root ` +
      `(last HTTP ${lastStatus}${lastBody ? `: ${lastBody.slice(0, 200)}` : ''})`,
  );
}

/**
 * Create a **group-backed** SharePoint team site (P0 locked path):
 *   1. POST /v1.0/groups Unified + owners@odata.bind + WelcomeEmailDisabled
 *   2. Poll GET /groups/{id}/sites/root until 200
 *   3. Return group id + site id/webUrl
 *
 * Does NOT implement bare POST /sites (communication) — caller must refuse
 * that template via validateCreateSiteArgs before calling.
 */
export async function createSite(
  creds: TenantCreds,
  validated: GroupSiteInput,
  timing?: { timeoutMs?: number; sleepMs?: number },
): Promise<CreateSiteResult> {
  if (validated.template !== 'group') {
    throw new SafetyError(
      `createSite only supports template 'group' (got '${validated.template}')`,
    );
  }

  const ownerInputs =
    validated.owners && validated.owners.length > 0 ? validated.owners : [validated.owner];
  const ownerIds: string[] = [];
  for (const owner of ownerInputs) {
    const id = await resolveUserId(creds, owner);
    if (!ownerIds.some((existing) => existing.toLowerCase() === id.toLowerCase()))
      ownerIds.push(id);
  }
  const memberIds: string[] = [];
  for (const member of validated.members ?? []) {
    const id = await resolveUserId(creds, member);
    if (ownerIds.some((existing) => existing.toLowerCase() === id.toLowerCase())) continue;
    if (memberIds.some((existing) => existing.toLowerCase() === id.toLowerCase())) continue;
    memberIds.push(id);
  }

  const groupBody: Record<string, unknown> = {
    displayName: validated.displayName,
    mailEnabled: true,
    mailNickname: validated.name,
    securityEnabled: false,
    groupTypes: ['Unified'],
    visibility: validated.visibility,
    resourceBehaviorOptions: ['WelcomeEmailDisabled'],
    'owners@odata.bind': ownerIds.map((id) => USER_BIND(id)),
  };
  if (validated.description) {
    groupBody.description = validated.description;
  }

  const group = await graphJson<{ id?: string; displayName?: string }>(creds, '/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(groupBody),
  });
  const groupId = group?.id;
  if (!groupId) {
    throw new Error('Graph POST /groups returned no id');
  }

  // Brief wait for group readability (eventual consistency)
  {
    const deadline = Date.now() + Math.min(60_000, timing?.timeoutMs ?? 60_000);
    const sleepMs = timing?.sleepMs ?? 2_000;
    while (Date.now() < deadline) {
      const res = await graphFetch(creds, `/groups/${encodeURIComponent(groupId)}?$select=id`);
      await res.text().catch(() => '');
      if (res.status === 200) break;
      await sleep(sleepMs);
    }
  }

  const site = await pollGroupRootSite(creds, groupId, timing);
  const siteId = site.id;
  if (!siteId) {
    throw new Error(`Group ${groupId} site root returned no id`);
  }

  // Optional path-form resolution (best-effort; ignore failures)
  if (site.webUrl) {
    try {
      const u = new URL(site.webUrl);
      const pathForm = `${u.hostname}:/${u.pathname.replace(/^\/+/, '').replace(/\/+$/, '')}`;
      // Touch path endpoint — confirms alternate id form works; do not fail create
      await graphFetch(creds, resolveSiteGraphPath(pathForm)).then((r) => r.text().catch(() => ''));
    } catch {
      // ignore
    }
  }

  const membershipNotes = await addGroupMembers(creds, groupId, memberIds);

  return {
    groupId,
    siteId,
    webUrl: site.webUrl,
    displayName: site.displayName ?? group.displayName ?? validated.displayName,
    name: validated.name,
    visibility: validated.visibility,
    ...(membershipNotes.length > 0 ? { membershipNotes } : {}),
  };
}

const GRAPH_BETA_SITES = 'https://graph.microsoft.com/beta/sites';

/**
 * Create a communication site (`sitepagepublishing`) or a non-group team site (`sts`) with
 * POST /beta/sites. The hostname is sent in that JSON body. A 202 Location is polled only
 * when it is an operation on graph.microsoft.com or on this tenant's SharePoint host
 * (or that host's -admin twin). Additional owners and members are granted afterwards.
 * A grant that fails is reported; the site is not deleted.
 */
export async function createTemplatedSite(
  creds: TenantCreds,
  validated: {
    displayName: string;
    name: string;
    description?: string;
    owner: string;
    owners: string[];
    members: string[];
    visibility: 'Private' | 'Public';
    template: 'communication' | 'sts';
    sharePointHost?: string;
  },
  timing?: { timeoutMs?: number; sleepMs?: number },
): Promise<CreateSiteResult> {
  const graphTemplate = validated.template === 'communication' ? 'sitepagepublishing' : 'sts';
  const host = (validated.sharePointHost ?? '').trim().toLowerCase();
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!host || !host.endsWith('.sharepoint.com') || host.includes('/') || host.includes(':')) {
    throw new SafetyError(
      'sharePointHost is required for a communication or sts site and must be a hostname',
    );
  }
  if (!validated.owner.includes('@')) {
    throw new SafetyError('the primary owner of a communication or sts site must be a UPN');
  }

  const webUrl = `https://${host}/sites/${validated.name}`;
  const body: Record<string, unknown> = {
    name: validated.displayName,
    webUrl,
    locale: 'en-US',
    shareByEmailEnabled: false,
    template: graphTemplate,
    ownerIdentityToResolve: { email: validated.owner },
  };
  if (validated.description) body.description = validated.description;

  const created = await graphFetch(creds, GRAPH_BETA_SITES, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
  });
  const site = await readCreatedSite(creds, created, { ...timing, sharePointHost: host, webUrl });
  const siteId = site.id;
  if (!siteId) throw new Error('Graph POST /beta/sites returned no site id');

  const membershipNotes: string[] = [];
  for (const owner of validated.owners) {
    if (owner.toLowerCase() === validated.owner.toLowerCase()) continue;
    const note = await grantSitePerson(creds, siteId, owner, 'owner');
    if (note) membershipNotes.push(note);
  }
  for (const member of validated.members) {
    const note = await grantSitePerson(creds, siteId, member, 'write');
    if (note) membershipNotes.push(note);
  }

  return {
    groupId: '',
    siteId,
    webUrl: site.webUrl ?? webUrl,
    displayName: site.displayName ?? validated.displayName,
    name: validated.name,
    visibility: validated.visibility,
    ...(membershipNotes.length > 0 ? { membershipNotes } : {}),
  };
}

const REFUSE_STATUS_URL =
  'Graph site create returned a status URL that is not a trusted provisioning operation for this tenant; refusing to follow it, and no site was deleted';

export type ProvisionStatusTarget = {
  kind: 'graph' | 'sharepoint';
  url: string;
  host: string;
};

/** The tenant root `{label}.sharepoint.com`, never `-my` or `-admin` (those are not the site host). */
function tenantSharePointLabel(sharePointHost: string): string | null {
  const host = sharePointHost.trim().toLowerCase().replace(/\.+$/, '');
  if (!SHAREPOINT_TENANT_HOST.test(host)) return null;
  const label = host.slice(0, -'.sharepoint.com'.length);
  if (label.endsWith('-my') || label.endsWith('-admin')) return null;
  return label;
}

function pathHasDotSegment(pathname: string): boolean {
  return pathname.split('/').some((seg) => seg !== '' && isDotSegment(seg));
}

function isGraphOperationPath(pathname: string): boolean {
  return /getoperationstatus/i.test(pathname) || /\/operations(?:\/|$)/i.test(pathname);
}

function isSharePointOperationPath(pathname: string): boolean {
  if (!pathname.startsWith('/_api/')) return false;
  return /operation/i.test(pathname) || /\/spsitemanager\/status(?:\/|$)/i.test(pathname);
}

/**
 * A provisioning status URL may be followed only when it is https, has no userinfo,
 * uses port 443, has no `.` or `..` segment, and the host is Graph or this tenant's
 * SharePoint host (or that host's `-admin` twin). Graph paths must be an operation.
 * SharePoint paths must be `/_api/` and name an operation (or SPSiteManager status),
 * so a site page is never fetched. Any other host, including another tenant or a
 * suffix lookalike, is refused.
 */
export function classifyProvisionStatusUrl(
  raw: string,
  sharePointHost: string,
): ProvisionStatusTarget | null {
  if (!raw || raw.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
  if (url.port !== '' && url.port !== '443') return null;
  if (pathHasDotSegment(url.pathname)) return null;
  const host = url.hostname.toLowerCase();
  if (host === 'graph.microsoft.com') {
    if (!isGraphOperationPath(url.pathname)) return null;
    return { kind: 'graph', url: url.toString(), host };
  }
  const label = tenantSharePointLabel(sharePointHost);
  if (!label) return null;
  const siteHost = `${label}.sharepoint.com`;
  const adminHost = `${label}-admin.sharepoint.com`;
  if (host !== siteHost && host !== adminHost) return null;
  if (!isSharePointOperationPath(url.pathname)) return null;
  return { kind: 'sharepoint', url: url.toString(), host };
}

function classifyGraphSiteRead(raw: string): string | null {
  if (!raw || raw.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
  if (url.port !== '' && url.port !== '443') return null;
  if (url.hostname.toLowerCase() !== 'graph.microsoft.com') return null;
  if (pathHasDotSegment(url.pathname) || !/\/sites\//i.test(url.pathname)) return null;
  return url.toString();
}

function siteUrlMatches(got: string, expected: string): boolean {
  try {
    const a = new URL(got);
    const b = new URL(expected);
    if (a.protocol !== 'https:' || b.protocol !== 'https:') return false;
    if (a.hostname.toLowerCase() !== b.hostname.toLowerCase()) return false;
    const norm = (pathname: string) => {
      let decoded = pathname;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        decoded = pathname;
      }
      return decoded.replace(/\/+$/, '').toLowerCase();
    };
    return norm(a.pathname) === norm(b.pathname);
  } catch {
    return false;
  }
}

function acceptCreatedSite(site: GraphSite, expectedWebUrl: string): GraphSite {
  if (!site.id) throw new SafetyError('Graph site create returned no site id; no site was deleted');
  if (site.webUrl && !siteUrlMatches(site.webUrl, expectedWebUrl)) {
    throw new SafetyError(
      'Graph returned a site whose URL does not match the site that was requested; it was not deleted',
    );
  }
  return { ...site, webUrl: site.webUrl ?? expectedWebUrl };
}

async function drain(res: Response): Promise<void> {
  if (!res.bodyUsed) await res.text().catch(() => '');
}

type OperationPhase = 'site' | 'done' | 'wait' | 'fail' | 'unknown';

function operationPhase(body: unknown): OperationPhase {
  if (!body || typeof body !== 'object') return 'unknown';
  const record = body as Record<string, unknown>;
  const status = typeof record.status === 'string' ? record.status.trim() : '';
  if (status) {
    if (/^(failed|error|canceled|cancelled)$/i.test(status)) return 'fail';
    if (/^(succeeded|completed|success)$/i.test(status)) return 'done';
    if (/^(notstarted|running|inprogress|queued|pending|waiting)$/i.test(status)) return 'wait';
    return 'unknown';
  }
  if (typeof record.id === 'string' && (typeof record.webUrl === 'string' || record.siteCollection))
    return 'site';
  return 'unknown';
}

async function readSiteByPath(creds: TenantCreds, path: string): Promise<GraphSite | null> {
  const res = await graphFetch(creds, path, { redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) {
    await drain(res);
    throw new SafetyError(
      'Graph site lookup redirected; refusing to follow it, and no site was deleted',
    );
  }
  if (res.status === 200 || res.status === 201) {
    const site = (await res.json().catch(() => null)) as GraphSite | null;
    return site?.id ? site : null;
  }
  await drain(res);
  return null;
}

const GRAPH_SITE_ID =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.sharepoint\.com,[0-9a-f-]{36},[0-9a-f-]{36}$/i;

async function siteFromCompletedOperation(
  creds: TenantCreds,
  body: unknown,
  expectedWebUrl: string,
): Promise<GraphSite | null> {
  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const resourceLocation =
    typeof record.resourceLocation === 'string' ? record.resourceLocation : '';
  const resourceId = typeof record.resourceId === 'string' ? record.resourceId : '';
  if (resourceLocation) {
    const graphUrl = classifyGraphSiteRead(resourceLocation);
    if (graphUrl) {
      const site = await readSiteByPath(creds, graphUrl);
      if (site) return acceptCreatedSite(site, expectedWebUrl);
    } else if (!siteUrlMatches(resourceLocation, expectedWebUrl)) {
      throw new SafetyError(
        'Graph site create finished for a different URL than the one requested; it was not deleted',
      );
    }
  }
  if (GRAPH_SITE_ID.test(resourceId)) {
    const site = await readSiteByPath(creds, `/sites/${encodeURIComponent(resourceId)}`);
    if (site) return acceptCreatedSite(site, expectedWebUrl);
  }
  const byUrl = await readSiteByPath(creds, resolveSiteGraphPath(expectedWebUrl));
  return byUrl ? acceptCreatedSite(byUrl, expectedWebUrl) : null;
}

type StatusPoll =
  | { ok: true; response: Response; target: ProvisionStatusTarget; sharePointAuthFailed: boolean }
  | { ok: false };

/** GET a status URL with redirect:"manual", re-checking every hop. The Graph token is only sent to Graph. */
async function fetchProvisionStatus(
  creds: TenantCreds,
  start: ProvisionStatusTarget,
  sharePointHost: string,
): Promise<StatusPoll> {
  let current = start;
  for (let hop = 0; hop <= PROVISION_STATUS_HOPS; hop++) {
    let token: string;
    try {
      token =
        current.kind === 'graph'
          ? await getAppToken(creds)
          : await getAppToken(creds, `https://${current.host}/.default`);
    } catch {
      if (current.kind === 'sharepoint') return { ok: false };
      throw new SafetyError(
        'Graph token request failed while waiting for site create; no site was deleted',
      );
    }
    let response: Response;
    try {
      response = await fetch(current.url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      if (current.kind === 'sharepoint') return { ok: false };
      throw new SafetyError('Graph site-create status request failed; no site was deleted');
    }
    if (response.status < 300 || response.status >= 400) {
      const sharePointAuthFailed =
        current.kind === 'sharepoint' && (response.status === 401 || response.status === 403);
      return { ok: true, response, target: current, sharePointAuthFailed };
    }
    const loc = response.headers.get('location') ?? '';
    await drain(response);
    if (hop === PROVISION_STATUS_HOPS) {
      throw new SafetyError(
        'Graph site create status redirected too many times; refusing to follow further, and no site was deleted',
      );
    }
    let absolute: string;
    try {
      absolute = new URL(loc, current.url).toString();
    } catch {
      throw new SafetyError(REFUSE_STATUS_URL);
    }
    const next = classifyProvisionStatusUrl(absolute, sharePointHost);
    if (!next) throw new SafetyError(REFUSE_STATUS_URL);
    current = next;
  }
  throw new SafetyError(
    'Graph site create status redirected too many times; refusing to follow further, and no site was deleted',
  );
}

async function waitForKnownSite(
  creds: TenantCreds,
  webUrl: string,
  deadline: number,
  sleepMs: number,
): Promise<GraphSite | null> {
  let tried = false;
  while (!tried || Date.now() < deadline) {
    tried = true;
    const site = await readSiteByPath(creds, resolveSiteGraphPath(webUrl));
    if (site) return acceptCreatedSite(site, webUrl);
    if (Date.now() >= deadline) break;
    await sleep(sleepMs);
  }
  return null;
}

async function readCreatedSite(
  creds: TenantCreds,
  res: Response,
  timing?: { timeoutMs?: number; sleepMs?: number; sharePointHost?: string; webUrl?: string },
): Promise<GraphSite> {
  const timeoutMs = timing?.timeoutMs ?? 180_000;
  const sleepMs = timing?.sleepMs ?? 2_000;
  const sharePointHost = timing?.sharePointHost ?? '';
  const webUrl = timing?.webUrl ?? '';
  if (!webUrl.startsWith('https://') || !sharePointHost) {
    throw new SafetyError(
      'sharePointHost is required for a communication or sts site and must be a hostname',
    );
  }
  const location = res.headers.get('location') ?? '';
  if (res.status === 200 || res.status === 201) {
    const site = (await res.json().catch(() => null)) as GraphSite | null;
    if (site?.id) return acceptCreatedSite(site, webUrl);
  }
  const followable =
    res.status === 202 ||
    res.status === 200 ||
    res.status === 201 ||
    (res.status >= 300 && res.status < 400);
  if (followable && location) {
    await drain(res);
    const initial = classifyProvisionStatusUrl(location, sharePointHost);
    if (!initial) throw new SafetyError(REFUSE_STATUS_URL);
    const deadline = Date.now() + timeoutMs;
    let current = initial;
    let lastStatus = res.status;
    while (Date.now() < deadline) {
      const poll = await fetchProvisionStatus(creds, current, sharePointHost);
      if (!poll.ok) break;
      current = poll.target;
      lastStatus = poll.response.status;
      if (poll.sharePointAuthFailed) {
        await drain(poll.response);
        break;
      }
      if (poll.response.status === 202 || poll.response.status === 204) {
        await drain(poll.response);
        await sleep(sleepMs);
        continue;
      }
      if (poll.response.status >= 200 && poll.response.status < 300) {
        const body = await poll.response.json().catch(() => null);
        const phase = operationPhase(body);
        if (phase === 'fail')
          throw new SafetyError('Graph site create failed; no site was deleted');
        if (phase === 'site') return acceptCreatedSite(body as GraphSite, webUrl);
        if (phase === 'done') {
          const site = await siteFromCompletedOperation(creds, body, webUrl);
          if (site) return site;
        }
        await sleep(sleepMs);
        continue;
      }
      await drain(poll.response);
      await sleep(sleepMs);
    }
    const site = await waitForKnownSite(creds, webUrl, deadline, sleepMs);
    if (site) return site;
    throw new SafetyError(
      `Timed out after ${timeoutMs}ms waiting for Graph site create (last HTTP ${lastStatus}); no site was deleted`,
    );
  }
  const text = res.bodyUsed ? '' : await res.text().catch(() => '');
  throw new Error(`Graph POST /beta/sites → HTTP ${res.status}: ${text.slice(0, 300)}`);
}

/** Add group members after the site exists. Failures are notes; the group is not deleted. */
async function addGroupMembers(
  creds: TenantCreds,
  groupId: string,
  memberIds: string[],
): Promise<string[]> {
  const notes: string[] = [];
  for (const id of memberIds) {
    const path = `/groups/${encodeURIComponent(groupId)}/members/$ref`;
    const res = await graphFetch(creds, path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        '@odata.id': `https://graph.microsoft.com/v1.0/directoryObjects/${id}`,
      }),
    });
    if (res.ok || res.status === 204 || res.status === 201) {
      await res.text().catch(() => '');
      continue;
    }
    const text = await res.text().catch(() => '');
    if ((res.status === 400 || res.status === 409) && /already exist/i.test(text)) continue;
    notes.push(
      `member ${id} was not added (HTTP ${res.status}); the site was still created and was not deleted`,
    );
  }
  return notes;
}

/** Grant one person on a site this app just created. A failure does not delete the site. */
async function grantSitePerson(
  creds: TenantCreds,
  siteId: string,
  person: string,
  role: 'owner' | 'write',
): Promise<string | null> {
  const user = person.includes('@') ? { email: person } : { id: person };
  const path = `/sites/${encodeURIComponent(siteId)}/permissions`;
  const res = await graphFetch(creds, path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roles: [role], grantedToIdentities: [{ user }] }),
  });
  if (res.ok || res.status === 201 || res.status === 200 || res.status === 204) {
    await res.text().catch(() => '');
    return null;
  }
  const text = await res.text().catch(() => '');
  if ((res.status === 400 || res.status === 409) && /already exist/i.test(text)) return null;
  return `${role} ${person} was not added (HTTP ${res.status}); the site was still created and was not deleted`;
}

// ─── Site delete (group-backed soft-delete) ───────────────────────────────────

/** Soft-delete recovery window wording returned to callers (never claim permanent purge). */
export const GROUP_SITE_SOFT_DELETE_NOTE =
  'soft-deleted (Microsoft 365 group deleted; SharePoint site is recoverable for approximately 30 days — not a permanent purge)';

export type ValidatedDeleteSite = {
  groupId: string;
  confirmName: string;
  confirmSiteUrl: string;
};

export type GraphGroupIdentity = {
  id?: string;
  displayName?: string;
  groupTypes?: string[];
  mailNickname?: string;
};

export type DeleteSiteResult = {
  groupId: string;
  displayName: string;
  siteUrl: string;
  softDeleted: true;
  status: string;
};

/**
 * Normalize a site webUrl for confirmation compare.
 * Only trailing slashes are stripped (plus trim). Scheme/host/path case and
 * other URL differences remain significant.
 */
export function normalizeSiteUrlForConfirm(url: string): string {
  return (url ?? '').trim().replace(/\/+$/, '');
}

/**
 * Pure arg validation for sharepoint_delete_site — no Graph calls.
 * Requires group_id, exact confirm_name, and exact confirm_site_url.
 */
export function validateDeleteSiteArgs(args: {
  group_id?: string;
  confirm_name?: string;
  confirm_site_url?: string;
}): ValidatedDeleteSite {
  const groupId = (args.group_id ?? '').trim();
  const confirmName = (args.confirm_name ?? '').trim();
  const confirmSiteUrl = (args.confirm_site_url ?? '').trim();

  if (!groupId) {
    throw new SafetyError('group_id is required');
  }
  if (!confirmName) {
    throw new SafetyError(
      'confirm_name is required and must exactly match the Unified group displayName',
    );
  }
  if (!confirmSiteUrl) {
    throw new SafetyError(
      'confirm_site_url is required and must exactly match the group root site webUrl',
    );
  }

  return { groupId, confirmName, confirmSiteUrl };
}

/**
 * Prove the Graph group is a Unified M365 group and displayName matches confirm_name exactly.
 */
export function assertGroupMatchesDeleteConfirmation(
  group: GraphGroupIdentity,
  confirmed: ValidatedDeleteSite,
): void {
  const types = Array.isArray(group.groupTypes) ? group.groupTypes : [];
  if (!types.includes('Unified')) {
    throw new SafetyError(
      `group ${confirmed.groupId} is not a Unified Microsoft 365 group ` +
        `(groupTypes=${JSON.stringify(types)}); refusing delete_site`,
    );
  }
  const actualName = (group.displayName ?? '').trim();
  if (actualName !== confirmed.confirmName) {
    throw new SafetyError(
      `confirm_name mismatch: expected '${confirmed.confirmName}' but group displayName is '${actualName || '?'}'`,
    );
  }
  if (group.id && group.id !== confirmed.groupId) {
    throw new SafetyError(
      `group id mismatch: requested '${confirmed.groupId}' but Graph returned '${group.id}'`,
    );
  }
}

/**
 * Require root site webUrl to match confirm_site_url (trailing-slash-normalized only).
 * Returns the Graph webUrl (trimmed) for the response payload.
 */
export function assertRootSiteUrlMatches(
  site: { webUrl?: string | null },
  confirmSiteUrl: string,
): string {
  const actual = (site.webUrl ?? '').trim();
  if (!actual) {
    throw new SafetyError('group root site has no webUrl; refusing delete_site');
  }
  const want = normalizeSiteUrlForConfirm(confirmSiteUrl);
  const got = normalizeSiteUrlForConfirm(actual);
  if (got !== want) {
    throw new SafetyError(
      `confirm_site_url mismatch: expected '${confirmSiteUrl}' but root site webUrl is '${actual}'`,
    );
  }
  return actual;
}

/**
 * Soft-delete a **group-backed** SharePoint site by deleting its Unified M365 group.
 *
 * Safety order (must not DELETE on any failure):
 *   1. GET /groups/{id}?$select=id,displayName,groupTypes — Unified + exact displayName
 *   2. GET /groups/{id}/sites/root — exact webUrl (trailing slash only normalized), and the
 *      root site must pass the tenant's site allowlist (when one is set)
 *   3. DELETE /groups/{id} only after both checks pass
 *
 * Result is always described as soft-delete (~30-day recovery), never permanent purge.
 * Does not support standalone communication sites.
 */
export async function deleteSite(
  creds: TenantCreds,
  validated: ValidatedDeleteSite,
): Promise<DeleteSiteResult> {
  const groupPath =
    `/groups/${encodeURIComponent(validated.groupId)}` +
    `?$select=id,displayName,groupTypes,mailNickname`;

  const groupRes = await graphFetch(creds, groupPath);
  if (!groupRes.ok) {
    const text = await groupRes.text().catch(() => '');
    throw new Error(`Graph GET ${groupPath} → HTTP ${groupRes.status}: ${text.slice(0, 300)}`);
  }
  const group = (await groupRes.json()) as GraphGroupIdentity;
  assertGroupMatchesDeleteConfirmation(group, validated);

  const rootPath = `/groups/${encodeURIComponent(validated.groupId)}/sites/root`;
  const rootRes = await graphFetch(creds, rootPath);
  if (!rootRes.ok) {
    const text = await rootRes.text().catch(() => '');
    throw new Error(`Graph GET ${rootPath} → HTTP ${rootRes.status}: ${text.slice(0, 300)}`);
  }
  const rootSite = (await rootRes.json()) as GraphSite;
  const siteUrl = assertRootSiteUrlMatches(rootSite, validated.confirmSiteUrl);
  assertSiteAllowed(creds, rootSite);

  const deletePath = `/groups/${encodeURIComponent(validated.groupId)}`;
  const delRes = await graphFetch(creds, deletePath, { method: 'DELETE' });
  if (!delRes.ok && delRes.status !== 204) {
    const text = await delRes.text().catch(() => '');
    throw new Error(`Graph DELETE ${deletePath} → HTTP ${delRes.status}: ${text.slice(0, 300)}`);
  }
  // Drain body if any (204 typically empty)
  await delRes.text().catch(() => '');

  const displayName = (group.displayName ?? validated.confirmName).trim();
  return {
    groupId: validated.groupId,
    displayName,
    siteUrl,
    softDeleted: true,
    status: GROUP_SITE_SOFT_DELETE_NOTE,
  };
}
