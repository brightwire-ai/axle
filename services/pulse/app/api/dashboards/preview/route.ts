import { type NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import {
  DASHBOARD_PREVIEW_PATH,
  MAX_PREVIEW_BODY_BYTES,
  previewMayProceed,
  validateDashboardPreviewDoc,
} from '@/lib/dashboard-preview';
import { dataMapToObject, resolveDocumentData } from '@/lib/dashboards/v2/resolve';
import { extractDatasetRefsV2 } from '@/lib/dashboards/v2/validate';

export const dynamic = 'force-dynamic';

const NO_STORE = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
};

/**
 * Read-only dashboard PR preview validation & data resolution endpoint (PL F7 / L302).
 *
 * Accepts `{ document }` for a candidate `pulse.dashboard.v2` document, refuses `embed`,
 * `html-kiosk`, `visibility: "public"`, and v1 documents fail-closed (422), resolves datasets
 * read-only, and never writes to storage or mutates state.
 */
export async function POST(req: NextRequest) {
  if (process.env.FEATURE_DASHBOARDS !== 'true') {
    return NextResponse.json(
      { error: 'Dashboards feature is disabled' },
      { status: 404, headers: NO_STORE },
    );
  }
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  const gate = previewMayProceed(user, DASHBOARD_PREVIEW_PATH);
  if (!gate.ok) {
    return NextResponse.json({ error: gate.error }, { status: gate.status, headers: NO_STORE });
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return NextResponse.json(
      { error: 'Failed to read request body' },
      { status: 400, headers: NO_STORE },
    );
  }
  if (Buffer.byteLength(rawText, 'utf8') > MAX_PREVIEW_BODY_BYTES) {
    return NextResponse.json(
      { error: `Preview payload exceeds ${MAX_PREVIEW_BODY_BYTES} bytes` },
      { status: 413, headers: NO_STORE },
    );
  }
  let parsed: { document?: unknown } | null = null;
  try {
    parsed = JSON.parse(rawText) as { document?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON' },
      { status: 400, headers: NO_STORE },
    );
  }
  const candidate =
    parsed && typeof parsed === 'object' && 'document' in parsed ? parsed.document : parsed;
  const validation = validateDashboardPreviewDoc(candidate);
  if (!validation.ok) {
    return NextResponse.json(
      {
        error: `Dashboard preview refused: ${validation.errors[0]}`,
        errors: validation.errors,
      },
      { status: 422, headers: NO_STORE },
    );
  }

  const data = await resolveDocumentData(validation.doc, { user });
  return NextResponse.json(
    {
      valid: true,
      readOnly: true,
      dashboard: {
        schema: validation.doc.schema,
        id: validation.doc.id,
        section: validation.doc.section,
        title: validation.doc.title,
        visibility: validation.doc.visibility,
      },
      datasets: [...extractDatasetRefsV2(validation.doc)],
      data: dataMapToObject(data),
    },
    { status: 200, headers: NO_STORE },
  );
}
