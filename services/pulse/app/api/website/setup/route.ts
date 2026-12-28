import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';
import { controlApiFailure, websiteFlagGate, websiteSetupGate } from '../_guard';
import { clearStepup, readStepup } from '../_stepup';

export const dynamic = 'force-dynamic';

/**
 * Website setup step 2 (WR17): after the step-up sign-in, file
 * `module-optin {module: "site", idToken}` with the sealed ID token (the
 * Control API verifies it and lists the signer as first publisher; the token
 * is never stored or echoed). The cookie is cleared either way.
 */
export async function POST(req: NextRequest) {
  const gate = await websiteSetupGate();
  if ('response' in gate) return gate.response;
  const c = readStepup(req, gate.user);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!c || c.purpose !== 'site-setup' || !c.idToken) {
    return clearStepup(
      NextResponse.json({ error: 'Sign in again to set up the website.' }, { status: 409 }),
    );
  }
  try {
    const cfg = getConfig();
    const request = await controlApi().createSiteSetupRequest({
      idToken: c.idToken,
      title: cfg.tenant.displayName,
    });
    return clearStepup(
      NextResponse.json(
        {
          request: {
            id: request.id,
            status: request.status,
            decisionNote: request.decisionNote ?? null,
          },
        },
        { status: 201 },
      ),
    );
  } catch (e) {
    return clearStepup(controlApiFailure(e));
  }
}

/** Setup request status for polling (?id=): only this tenant's module-optin site request. */
export async function GET(req: NextRequest) {
  const gate = await websiteFlagGate();
  if ('response' in gate) return gate.response;
  const id = req.nextUrl.searchParams.get('id') ?? '';
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id))
    return NextResponse.json({ error: 'id is required' }, { status: 400 });
  try {
    const api = controlApi();
    const r = await api.getRequest(id);
    if (!r || r.slug !== api.slug || r.kind !== 'module-optin' || r.payload?.module !== 'site')
      return NextResponse.json({ error: 'unknown request' }, { status: 404 });
    return NextResponse.json({
      request: {
        id: r.id,
        status: r.status,
        decisionNote: r.decisionNote ?? null,
        updatedAt: r.updatedAt ?? null,
        application: r.application ?? null,
      },
    });
  } catch (e) {
    return controlApiFailure(e);
  }
}
