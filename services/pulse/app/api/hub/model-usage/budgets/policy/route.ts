import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import {
  applyBudgetPolicy,
  BUDGET_DURATIONS,
  BUDGET_TARGET_KINDS,
  type BudgetDuration,
  type BudgetTargetKind,
  EXHAUSTION_MODES,
  type ExhaustionMode,
} from '@/lib/hub/budgets-control';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). No budget change was applied; try again in a moment.';

/**
 * Hybrid fine-grained budget policy update:
 * Hub mode only, same-origin JSON (CSRF), hub-admin role only, human token only.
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
  const raw = (parsedBody.ok ? parsedBody.value : null) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') {
    return NextResponse.json(
      { error: 'Invalid JSON request body.' },
      { status: 400, headers: NO_STORE },
    );
  }

  const targetKind = BUDGET_TARGET_KINDS.find((k) => k === raw.targetKind) as
    | BudgetTargetKind
    | undefined;
  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
  const monthlyUsd = typeof raw.monthlyUsd === 'number' ? raw.monthlyUsd : Number(raw.monthlyUsd);
  if (!targetKind || !slug || !Number.isFinite(monthlyUsd) || monthlyUsd <= 0) {
    return NextResponse.json(
      { error: 'targetKind, slug, and a positive monthlyUsd are required.' },
      { status: 400, headers: NO_STORE },
    );
  }
  const budgetDuration = BUDGET_DURATIONS.find((d) => d === raw.budgetDuration) as
    | BudgetDuration
    | undefined;
  const onExhaustion = EXHAUSTION_MODES.find((m) => m === raw.onExhaustion) as
    | ExhaustionMode
    | undefined;
  const alertPercent = raw.alertPercent !== undefined ? Number(raw.alertPercent) : undefined;
  if (
    alertPercent !== undefined &&
    (!Number.isFinite(alertPercent) || alertPercent < 1 || alertPercent > 99)
  ) {
    return NextResponse.json(
      { error: 'alertPercent must be between 1 and 99.' },
      { status: 400, headers: NO_STORE },
    );
  }

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }

  const result = await applyBudgetPolicy(
    { humanToken: access.token },
    {
      targetKind,
      slug,
      principalId:
        typeof raw.principalId === 'string' && raw.principalId.trim()
          ? raw.principalId.trim()
          : null,
      monthlyUsd,
      ...(budgetDuration ? { budgetDuration } : {}),
      ...(alertPercent !== undefined ? { alertPercent } : {}),
      ...(typeof raw.hardStop === 'boolean' ? { hardStop: raw.hardStop } : {}),
      ...(onExhaustion ? { onExhaustion } : {}),
      ...(typeof raw.enforceNow === 'boolean' ? { enforceNow: raw.enforceNow } : {}),
      ...(typeof raw.syncGitOps === 'boolean' ? { syncGitOps: raw.syncGitOps } : {}),
      ...(typeof raw.reason === 'string' && raw.reason.trim() ? { reason: raw.reason.trim() } : {}),
    },
  );
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}
