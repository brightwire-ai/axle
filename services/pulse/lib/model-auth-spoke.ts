import { NextResponse } from 'next/server';
import { type ControlApiClient, ControlApiError } from './control-api';
import {
  buildModelAuthDirective,
  directiveView,
  type ModelAuthDirectiveView,
  pulseActor,
  SPOKE_PROVIDER_KINDS,
  spokeDirectiveReason,
  spokeSignInAgent,
} from './model-auth';

/**
 * Spoke Pulse model sign-ins (MS04b): the tenant's own pulse-admin connects, disconnects or refreshes the tenant's
 * own subscription (ChatGPT, SuperGrok) from Admin -> Status. Server-only: the route handlers call these with the
 * tenant token client (lib/control-api.ts). The browser sends `{type, provider?}`; Pulse picks the agent
 * (spokeSignInAgent), builds the params and the reason, and adds `actor` from the session user.
 *
 * Every message here is shown to tenant users as is: plain language, no platform words.
 */

export const DIRECTIVE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const NO_STORE = { 'Cache-Control': 'no-store' };

export type SpokeModelAuthResult =
  | { ok: true; data: ModelAuthDirectiveView }
  | { ok: false; status: number; error: string };

type Actor = { email?: string | null; name?: string | null } | null | undefined;

export const SPOKE_HUB_MANAGED =
  'Your Brightwire administrator manages these subscriptions, so this cannot be changed here.';

function failure(e: unknown, what: 'start' | 'read' | 'cancel'): SpokeModelAuthResult {
  if (e instanceof ControlApiError) {
    // The Control API refuses a spoke's subscription writes once hub admins manage them.
    if (e.status === 403 && /Hub Pulse/.test(e.message))
      return { ok: false, status: 403, error: SPOKE_HUB_MANAGED };
    if (e.status === 0)
      return {
        ok: false,
        status: 503,
        error: 'Subscription sign-in is not available for this workspace yet.',
      };
    if (e.status === 409) {
      return {
        ok: false,
        status: 409,
        error:
          what === 'cancel'
            ? 'This sign-in had already finished.'
            : 'Another subscription action is already running. Wait for it to finish, then try again.',
      };
    }
    if (e.status === 404) {
      return {
        ok: false,
        status: 404,
        error:
          what === 'start'
            ? 'Subscription sign-in is not available for this workspace yet.'
            : 'This sign-in is no longer available. Close it and start again.',
      };
    }
    if (e.status === 400)
      return {
        ok: false,
        status: 400,
        error: 'That request was not accepted. Reload the page and try again.',
      };
  }
  return {
    ok: false,
    status: 502,
    error: 'Brightwire could not be reached just now. Try again in a moment.',
  };
}

function asView(data: unknown): SpokeModelAuthResult {
  const view = directiveView(data);
  return view
    ? { ok: true, data: view }
    : {
        ok: false,
        status: 404,
        error: 'This sign-in is no longer available. Close it and start again.',
      };
}

/** Pick the agent from the latest status report (404 or no report: `main`). */
async function signInAgent(client: ControlApiClient): Promise<string> {
  try {
    return spokeSignInAgent(await client.getModelAuth());
  } catch (e) {
    if (e instanceof ControlApiError && e.status === 404) return 'main';
    throw e;
  }
}

export async function startSpokeModelAuth(
  client: ControlApiClient,
  body: Record<string, unknown> | null,
  user: Actor,
): Promise<SpokeModelAuthResult> {
  const type = body?.type;
  // The browser never names an agent: only type and provider are read from the body.
  let agentId: string | undefined;
  try {
    if (type === 'model-auth-login' || type === 'model-auth-logout')
      agentId = await signInAgent(client);
  } catch (e) {
    return failure(e, 'start');
  }
  const build = buildModelAuthDirective(
    { type, provider: body?.provider, agentId },
    { allowedKinds: SPOKE_PROVIDER_KINDS, allowClearCooldown: false },
  );
  if (!build.ok)
    return {
      ok: false,
      status: 400,
      error: 'That request was not accepted. Reload the page and try again.',
    };
  const actor = pulseActor(user);
  try {
    const d = await client.createModelAuthDirective({
      type: build.type,
      reason: spokeDirectiveReason(build.type, actor?.email),
      params: build.params,
      actor,
    });
    return asView(d);
  } catch (e) {
    return failure(e, 'start');
  }
}

export async function readSpokeModelAuth(
  client: ControlApiClient,
  id: string,
): Promise<SpokeModelAuthResult> {
  if (!DIRECTIVE_ID_RE.test(id))
    return {
      ok: false,
      status: 404,
      error: 'This sign-in is no longer available. Close it and start again.',
    };
  try {
    // directiveView drops anything that is not a model sign-in (404 for other directive types).
    return asView(await client.getDirective(id));
  } catch (e) {
    return failure(e, 'read');
  }
}

export async function cancelSpokeModelAuth(
  client: ControlApiClient,
  id: string,
  user: Actor,
): Promise<SpokeModelAuthResult> {
  if (!DIRECTIVE_ID_RE.test(id))
    return {
      ok: false,
      status: 404,
      error: 'This sign-in is no longer available. Close it and start again.',
    };
  try {
    return asView(await client.cancelModelAuthDirective(id, pulseActor(user)));
  } catch (e) {
    return failure(e, 'cancel');
  }
}

export function respondSpokeModelAuth(r: SpokeModelAuthResult): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
  return NextResponse.json({ error: r.error }, { status: r.status, headers: NO_STORE });
}

export const spokeJson = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });
