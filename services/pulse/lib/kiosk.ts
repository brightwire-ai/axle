/**
 * Kiosk bundles are tenant content (PRD 22.1): built by the tenant content
 * repo's CI and published to gs://<tenant>-dashboards/kiosk/<bundleId>@<sha>/.
 * Nothing under public/kiosk exists in this image any more. The framework
 * serves the files through /kiosk/<bundleId>[@<sha>]/<path> from the bucket
 * so the sandboxed iframe keeps a same-site URL and the CORS/CORP headers.
 *
 * `kiosk/<bundleId>/current` holds the sha the unpinned form follows; content
 * CI writes it after a successful publish.
 */
import { getDashboardsBucket, withObjectRetry } from '@/lib/objects';
import { BUNDLE_SHA_RE, type KioskRef, kioskContentType, kioskObjectKey } from './kiosk-paths';

export * from './kiosk-paths';

const currentCache = new Map<string, { sha: string; exp: number }>();
const CURRENT_TTL_MS = 60_000;

/** Resolve the sha an unpinned bundle reference points at (kiosk/<id>/current). */
export async function resolveCurrentSha(bundleId: string): Promise<string | null> {
  const hit = currentCache.get(bundleId);
  if (hit && hit.exp > Date.now()) return hit.sha;
  const file = getDashboardsBucket().file(`kiosk/${bundleId}/current`);
  const [exists] = await withObjectRetry(() => file.exists());
  if (!exists) return null;
  const [buf] = await withObjectRetry(() => file.download());
  const sha = buf.toString('utf8').trim();
  if (!BUNDLE_SHA_RE.test(sha)) return null;
  currentCache.set(bundleId, { sha, exp: Date.now() + CURRENT_TTL_MS });
  return sha;
}

/** Fetch one bundle file. Null when the object (or the bundle) does not exist. */
export async function readKioskFile(
  ref: KioskRef,
): Promise<{ body: Buffer; contentType: string; sha: string } | null> {
  const contentType = kioskContentType(ref.file);
  if (!contentType) return null;
  const sha = ref.sha ?? (await resolveCurrentSha(ref.bundleId));
  if (!sha) return null;
  const file = getDashboardsBucket().file(kioskObjectKey({ ...ref, sha }));
  const [exists] = await withObjectRetry(() => file.exists());
  if (!exists) return null;
  const [body] = await withObjectRetry(() => file.download());
  return { body, contentType, sha };
}
