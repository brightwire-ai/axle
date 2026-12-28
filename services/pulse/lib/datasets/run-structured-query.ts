import type { PulseUser } from '@/lib/auth-types';
import {
  checkDatasetAudience,
  DATASET_AUDIENCE_FORBIDDEN_CODE,
  isAudienceRestricted,
  isDatasetPubliclyReadable,
} from '@/lib/datasets/audience';
import { runStructuredQuery, type StructuredQuery } from '@/lib/datasets/duck';
import { getDatasetManifest, getDatasetSource } from '@/lib/datasets/resolve';

export interface RunNamedDatasetQueryOptions {
  /** Signed-in caller whose groups/roles are checked against the dataset's audience policy. */
  user?: PulseUser;
  /** Unauthenticated public/kiosk token path: requires publicSafe: true and unrestricted audience. */
  publicAccess?: boolean;
}

export type NamedDatasetQueryResult =
  | { ok: true; name: string; rows: Record<string, unknown>[]; rowCount: number }
  | { ok: false; notFound: true }
  | { ok: false; forbidden: true; code: typeof DATASET_AUDIENCE_FORBIDDEN_CODE };

/**
 * Shared dataset structured-query path used by both authed and public query
 * routes: resolve manifest → enforce audience → source → DuckDB.
 */
export async function runNamedDatasetQuery(
  name: string,
  query: StructuredQuery,
  opts: RunNamedDatasetQueryOptions = {},
): Promise<NamedDatasetQueryResult> {
  const manifest = await getDatasetManifest(name);
  if (!manifest) {
    return { ok: false, notFound: true };
  }

  if (opts.publicAccess === true) {
    if (!isDatasetPubliclyReadable(manifest)) {
      return { ok: false, forbidden: true, code: DATASET_AUDIENCE_FORBIDDEN_CODE };
    }
  } else if (opts.user !== undefined) {
    const decision = checkDatasetAudience(manifest, opts.user);
    if (!decision.allowed) {
      return { ok: false, forbidden: true, code: decision.code };
    }
  } else if (isAudienceRestricted(manifest.audience)) {
    // Fail closed when a caller omits user context on a restricted dataset.
    return { ok: false, forbidden: true, code: DATASET_AUDIENCE_FORBIDDEN_CODE };
  }

  const { sourceUrl, accessToken } = await getDatasetSource(manifest);
  // getDatasetSource already asserts a managed spoke-bucket source (gs:// or az://).
  const rows = await runStructuredQuery(sourceUrl, manifest.format, query, {
    accessToken: accessToken,
  });
  return { ok: true, name, rows, rowCount: rows.length };
}
