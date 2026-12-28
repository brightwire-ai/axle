/**
 * Pure kiosk path helpers shared by the client renderer and the server route.
 * No bucket access here (client components import this module).
 */
import { extname } from 'node:path';

export const BUNDLE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const BUNDLE_SHA_RE = /^[0-9a-f]{7,64}$/;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface KioskRef {
  bundleId: string;
  sha?: string;
  /** Relative file path inside the bundle (index.html when omitted). */
  file: string;
}

/** Parse the URL path segments after /kiosk/. Returns null on anything unsafe. */
export function parseKioskPath(segments: string[]): KioskRef | null {
  if (!segments.length) return null;
  const [head, ...rest] = segments;
  const at = head.indexOf('@');
  const bundleId = at === -1 ? head : head.slice(0, at);
  const sha = at === -1 ? undefined : head.slice(at + 1);
  if (!BUNDLE_ID_RE.test(bundleId)) return null;
  if (sha !== undefined && !BUNDLE_SHA_RE.test(sha)) return null;
  // A rewritten bare "/" arrives as /kiosk/<bundle>/ (one trailing empty segment): that is the bundle's
  // index.html (charts/axle-spoke edge.rewrites; GKE's URLRewrite is ReplacePrefixMatch-only). An empty
  // segment anywhere else stays a rejection.
  const tail = rest.length && rest[rest.length - 1] === '' ? rest.slice(0, -1) : rest;
  const parts = tail.length ? tail : ['index.html'];
  for (const p of parts) {
    if (!SEGMENT_RE.test(p) || p === '.' || p === '..') return null;
  }
  return { bundleId, sha, file: parts.join('/') };
}

/** Bucket object key for a resolved ref. */
export function kioskObjectKey(ref: KioskRef & { sha: string }): string {
  return `kiosk/${ref.bundleId}@${ref.sha}/${ref.file}`;
}

export function kioskSrc(bundleId: string, sha?: string): string {
  return sha ? `/kiosk/${bundleId}@${sha}/index.html` : `/kiosk/${bundleId}/index.html`;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

export function kioskContentType(file: string): string | null {
  return MIME[extname(file).toLowerCase()] ?? null;
}
