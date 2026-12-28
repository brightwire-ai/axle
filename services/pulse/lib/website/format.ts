/**
 * Small pure helpers shared by the Website review page (plan 2.4). No React,
 * no fetch: unit-tested in lib/__tests__/website.test.ts.
 */

/** First 8 characters of a commit SHA, or "unknown". */
export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 8) : 'unknown';
}

/** Absolute URL for a site route on an https host; null when either is unknown (no link offered). */
export function routeUrl(
  base: string | null | undefined,
  route: string | null | undefined,
): string | null {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!base || !route || !route.startsWith('/') || route.startsWith('//')) return null;
  return `${base.replace(/\/+$/, '')}${route}`;
}

/** Same commit, tolerant of short and long forms (7-40 hex). */
export function sameSha(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  const n = Math.min(x.length, y.length);
  return n >= 7 && x.slice(0, n) === y.slice(0, n);
}

/** Human time in UTC; "unknown" when missing or unparsable (never reconstructed). */
export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return 'unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
