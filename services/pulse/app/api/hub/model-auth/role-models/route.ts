import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { ControlApiClient, ControlApiError } from '@/lib/control-api';
import { SLUG_RE } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { MODEL_AUTH_RETRY_NOTICE } from '@/lib/hub/model-auth-http';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { isHubAssistantSlug, ROLE_MODEL_IDS, roleModelsView } from '@/lib/model-auth';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const ROLE_SET = new Set<string>(ROLE_MODEL_IDS);

function adminClient(slug: string, token: string): ControlApiClient {
  return new ControlApiClient({ baseUrl: process.env.CONTROL_API_URL, slug, token });
}

async function hubAdminToken(): Promise<{ token: string | null; retry: boolean }> {
  const access = await getHumanAccess();
  return { token: access.token, retry: !access.token && access.state === 'retry' };
}

function signInBody() {
  return {
    error: 'Sign in again: this action runs as you, and Pulse holds no valid hub sign-in for you.',
    reauth: true,
    signInPath: '/auth/signin?callbackUrl=%2Fmodels',
  };
}

export async function GET(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const slug = new URL(req.url).searchParams.get('slug') ?? '';
  if (!SLUG_RE.test(slug) || isHubAssistantSlug(slug))
    return NextResponse.json({ error: 'Unknown tenant.' }, { status: 404, headers: NO_STORE });
  const { token, retry } = await hubAdminToken();
  if (retry)
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: NO_STORE },
    );
  if (!token) return NextResponse.json(signInBody(), { status: 401, headers: NO_STORE });
  try {
    const out = await adminClient(slug, token).readRoleModels();
    return NextResponse.json(
      {
        slug: out.slug,
        roles: ROLE_MODEL_IDS.filter((role) => out.roles.includes(role)),
        roleModels: roleModelsView(out.roleModels),
        options: (out.options || []).filter(
          (opt) => opt && typeof opt.id === 'string' && /^(?:xai|openai)\//.test(opt.id),
        ),
      },
      { headers: NO_STORE },
    );
  } catch (err) {
    const status = err instanceof ControlApiError && err.status ? err.status : 502;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Pulse could not read role models.' },
      { status, headers: NO_STORE },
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
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as Record<string, unknown> | null;
  const slug = typeof body?.slug === 'string' ? body.slug : '';
  const role = typeof body?.role === 'string' ? body.role : '';
  const model = body?.model == null ? 'inherit' : typeof body.model === 'string' ? body.model : '';
  if (!SLUG_RE.test(slug) || isHubAssistantSlug(slug) || !ROLE_SET.has(role))
    return NextResponse.json(
      { error: 'Unknown tenant or role.' },
      { status: 404, headers: NO_STORE },
    );
  const { token, retry } = await hubAdminToken();
  if (retry)
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: NO_STORE },
    );
  if (!token) return NextResponse.json(signInBody(), { status: 401, headers: NO_STORE });
  try {
    const out = await adminClient(slug, token).saveRoleModel({ role, model });
    return NextResponse.json(
      {
        role: out.role,
        model: out.model,
        roleModels: roleModelsView(out.roleModels),
        inherited: out.inherited,
      },
      { headers: NO_STORE },
    );
  } catch (err) {
    const status = err instanceof ControlApiError && err.status ? err.status : 502;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Pulse could not save the role model.' },
      { status, headers: NO_STORE },
    );
  }
}
