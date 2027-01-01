import { isDashboardsV2Enabled } from '@/lib/modules';
import { getDashboardsBucket, type ObjectFile, withObjectRetry } from '@/lib/objects';
import { ContentValidationError, validateAgainstSchema } from '@/lib/schema';
import { getDefaultHubDashboard, loadDefaultHubDashboards } from './defaults';
import { type AnyDashboard, assertValidDashboardDocument } from './document';
import type { DashboardSpec } from './types';
import { isDashboardV2 } from './v2/types';
import { validateDashboardV2 } from './v2/validate';
import { normalizeDashboardInput, validateDashboard } from './validate';

export { type AnyDashboard, assertValidDashboardDocument };

/**
 * Dashboard storage (Phase 1) — GCS-backed, mirroring the PageForge pattern.
 *
 * Object layout (bucket = PULSE_DASHBOARDS_BUCKET):
 *   dashboards/shared/<section>/<id>.json
 *   dashboards/private/<owner-sub>/<section>/<id>.json
 *   dashboards/public/<shareToken>.json
 *
 * Visibility + ownership are enforced by the API routes using the session;
 * this module is the raw persistence layer. Public docs are token-keyed and
 * intentionally omitted from the default signed-in list.
 */

function getBucket() {
  return getDashboardsBucket();
}

function isNotFoundError(err: unknown): boolean {
  const e = err as { code?: string | number; statusCode?: number } | undefined;
  if (e?.code === 404 || e?.statusCode === 404 || e?.code === 'ENOENT') return true;
  const code = typeof e?.code === 'string' ? e.code : '';
  return code === 'ContainerNotFound' || code === 'BlobNotFound' || code === 'NoSuchKey';
}

function parseDocument(buf: Buffer, objectName: string): AnyDashboard {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf-8'));
  } catch {
    throw new ContentValidationError('pulse-dashboard.v1', ['not valid JSON'], objectName);
  }
  return assertValidDashboardDocument(parsed, objectName);
}

const PREFIX = 'dashboards';

export function sharedKey(section: string, id: string) {
  return `${PREFIX}/shared/${section}/${id}.json`;
}
export function privateKey(owner: string, section: string, id: string) {
  return `${PREFIX}/private/${owner}/${section}/${id}.json`;
}
/** Share tokens are opaque, url-safe; never a path. Guards against traversal. */
export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
export function isValidShareToken(token: unknown): token is string {
  return typeof token === 'string' && SHARE_TOKEN_RE.test(token);
}
export function publicKey(token: string) {
  if (!isValidShareToken(token)) {
    throw new Error('invalid share token');
  }
  return `${PREFIX}/public/${token}.json`;
}

export interface DashboardListItem {
  id: string;
  section: string;
  title: string;
  visibility: 'shared' | 'private' | 'public';
  owner?: string;
  updatedAt?: string;
  /** Document format: v1 grid or v2 document. */
  schema: 'pulse.dashboard.v1' | 'pulse.dashboard.v2';
  /** True when served from the image's built-in Hub defaults (overridable via bucket). */
  builtIn?: boolean;
}

/**
 * List dashboards the caller may see: all shared + the caller's own private.
 * Public share docs are omitted from the default list (pilot: avoid clutter).
 * Returns lightweight metadata (no full panel specs) for the management screen.
 */
