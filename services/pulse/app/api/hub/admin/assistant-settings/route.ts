import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import {
  ASSISTANT_SETTINGS_SURFACES,
  type AssistantSettingsSurface,
  loadAssistantSettings,
  updateAssistantSettings,
} from '@/lib/hub/assistant-settings';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). No setting was changed; try again in a moment.';

/**
 * Hub Admin Assistant per-deployment Needs Admin Auto mode API (#2405).
 * Hub mode only (404 on spokes), Pulse admin role only, signed-in human hub-admin token only.
 * Tokens stay on the server and are never leaked to the browser.
 */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const result = await loadAssistantSettings({ humanToken: access.token });
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}

export async function PUT(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const body = (await req.json().catch(() => null)) as {
    needsAdminAutoMode?: unknown;
    surface?: unknown;
  } | null;
  if (typeof body?.needsAdminAutoMode !== 'boolean') {
    return NextResponse.json(
      { error: 'needsAdminAutoMode must be a boolean' },
      { status: 400, headers: NO_STORE },
    );
  }
  let surface: AssistantSettingsSurface | undefined;
  if (body.surface !== undefined) {
    if (
      typeof body.surface !== 'string' ||
      !(ASSISTANT_SETTINGS_SURFACES as readonly string[]).includes(body.surface)
    ) {
      return NextResponse.json(
        { error: 'surface must be pulse-support or pulse-admin' },
        { status: 400, headers: NO_STORE },
      );
    }
    surface = body.surface as AssistantSettingsSurface;
  }

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const result = await updateAssistantSettings(
    { humanToken: access.token },
    {
      needsAdminAutoMode: body.needsAdminAutoMode,
      ...(surface ? { surface } : {}),
    },
  );
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}
