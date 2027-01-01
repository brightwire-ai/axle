import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import {
  ASSISTANT_CLASS_A_MODES,
  ASSISTANT_CLASS_B_MODES,
  type AssistantClassAMode,
  type AssistantClassBMode,
  proposeMergePermissionsPr,
} from '@/lib/hub/merge-permissions';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). No pull request was opened; try again in a moment.';

/**
 * AX13 v2 (PRD hub-admin-assistant-kit 9.15):
 * Opens a DRAFT fleet PR updating editable `assistant_merge` cells in `policies/hub-admin.yaml`.
 * Hub mode only, same-origin JSON only (CSRF), Pulse admin role only, human token only.
 * Never a live toggle; CODEOWNERS `/policies/` requires human merge.
 */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as {
    class_a?: unknown;
    class_b?: unknown;
    reason?: unknown;
  } | null;

  const classA = ASSISTANT_CLASS_A_MODES.find((v) => v === body?.class_a) as
    | AssistantClassAMode
    | undefined;
  const classB = ASSISTANT_CLASS_B_MODES.find((v) => v === body?.class_b) as
    | AssistantClassBMode
    | undefined;
  if (!classA || !classB) {
    return NextResponse.json(
      { error: 'class_a and class_b must be schema-allowed values' },
      { status: 400, headers: NO_STORE },
    );
  }

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const reason = typeof body?.reason === 'string' ? body.reason : undefined;
  const result = await proposeMergePermissionsPr(
    { humanToken: access.token },
    { class_a: classA, class_b: classB, reason },
  );
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}
