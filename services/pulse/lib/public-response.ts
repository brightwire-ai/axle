import { NextResponse } from 'next/server';

/**
 * Shared helpers for unauthenticated /api/public + /public responses.
 * Keep error bodies generic — never leak stacks, tokens, paths, or WI secrets.
 */

export const PUBLIC_ROBOTS_TAG = 'noindex, nofollow';

export type PublicErrorCode =
  | 'Not found'
  | 'Invalid request'
  | 'Unauthorized'
  | 'Forbidden'
  | 'Query failed'
  | 'Too many requests'
  | 'Timeout';

/** Apply public-safe response headers. Never set cookies; never echo x-pulse-*. */
export function applyPublicHeaders(res: NextResponse): NextResponse {
  res.headers.set('X-Robots-Tag', PUBLIC_ROBOTS_TAG);
  res.headers.set('Cache-Control', 'no-store');
  // Strip any accidental set-cookie (public surface must stay cookieless).
  res.headers.delete('set-cookie');
  return res;
}

export function publicJson(
  body: unknown,
  init?: { status?: number; headers?: HeadersInit },
): NextResponse {
  const res = NextResponse.json(body, {
    status: init?.status ?? 200,
    headers: init?.headers,
  });
  return applyPublicHeaders(res);
}

export function publicError(
  status: number,
  error: PublicErrorCode | string = 'Invalid request',
): NextResponse {
  // Only allow known-safe short messages through; collapse anything else.
  const safe =
    error === 'Not found' ||
    error === 'Invalid request' ||
    error === 'Unauthorized' ||
    error === 'Forbidden' ||
    error === 'Query failed' ||
    error === 'Too many requests' ||
    error === 'Timeout'
      ? error
      : 'Invalid request';
  return publicJson({ error: safe }, { status });
}

const MAX_PUBLIC_RESULT_BYTES = 5 * 1024 * 1024; // ~5MB serialized

export function enforceResultByteCap(
  payload: unknown,
  maxBytes = MAX_PUBLIC_RESULT_BYTES,
): { ok: true; body: unknown } | { ok: false; tooLarge: true } {
  let json: string;
  try {
    json = JSON.stringify(payload);
  } catch {
    return { ok: false, tooLarge: true };
  }
  // UTF-16 length is a close upper bound; prefer byte length when Buffer exists.
  const bytes = typeof Buffer !== 'undefined' ? Buffer.byteLength(json, 'utf8') : json.length * 2;
  if (bytes > maxBytes) return { ok: false, tooLarge: true };
  return { ok: true, body: payload };
}

export { MAX_PUBLIC_RESULT_BYTES };

/** Race a promise against a timeout; rejects with name TimeoutError. */
export function withTimeout<T>(promise: Promise<T>, ms: number, label = 'operation'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out`);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
