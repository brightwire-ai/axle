import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { ControlApiClient, ControlApiError } from '@/lib/control-api';
import { SLUG_RE } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { MODEL_AUTH_RETRY_NOTICE } from '@/lib/hub/model-auth-http';
import { sameOriginJson } from '@/lib/hub/same-origin';
import {
  ASSISTANT_MODEL_ID_RE,
  HUB_ASSISTANT_SLUG,
  isHubAssistantSlug,
  type ModelAuthProviderKind,
  normalizeAssistantProvider,
  type SubscriptionModelPicker,
  subscriptionModelPicker,
} from '@/lib/model-auth';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const FAMILIES = new Set(['openai', 'xai']);
const MODEL_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9._:-]{1,120}$/;
const PICK_A_MODEL = 'Pick a model from the list.';

/**
 * The hub subscription default-model Save (hub-assistant + hub/spoke unification), hub mode only:
 * lives under `/api/hub/*` so hub middleware admits it while spoke mode 404s it (the spoke's own
 * Propose change stays at `/api/admin/model-auth/default-model` and still does not merge).
 * Same-origin JSON, pulse-admin role, and the signed-in hub admin's own token — no service-token
 * fallback: the Control API admits only a hub-realm hub-admin human on the save route.
 *
 *   GET  ?slug=<slug>&family=<kind>         the picker for that target's signed-in subscription
 *   POST {slug, family, model, target?}     Save: for hub/spokes, merges the one-key fleet PR once checks are green;
 *                                           for `hub-assistant`, persists directly in Control API (`persisted: true`).
 */

function familyFor(slug: string, raw: unknown): ModelAuthProviderKind | null {
  if (typeof raw !== 'string') return null;
  if (isHubAssistantSlug(slug)) {
    const aid = normalizeAssistantProvider(raw);
    if (aid === 'codex') return 'openai';
    if (aid === 'cursor' || aid === 'claude' || aid === 'antigravity') return aid;
    return null;
  }
  return FAMILIES.has(raw) ? (raw as ModelAuthProviderKind) : null;
}

/** The admin's hub token as a Control API client scoped to one target (reads the status, writes the Save). */
function adminClient(slug: string, token: string): ControlApiClient {
  return new ControlApiClient({ baseUrl: process.env.CONTROL_API_URL, slug, token });
}

async function hubAdminToken(): Promise<{ token: string | null; retry: boolean }> {
  const access = await getHumanAccess();
  return { token: access.token, retry: !access.token && access.state === 'retry' };
}

export async function GET(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const url = new URL(req.url);
  const slug = url.searchParams.get('slug') ?? '';
  const family = familyFor(slug, url.searchParams.get('family'));
  if (!SLUG_RE.test(slug) || !family)
    return NextResponse.json(
      { error: 'Unknown tenant or provider.' },
      { status: 404, headers: NO_STORE },
    );
  const { token, retry } = await hubAdminToken();
  if (retry)
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: NO_STORE },
    );
  if (!token) {
    return NextResponse.json(
      {
        error:
          'Sign in again: this action runs as you, and Pulse holds no valid hub sign-in for you.',
        reauth: true,
        signInPath: `/auth/signin?callbackUrl=${encodeURIComponent('/models')}`,
      },
      { status: 401, headers: NO_STORE },
    );
  }
  try {
    const status = await adminClient(slug, token).getModelAuth();
    const picker: SubscriptionModelPicker | null = subscriptionModelPicker(status, family);
    return NextResponse.json({ slug, family, picker }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof ControlApiError) {
      // Nothing reported yet (or this Control API does not serve the route): no picker, not an error.
      if (e.status === 404)
        return NextResponse.json({ slug, family, picker: null }, { headers: NO_STORE });
      if (e.status === 403)
        return NextResponse.json(
          { error: 'Model sign-ins are visible to hub admins only.' },
          { status: 403, headers: NO_STORE },
        );
    }
    return NextResponse.json(
      { error: 'Brightwire could not be reached just now. Try again in a moment.' },
      { status: 502, headers: NO_STORE },
    );
  }
}

