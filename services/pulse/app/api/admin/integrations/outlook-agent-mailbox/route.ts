import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import {
  ALLOWED_OUTLOOK_PUT_FIELDS,
  findForbiddenCredentialField,
  readOutlookAgentMailboxAnswer,
} from '@/lib/integrations/outlook-agent-mailbox';
import { forwardOutlookAgentMailboxToControlApi } from '@/lib/integrations/outlook-agent-mailbox-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 32 * 1024;
const ALLOWED_KEYS = new Set<string>(ALLOWED_OUTLOOK_PUT_FIELDS);

const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

function gateModeOrFeature(): NextResponse | null {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  return null;
}

function sanitizePutPayload(
  raw: Record<string, unknown>,
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  const forbidden = findForbiddenCredentialField(raw);
  if (forbidden) {
    return {
      ok: false,
      error: `Credential-like field "${forbidden}" is not accepted. Pulse never stores Microsoft admin credentials.`,
    };
  }
  const unknownKeys = Object.keys(raw).filter((k) => !ALLOWED_KEYS.has(k));
  if (unknownKeys.length > 0) {
    return { ok: false, error: `Unsupported field "${unknownKeys[0]}" in mailbox setup.` };
  }
  const payload: Record<string, unknown> = {};
  for (const key of ALLOWED_OUTLOOK_PUT_FIELDS) {
    if (!(key in raw)) continue;
    const val = raw[key];
    if (key === 'mode') {
      if (val !== 'existing' && val !== 'new') {
        return { ok: false, error: 'Mode must be "existing" or "new".' };
      }
      payload.mode = val;
      continue;
    }
    if (val === null || val === undefined) {
      payload[key] = null;
      continue;
    }
    if (typeof val !== 'string') {
      return { ok: false, error: `Field "${key}" must be a string.` };
    }
    payload[key] = val.trim();
  }
  return { ok: true, payload };
}

/**
 * Spoke Pulse Outlook agent email setup GET & PUT (brightwire-ai/axle#345).
 * GET: viewer or admin may read setup status, checks, and admin handoff metadata (never secrets).
 * PUT: spoke-admin + same-origin JSON + human token updates the non-secret binding draft.
 */
export async function GET() {
  const blocked = gateModeOrFeature();
  if (blocked) return blocked;

  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;

  const cfg = getConfig();
  const isSpokeAdmin = gate.user.roles?.includes('spoke-admin') === true;
  const access = isSpokeAdmin
    ? await humanAccessFor('spoke').catch(() => ({ token: null, state: 'missing' }))
    : { token: null, state: 'missing' };
  const token = access.token || process.env.CONTROL_API_TOKEN || null;
  const out = await forwardOutlookAgentMailboxToControlApi({
    method: 'GET',
    slug: cfg.tenant.slug,
    token,
  });
  if (out.disabled) {
    return NextResponse.json({ enabled: false, mailbox: null }, { headers: NO_STORE });
  }
  if (!out.ok) {
    return err(out.status === 401 ? 401 : out.status, out.error ?? 'Failed to load mailbox setup.');
  }
  const normalized = readOutlookAgentMailboxAnswer(out.data);
  if (!normalized) {
    return err(502, 'Invalid Outlook agent email response from Control API.');
  }
  return NextResponse.json({ enabled: true, mailbox: normalized }, { headers: NO_STORE });
}

export async function PUT(req: Request) {
  const blocked = gateModeOrFeature();
  if (blocked) return blocked;

  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  if (new URL(req.url).search) {
    return err(400, 'Send mailbox settings in the request body, never in the query string.');
  }

  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (!gate.user.roles?.includes('spoke-admin')) {
    return err(403, 'Forbidden: managing Outlook agent email requires the spoke-admin role.');
  }

  const text = await req.text().catch(() => '');
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
    return err(413, 'Request body is too large.');
  }
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return err(400, 'Request body must be a JSON object.');
  }

  const clean = sanitizePutPayload(body as Record<string, unknown>);
  if (!clean.ok) return err(400, clean.error);

  const access = await humanAccessFor('spoke');
  if (!access.token) {
    return err(
      access.state === 'retry' ? 503 : 401,
      'Sign in again to update Outlook agent email setup.',
    );
  }

  const out = await forwardOutlookAgentMailboxToControlApi({
    method: 'PUT',
    slug: cfg.tenant.slug,
    token: access.token,
    body: clean.payload,
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not save Outlook agent email setup.');
  }
  const normalized = readOutlookAgentMailboxAnswer(out.data);
  if (!normalized) {
    return err(502, 'Invalid Outlook agent email response from Control API.');
  }
  return NextResponse.json({ enabled: true, mailbox: normalized }, { headers: NO_STORE });
}
