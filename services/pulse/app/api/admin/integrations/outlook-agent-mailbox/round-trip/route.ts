import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import {
  findForbiddenCredentialField,
  OUTLOOK_ROUND_TRIP_EVIDENCE_KEYS,
  readOutlookAgentMailboxAnswer,
} from '@/lib/integrations/outlook-agent-mailbox';
import { forwardOutlookAgentMailboxToControlApi } from '@/lib/integrations/outlook-agent-mailbox-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 32 * 1024;
const EVIDENCE_KEY_SET = new Set<string>(OUTLOOK_ROUND_TRIP_EVIDENCE_KEYS);
const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

function validateRoundTripBody(
  raw: Record<string, unknown>,
):
  | { ok: true; payload: { passed: boolean; evidence: Record<string, boolean> } }
  | { ok: false; error: string } {
  const forbidden = findForbiddenCredentialField(raw);
  if (forbidden) {
    return { ok: false, error: `Credential-like field "${forbidden}" is not accepted.` };
  }
  const topKeys = Object.keys(raw);
  for (const k of topKeys) {
    if (k !== 'passed' && k !== 'evidence') {
      return { ok: false, error: `Unsupported field "${k}" in round-trip submission.` };
    }
  }
  if (typeof raw.passed !== 'boolean') {
    return { ok: false, error: 'Field "passed" must be a boolean.' };
  }
  if (!raw.evidence || typeof raw.evidence !== 'object' || Array.isArray(raw.evidence)) {
    return { ok: false, error: 'Field "evidence" must be an object of boolean checklist flags.' };
  }
  const ev = raw.evidence as Record<string, unknown>;
  for (const k of Object.keys(ev)) {
    if (!EVIDENCE_KEY_SET.has(k)) {
      return { ok: false, error: `Unsupported evidence field "${k}".` };
    }
  }
  const evidence: Record<string, boolean> = {};
  for (const key of OUTLOOK_ROUND_TRIP_EVIDENCE_KEYS) {
    if (typeof ev[key] !== 'boolean') {
      return { ok: false, error: `Evidence field "${key}" must be a boolean.` };
    }
    evidence[key] = ev[key];
  }
  return { ok: true, payload: { passed: raw.passed, evidence } };
}

/**
 * Record sanitized live round-trip acceptance checklist evidence for this spoke's mailbox.
 */
export async function POST(req: Request) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  if (new URL(req.url).search) {
    return err(400, 'Query strings are not accepted on this endpoint.');
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (!gate.user.roles?.includes('spoke-admin')) {
    return err(403, 'Forbidden: recording round-trip evidence requires the spoke-admin role.');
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
  const clean = validateRoundTripBody(body as Record<string, unknown>);
  if (!clean.ok) return err(400, clean.error);

  const access = await humanAccessFor('spoke');
  if (!access.token) {
    return err(
      access.state === 'retry' ? 503 : 401,
      'Sign in again to record live round-trip results.',
    );
  }
  const out = await forwardOutlookAgentMailboxToControlApi({
    method: 'POST',
    slug: cfg.tenant.slug,
    subpath: 'round-trip',
    token: access.token,
    body: clean.payload,
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not record round-trip result.');
  }
  const normalized = readOutlookAgentMailboxAnswer(out.data);
  if (!normalized) {
    return err(502, 'Invalid Outlook agent email response from Control API.');
  }
  return NextResponse.json({ enabled: true, mailbox: normalized }, { headers: NO_STORE });
}
