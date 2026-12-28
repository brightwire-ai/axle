import { NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { ControlApiError, controlApi } from '@/lib/control-api';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { SPOKE_HUB_MANAGED, spokeJson } from '@/lib/model-auth-spoke';
import { pulseMode } from '@/lib/modules';
import { requireRole } from '../../_guard';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const FAMILIES = new Set(['openai', 'xai']);
const MODEL_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9._:-]{1,120}$/;

/**
 * Spoke Admin -> Integrations default-model picker (C90.1): the spoke's own pulse-admin picks a model from the
 * signed-in subscription's list; the Control API opens a DRAFT fleet pull request for this spoke's one
 * `sidecar.modelAuthChain.<family>Model` key (tenant token, own slug). Nothing is merged, synced or restarted.
 * Body `{family: "openai" | "xai", model: "<family>/<id>"}`. Spoke mode, same-origin JSON, pulse-admin role.
 */
export async function POST(req: Request) {
  if (pulseMode() === 'hub') return spokeJson(404, 'Not found');
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return spokeJson(403, `Forbidden: ${csrf}`);
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const family =
    typeof body?.family === 'string' && FAMILIES.has(body.family)
      ? (body.family as 'openai' | 'xai')
      : null;
  const model = typeof body?.model === 'string' ? body.model.trim() : '';
  if (!family || !MODEL_REF_RE.test(model) || !model.startsWith(`${family}/`))
    return spokeJson(400, 'Pick a model from the list.');
  try {
    const out = await controlApi().proposeDefaultModel({ family, model, target: 'spoke' });
    return NextResponse.json(
      {
        model: out.model,
        from: out.from,
        pr: { number: out.pr.number, url: out.pr.url, reused: out.pr.reused },
      },
      { status: 201, headers: NO_STORE },
    );
  } catch (e) {
    if (e instanceof ControlApiError) {
      if (e.status === 0 || e.status === 404 || e.status === 503)
        return spokeJson(
          503,
          'Changing the default model is not available for this workspace yet.',
        );
      if (e.status === 409)
        return spokeJson(
          409,
          /already/.test(e.message)
            ? 'That model is already the default.'
            : 'The list of models in this subscription could not be read. Refresh the status and try again.',
        );
      if (e.status === 422)
        return spokeJson(
          422,
          /gateway version|confirmed/.test(e.message)
            ? 'That model is not available in this workspace yet.'
            : "That model is not in your subscription's list. Refresh the status and try again.",
        );
      if (e.status === 400) return spokeJson(400, 'Pick a model from the list.');
      // Hub admins manage this spoke's subscriptions: the Control API refused the write.
      if (e.status === 403 && /Hub Pulse/.test(e.message)) return spokeJson(403, SPOKE_HUB_MANAGED);
    }
    return spokeJson(502, 'Brightwire could not be reached just now. Try again in a moment.');
  }
}