export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const slug = typeof body?.slug === 'string' ? body.slug : '';
  const family = familyFor(slug, body?.family ?? body?.provider);
  const model = typeof body?.model === 'string' ? body.model.trim() : '';
  if (!SLUG_RE.test(slug) || !family)
    return NextResponse.json(
      { error: 'Unknown tenant or provider.' },
      { status: 404, headers: NO_STORE },
    );
  const isAssistant = isHubAssistantSlug(slug);
  if (isAssistant) {
    if (!ASSISTANT_MODEL_ID_RE.test(model))
      return NextResponse.json({ error: PICK_A_MODEL }, { status: 400, headers: NO_STORE });
  } else if (!MODEL_REF_RE.test(model) || !model.startsWith(`${family}/`)) {
    return NextResponse.json({ error: PICK_A_MODEL }, { status: 400, headers: NO_STORE });
  }
  const { token, retry } = await hubAdminToken();
  if (retry)
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: NO_STORE },
    );
  if (!token) {
    return NextResponse.json(
      {
        error:
          'Sign in again: this action runs as you, and Pulse holds no valid hub sign-in for you.',
        reauth: true,
        signInPath: `/auth/signin?callbackUrl=${encodeURIComponent('/models')}`,
      },
      { status: 401, headers: NO_STORE },
    );
  }
  try {
    const saveFamily = isAssistant ? (normalizeAssistantProvider(family) ?? family) : family;
    const target = body?.target === 'hub' || body?.target === 'spoke' ? body.target : undefined;
    const out = await adminClient(slug, token).saveDefaultModel({
      family: saveFamily,
      model,
      ...(target ? { target } : {}),
    });
    if (isAssistant || out.persisted || out.target === HUB_ASSISTANT_SLUG) {
      return NextResponse.json(
        {
          model: out.model,
          from: out.from ?? null,
          merged: true,
          persisted: true,
          target: HUB_ASSISTANT_SLUG,
          provider: out.provider ?? saveFamily,
          failoverOrder: out.failoverOrder ?? [],
          defaultModels: out.defaultModels ?? {},
          pr: null,
        },
        { status: 200, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      {
        model: out.model,
        from: out.from,
        merged: out.merged,
        mergeSha: out.mergeSha ?? null,
        reason: out.reason ?? null,
        path: out.path ?? null,
        target: out.target ?? null,
        seats: Array.isArray(out.seats) ? out.seats : [],
        unchanged: Array.isArray(out.unchanged) ? out.unchanged : [],
        pr: out.pr ? { number: out.pr.number, url: out.pr.url } : null,
        ...(typeof out.state === 'string' ? { state: out.state } : {}),
        ...(typeof out.applied === 'boolean' ? { applied: out.applied } : {}),
        ...(typeof out.reconciled === 'boolean' ? { reconciled: out.reconciled } : {}),
        ...(Array.isArray(out.outstanding) ? { outstanding: out.outstanding } : {}),
        ...(out.currentModel !== undefined ? { currentModel: out.currentModel } : {}),
        ...(out.requestedModel !== undefined ? { requestedModel: out.requestedModel } : {}),
        ...(typeof out.continueOutsideRequest === 'boolean'
          ? { continueOutsideRequest: out.continueOutsideRequest }
          : {}),
      },
      { status: out.merged ? 200 : 202, headers: NO_STORE },
    );
  } catch (e) {
    if (e instanceof ControlApiError) {
      if (e.status === 0 || e.status === 404 || e.status === 503)
        return NextResponse.json(
          { error: 'Changing the default model is not available for this fleet yet.' },
          { status: 503, headers: NO_STORE },
        );
      if (e.status === 409) {
        if (/already/.test(e.message))
          return NextResponse.json(
            { error: 'That model is already the default.' },
            { status: 409, headers: NO_STORE },
          );
        if (/could not be read/.test(e.message)) {
          const detail = e.message.match(/could not be read \(([A-Za-z0-9_.:-]{1,64})\)/);
          return NextResponse.json(
            {
              error: detail
                ? `The subscription model list could not be read (${detail[1]}), so this default cannot be changed. Refresh the status and try again.`
                : 'The list of models in this subscription could not be read. Refresh the status and try again.',
            },
            { status: 409, headers: NO_STORE },
          );
        }
        if (/behind/.test(e.message))
          return NextResponse.json(
            {
              error:
                'The fleet base branch moved while this was saving; the change sits in an open pull request. Try again in a moment.',
            },
            { status: 409, headers: NO_STORE },
          );
        return NextResponse.json({ error: e.message }, { status: 409, headers: NO_STORE });
      }
      if (e.status === 422) {
        if (/gateway version|confirmed/.test(e.message))
          return NextResponse.json(
            { error: 'That model is not available on this gateway yet.' },
            { status: 422, headers: NO_STORE },
          );
        return NextResponse.json(
          {
            error:
              "That model is not in this subscription's list. Refresh the status and try again.",
          },
          { status: 422, headers: NO_STORE },
        );
      }
      if (e.status === 400)
        return NextResponse.json({ error: PICK_A_MODEL }, { status: 400, headers: NO_STORE });
    }
    return NextResponse.json(
      { error: 'Brightwire could not be reached just now. Try again in a moment.' },
      { status: 502, headers: NO_STORE },
    );
  }
}
