/**
 * CSRF check for Pulse's state-changing route handlers (HP02 decisions). Next server actions compare Origin with
 * Host themselves; route handlers do not, so this does the same, more strictly:
 *   - the browser's Origin must be the canonical Pulse origin (PULSE_PUBLIC_URL), or the request's own origin
 *     when no public URL is configured
 *   - Sec-Fetch-Site, when sent, must be same-origin
 *   - the body must be JSON (a cross-site form cannot send application/json without a CORS preflight, which Pulse
 *     never answers)
 * The Auth.js session cookie is SameSite=Lax as well; this does not rely on it.
 */
export function sameOriginJson(req: Request, publicUrl: string | null | undefined): string | null {
  const origin = req.headers.get('origin');
  if (!origin) return 'missing Origin header';
  let expected: string;
  try {
    expected = new URL(publicUrl || req.url).origin;
  } catch {
    return 'no canonical origin';
  }
  if (origin !== expected) return 'cross-origin request';
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return 'cross-site request';
  const type = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') return 'content type must be application/json';
  return null;
}
