/**
 * Authorization, CSRF, pre-body size checks, and content-free audit logging
 * for PageForge 2.0 routes (D03, Decision 3).
 *
 * Decision 3: Any signed-in tenant user (real Keycloak session, strictly excluding
 * read-only `operator: true` and `viewerOnly: true` sessions) can view, organize
 * folders, download, edit/save diagrams, and restore revisions.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '../auth';
import type { PulseUser } from '../auth-types';
import { PageforgeError } from './store';

export const CSRF_HEADER = 'x-pulse-csrf';

export interface PageforgeActor {
  id: string;
  label: string;
}

export function checkTenantUser(
  user: PulseUser | undefined,
  opts: { write?: boolean } = {},
): PageforgeActor {
  if (!user?.id) {
    throw new PageforgeError(401, 'unauthorized', 'Sign in required');
  }
  if (opts.write && (user.operator === true || user.viewerOnly === true)) {
    throw new PageforgeError(403, 'forbidden', 'Read-only sessions cannot modify PageForge assets');
  }
  return {
    id: user.id,
    label: user.email || user.name || user.id,
  };
}

export function verifyCsrf(req: Request, allowedOrigin?: string): void {
  if ((req.headers.get(CSRF_HEADER) ?? '').trim() !== '1') {
    throw new PageforgeError(403, 'csrf', `Missing ${CSRF_HEADER}: 1 header`);
  }
  const reqOrigin = req.headers.get('origin');
  const referer = req.headers.get('referer');
  const expectedHost = allowedOrigin
    ? safeHost(allowedOrigin)
    : (req.headers.get('x-forwarded-host') || req.headers.get('host') || '').trim().toLowerCase();
  if (!expectedHost) {
    throw new PageforgeError(403, 'csrf', 'Cannot verify request origin');
  }
  if (reqOrigin) {
    if (safeHost(reqOrigin) !== expectedHost) {
      throw new PageforgeError(403, 'csrf', 'Cross-origin write refused');
    }
    return;
  }
  if (referer && safeHost(referer) !== expectedHost) {
    throw new PageforgeError(403, 'csrf', 'Cross-origin referer refused');
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

/** Reject oversized requests based on Content-Length BEFORE reading or parsing body. */
export function checkContentLength(req: Request, maxBytes: number): void {
  const raw = req.headers.get('content-length');
  if (!raw) return;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new PageforgeError(400, 'invalid_length', 'Invalid Content-Length header');
  }
  if (n > maxBytes) {
    throw new PageforgeError(413, 'too_large', `Request body exceeds ${maxBytes} bytes`);
  }
}

/**
 * Authorize a PageForge API request (and enforce CSRF + Content-Length on writes)
 * BEFORE reading the request body.
 */
export async function authorizePageforge(
  req: NextRequest | Request,
  opts: { write?: boolean; maxBytes?: number; publicUrl?: string } = {},
): Promise<PageforgeActor> {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  const actor = checkTenantUser(user, { write: opts.write });
  if (opts.write) {
    verifyCsrf(req, opts.publicUrl);
  }
  if (opts.maxBytes !== undefined) {
    checkContentLength(req, opts.maxBytes);
  }
  return actor;
}

/** Emit a content-free audit log line strictly after a successful object-store write. */
export function auditPageforge(event: {
  action: string;
  kind: 'folders' | 'diagrams' | 'mermaid';
  assetId?: string;
  revId?: string;
  actor: string;
}): void {
  console.info(
    JSON.stringify({
      ts: new Date().toISOString(),
      event: 'pageforge.write',
      action: event.action,
      kind: event.kind,
      ...(event.assetId ? { assetId: event.assetId } : {}),
      ...(event.revId ? { revId: event.revId } : {}),
      actor: event.actor,
    }),
  );
}

export function pageforgeErrorResponse(err: unknown): NextResponse {
  if (err instanceof PageforgeError) {
    return NextResponse.json(
      {
        error: err.message,
        code: err.code,
        ...(err.details ? err.details : {}),
      },
      { status: err.status },
    );
  }
  console.error('PageForge route error:', err);
  return NextResponse.json(
    { error: 'PageForge request failed', code: 'internal' },
    { status: 500 },
  );
}

export async function readJsonBounded(
  req: Request,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  checkContentLength(req, maxBytes);
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new PageforgeError(413, 'too_large', `Request body exceeds ${maxBytes} bytes`);
  }
  try {
    const parsed = JSON.parse(text || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new PageforgeError(400, 'invalid_json', 'Body must be a JSON object');
  }
}