export async function listDashboards(ownerSub: string): Promise<{
  items: DashboardListItem[];
  sections: string[];
}> {
  const bucket = getBucket();
  const prefixes = [`${PREFIX}/shared/`, `${PREFIX}/private/${ownerSub}/`];

  const items: DashboardListItem[] = [];
  const sections = new Set<string>();
  const seenShared = new Set<string>();

  for (const prefix of prefixes) {
    let files: ObjectFile[] = [];
    try {
      const [listed] = await withObjectRetry(() => bucket.getFiles({ prefix }));
      files = listed;
    } catch (e) {
      if (isNotFoundError(e)) {
        console.warn(
          `[dashboards] skipping missing prefix ${prefix}: ${e instanceof Error ? e.message : e}`,
        );
        continue;
      }
      throw e;
    }
    for (const file of files) {
      if (!file.name.endsWith('.json')) continue;
      try {
        const [buf] = await withObjectRetry(() => file.download());
        const spec = parseDocument(buf, file.name);
        // Never surface public docs via the signed-in list API.
        if (spec.visibility === 'public') continue;
        if (spec.visibility === 'shared') {
          seenShared.add(`shared:${spec.section}/${spec.id}`);
        }
        items.push({
          id: spec.id,
          section: spec.section,
          title: spec.title,
          visibility: spec.visibility,
          owner: (spec as { owner?: string }).owner,
          updatedAt: (spec as { updatedAt?: string }).updatedAt,
          schema: spec.schema,
        });
        if (spec.section) sections.add(spec.section);
      } catch (e) {
        // Skip unreadable or invalid entries rather than failing the whole list; say why.
        console.warn(`[dashboards] skipping ${file.name}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  // Built-in Hub defaults (Hub mode + dashboardsV2 only): append any not overridden in the bucket.
  for (const spec of loadDefaultHubDashboards()) {
    const sharedId = `shared:${spec.section}/${spec.id}`;
    if (seenShared.has(sharedId)) continue;
    items.push({
      id: spec.id,
      section: spec.section,
      title: spec.title,
      visibility: 'shared',
      updatedAt: (spec as { updatedAt?: string }).updatedAt,
      schema: spec.schema,
      builtIn: true,
    });
    if (spec.section) sections.add(spec.section);
  }

  items.sort(
    (a, b) =>
      (b.updatedAt ? Date.parse(b.updatedAt) : 0) - (a.updatedAt ? Date.parse(a.updatedAt) : 0),
  );
  return { items, sections: [...sections].sort() };
}

function keyFor(
  spec: Pick<DashboardSpec, 'visibility' | 'section' | 'id' | 'shareToken'> & {
    owner?: string;
  },
  ownerSub: string,
) {
  if (spec.visibility === 'public') {
    const token = spec.shareToken;
    if (!token) throw new Error('public dashboards require shareToken');
    return publicKey(token);
  }
  if (spec.visibility === 'private') {
    return privateKey(spec.owner || ownerSub, spec.section, spec.id);
  }
  return sharedKey(spec.section, spec.id);
}

/** Read a single dashboard. Returns null if not found. Caller enforces access. */
export async function getDashboard(
  visibility: 'shared' | 'private',
  section: string,
  id: string,
  ownerSub: string,
): Promise<AnyDashboard | null> {
  const bucket = getBucket();
  const key = visibility === 'private' ? privateKey(ownerSub, section, id) : sharedKey(section, id);
  const file = bucket.file(key);
  let exists = false;
  try {
    [exists] = await withObjectRetry(() => file.exists());
  } catch (e) {
    if (!isNotFoundError(e)) throw e;
  }
  if (exists) {
    const [buf] = await withObjectRetry(() => file.download());
    return parseDocument(buf, key);
  }
  if (visibility === 'shared') {
    return getDefaultHubDashboard(section, id);
  }
  return null;
}

/** Read a public dashboard by share token. Returns null if not found. */
export async function getPublicDashboard(token: string): Promise<AnyDashboard | null> {
  if (!isValidShareToken(token)) return null;
  const bucket = getBucket();
  const file = bucket.file(publicKey(token));
  const [exists] = await withObjectRetry(() => file.exists());
  if (!exists) return null;
  const [buf] = await withObjectRetry(() => file.download());
  return parseDocument(buf, publicKey(token));
}

/**
 * Create or overwrite a public dashboard. Validates before writing.
 * Does not require an owner session subject.
 */
export async function putPublicDashboard(spec: AnyDashboard): Promise<AnyDashboard> {
  if (spec.visibility !== 'public') {
    throw new Error('putPublicDashboard requires visibility=public');
  }
  const v2 = isDashboardV2(spec);
  if (v2 && !isDashboardsV2Enabled()) {
    throw Object.assign(
      new Error('Invalid dashboard: pulse.dashboard.v2 documents need featureFlags.dashboardsV2'),
      { validation: ['dashboardsV2 feature is off'] },
    );
  }
  const errors = v2 ? validateDashboardV2(spec) : validateDashboard(spec);
  if (errors.length) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw Object.assign(new Error('Invalid dashboard: ' + errors.join('; ')), {
      validation: errors,
    });
  }
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const token = spec.shareToken!;
  const now = new Date().toISOString();
  const withMeta: AnyDashboard = {
    ...spec,
    visibility: 'public',
    shareToken: token,
    createdAt: (spec as { createdAt?: string }).createdAt || now,
    updatedAt: now,
  };
  // Strip owner from public docs — not used for access control.
  delete (withMeta as { owner?: string }).owner;
  const schemaErrors = validateAgainstSchema(
    v2 ? 'pulse-dashboard.v2' : 'pulse-dashboard.v1',
    withMeta,
  );
  if (schemaErrors.length) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw Object.assign(new Error('Invalid dashboard: ' + schemaErrors.join('; ')), {
      validation: schemaErrors,
    });
  }

  const bucket = getBucket();
  await withObjectRetry(() =>
    bucket.file(publicKey(token)).save(JSON.stringify(withMeta, null, 2), {
      contentType: 'application/json',
      resumable: false,
    }),
  );
  return withMeta;
}

/** Delete a public dashboard by token. Returns false if missing. */
export async function deletePublicDashboard(token: string): Promise<boolean> {
  if (!isValidShareToken(token)) return false;
  const bucket = getBucket();
  const file = bucket.file(publicKey(token));
  const [exists] = await withObjectRetry(() => file.exists());
  if (!exists) return false;
  await withObjectRetry(() => file.delete());
  return true;
}

export interface PublicDashboardListItem {
  token: string;
  title: string;
  section: string;
  id: string;
  mintedAt?: string;
}

/**
 * List public dashboards for THIS spoke (admin audit). Reads
 * dashboards/public/*.json only — never private/shared trees.
 */
export async function listPublicDashboards(): Promise<PublicDashboardListItem[]> {
  const bucket = getBucket();
  const prefix = `${PREFIX}/public/`;
  const [files] = await withObjectRetry(() => bucket.getFiles({ prefix }));
  const items: PublicDashboardListItem[] = [];

  for (const file of files) {
    if (!file.name.endsWith('.json')) continue;
    try {
      const [buf] = await withObjectRetry(() => file.download());
      const spec = parseDocument(buf, file.name);
      if (spec.visibility !== 'public') continue;
      const token =
        typeof spec.shareToken === 'string' && isValidShareToken(spec.shareToken)
          ? spec.shareToken
          : file.name.slice(prefix.length).replace(/\.json$/, '');
      if (!isValidShareToken(token)) continue;
      items.push({
        token,
        title: spec.title,
        section: spec.section,
        id: spec.id,
        mintedAt: spec.publicMeta?.mintedAt || spec.createdAt || spec.updatedAt,
      });
    } catch (e) {
      console.warn(`[dashboards] skipping ${file.name}: ${e instanceof Error ? e.message : e}`);
    }
  }

  items.sort((a, b) => {
    const ta = a.mintedAt ? Date.parse(a.mintedAt) : 0;
    const tb = b.mintedAt ? Date.parse(b.mintedAt) : 0;
    return tb - ta;
  });
  return items;
}

/**
 * Create or overwrite a dashboard. Validates before writing. Returns the
 * stored spec (with updated timestamps). Caller must have verified the user is
 * allowed to write this (admin / owner). Public visibility routes to publicKey.
 * Missing visibility defaults to private (never auto-public).
 */
export async function putDashboard(spec: AnyDashboard, ownerSub: string): Promise<AnyDashboard> {
  const normalized = normalizeDashboardInput(
    spec as AnyDashboard & Record<string, unknown>,
  ) as AnyDashboard;

  if (normalized.visibility === 'public') {
    return putPublicDashboard(normalized);
  }

  const v2 = isDashboardV2(normalized);
  if (v2 && !isDashboardsV2Enabled()) {
    throw Object.assign(
      new Error('Invalid dashboard: pulse.dashboard.v2 documents need featureFlags.dashboardsV2'),
      { validation: ['dashboardsV2 feature is off'] },
    );
  }
  const errors = v2 ? validateDashboardV2(normalized) : validateDashboard(normalized);
  if (errors.length) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw Object.assign(new Error('Invalid dashboard: ' + errors.join('; ')), {
      validation: errors,
    });
  }

  const now = new Date().toISOString();
  const withMeta: AnyDashboard = {
    ...normalized,
    ...(normalized.visibility === 'private'
      ? { owner: (normalized as { owner?: string }).owner || ownerSub }
      : {}),
    createdAt: (normalized as { createdAt?: string }).createdAt || now,
    updatedAt: now,
  } as AnyDashboard;
  const schemaErrors = validateAgainstSchema(
    v2 ? 'pulse-dashboard.v2' : 'pulse-dashboard.v1',
    withMeta,
  );
  if (schemaErrors.length) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw Object.assign(new Error('Invalid dashboard: ' + schemaErrors.join('; ')), {
      validation: schemaErrors,
    });
  }

  const bucket = getBucket();
  const key = keyFor(withMeta as never, ownerSub);
  const file = bucket.file(key);
  let stored: AnyDashboard | null = null;
  try {
    const [exists] = await withObjectRetry(() => file.exists());
    if (exists) {
      const [buf] = await withObjectRetry(() => file.download());
      stored = parseDocument(buf, key);
    }
  } catch (e) {
    if (!isNotFoundError(e)) throw e;
  }
  const incomingUpdatedAt =
    typeof (normalized as { updatedAt?: string }).updatedAt === 'string'
      ? (normalized as { updatedAt?: string }).updatedAt
      : '';
  if (stored?.updatedAt && incomingUpdatedAt && stored.updatedAt !== incomingUpdatedAt) {
    throw Object.assign(new Error('dashboard was updated concurrently'), { conflict: true });
  }
  await withObjectRetry(() =>
    file.save(JSON.stringify(withMeta, null, 2), {
      contentType: 'application/json',
      resumable: false,
    }),
  );
  return withMeta;
}

/** Delete a dashboard. Caller enforces access. */
export async function deleteDashboard(
  visibility: 'shared' | 'private',
  section: string,
  id: string,
  ownerSub: string,
): Promise<boolean> {
  const bucket = getBucket();
  const key = visibility === 'private' ? privateKey(ownerSub, section, id) : sharedKey(section, id);
  const file = bucket.file(key);
  const [exists] = await withObjectRetry(() => file.exists());
  if (!exists) return false;
  await withObjectRetry(() => file.delete());
  return true;
}
