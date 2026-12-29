import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';
const SERVICE = 'axh_pulse_service';
const ORIGIN = 'https://hub-pulse.example.test';
const CONFIRM_ID = 'cnf_0123456789abcdef0123456789abcdef';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean; viewerOnly?: boolean },
  humanToken: null as string | null,
  humanState: 'reauth' as 'active' | 'reauth' | 'retry' | 'none',
  riskTier: 'low' as 'low' | 'medium' | 'high' | 'human-only',
  requiresConfirmationStep: false,
  postStatus: 200,
  postBody: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : state.humanState,
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));

import { POST as decide } from '../[id]/decision/route';
import { GET as listApprovals } from '../route';

const calls: { method: string; path: string; bearer: string; body: unknown }[] = [];
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function decisionReq(
  id: string,
  body: unknown,
  {
    origin = ORIGIN,
    contentType = 'application/json',
    secFetchSite = 'same-origin',
  }: { origin?: string | null; contentType?: string; secFetchSite?: string | null } = {},
) {
  const headers: Record<string, string> = { 'content-type': contentType };
  if (origin !== null) headers.origin = origin;
  if (secFetchSite !== null) headers['sec-fetch-site'] = secFetchSite;
  return new Request(`${ORIGIN}/api/hub/approvals/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = SERVICE;
  state.user = { id: 'admin-1', roles: ['pulse-admin'] };
  state.humanToken = HUMAN;
  state.humanState = 'active';
  state.riskTier = 'low';
  state.requiresConfirmationStep = false;
  state.postStatus = 200;
  state.postBody = null;
  calls.length = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      const method = init?.method ?? 'GET';
      calls.push({ method, path: u.pathname, bearer: auth.replace(/^Bearer /, ''), body });

      if (u.pathname === '/api/hub/approvals') {
        return jsonRes({
          approvals: [
            {
              approvalId: 'req:abc-1',
              action: 'support.resolve',
              riskTier: state.riskTier,
              requiresConfirmationStep: state.requiresConfirmationStep,
              scope: { tenant: 'acme', resource: 'request:abc-1' },
              summary: 'Resolve support ticket',
              payloadHash: 'sha256:1234567890abcdef',
              expiresAt: '2099-12-29T12:00:00Z',
              status: 'pending',
            },
          ],
        });
      }
      if (u.pathname === '/api/hub/approvals/req%3Aabc-1' && method === 'GET') {
        return jsonRes({
          approvalId: 'req:abc-1',
          requestId: 'abc-1',
          action: 'support.resolve',
          riskTier: state.riskTier,
          tierCode: state.riskTier === 'low' ? 'T1' : 'T3_VERIFIED',
          requiresConfirmationStep: state.requiresConfirmationStep,
          scope: { tenant: 'acme', resource: 'request:abc-1' },
          summary: 'Resolve support ticket',
          effect: 'Applies support resolution.',
          payloadHash: 'sha256:1234567890abcdef',
          expiresAt: '2099-12-29T12:00:00Z',
          status: 'pending',
        });
      }
      if (u.pathname === '/api/confirmations' && method === 'POST') {
        return jsonRes({ id: CONFIRM_ID, expiresAt: Date.now() + 300_000 });
      }
      if (u.pathname === `/api/confirmations/${CONFIRM_ID}/accept` && method === 'POST') {
        return jsonRes({ ok: true });
      }
      if (
        (u.pathname === '/api/hub/approvals/req%3Aabc-1/approve' ||
          u.pathname === '/api/hub/approvals/req%3Aabc-1/reject') &&
        method === 'POST'
      ) {
        if (state.postStatus !== 200) {
          return jsonRes(state.postBody ?? { error: 'error' }, state.postStatus);
        }
        const approved = u.pathname.endsWith('/approve');
        return jsonRes({
          ok: true,
          approvalId: 'req:abc-1',
          decisionId: 'dec_1',
          status: approved ? 'approved' : 'rejected',
          decidedBy: 'human:admin@example.test via pulse',
          decidedAt: '2026-12-29T12:01:00Z',
          surface: body?.surface ?? 'pulse-support',
          action: 'support.resolve',
          riskTier: state.riskTier,
          auditId: 'aud_12345',
          resume: { triggered: approved, target: 'mention_queue', eventId: 'evt_55' },
        });
      }
      return jsonRes({ error: 'unexpected' }, 404);
    }),
  );
});

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('/api/hub/approvals and /api/hub/approvals/[id]/decision', () => {
  it('returns 404 on spokes without calling Control API', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await listApprovals()).status).toBe(404);
    const res = await decide(
      decisionReq('req:abc-1', {
        step: 'approve',
        surface: 'pulse-support',
        payloadHash: 'sha256:1234567890abcdef',
      }),
      { params: Promise.resolve({ id: 'req:abc-1' }) },
    );
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('refuses CSRF failures (missing origin, cross-origin, non-JSON) before any upstream call', async () => {
    const body = {
      step: 'approve',
      surface: 'pulse-support',
      payloadHash: 'sha256:1234567890abcdef',
    };
    const cross = await decide(decisionReq('req:abc-1', body, { origin: 'https://evil.example' }), {
      params: Promise.resolve({ id: 'req:abc-1' }),
    });
    expect(cross.status).toBe(403);

    const missingOrigin = await decide(decisionReq('req:abc-1', body, { origin: null }), {
      params: Promise.resolve({ id: 'req:abc-1' }),
    });
    expect(missingOrigin.status).toBe(403);

    const nonJson = await decide(decisionReq('req:abc-1', body, { contentType: 'text/plain' }), {
      params: Promise.resolve({ id: 'req:abc-1' }),
    });
    expect(nonJson.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('fails closed on unauthenticated (401) and non-admin/operator (403) callers', async () => {
    const body = {
      step: 'approve',
      surface: 'pulse-support',
      payloadHash: 'sha256:1234567890abcdef',
    };
    state.user = null;
    expect((await listApprovals()).status).toBe(401);
    expect(
      (
        await decide(decisionReq('req:abc-1', body), {
          params: Promise.resolve({ id: 'req:abc-1' }),
        })
      ).status,
    ).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await listApprovals()).status).toBe(403);
    expect(
      (
        await decide(decisionReq('req:abc-1', body), {
          params: Promise.resolve({ id: 'req:abc-1' }),
        })
      ).status,
    ).toBe(403);

    state.user = { id: 'op', roles: ['pulse-admin'], operator: true };
    expect(
      (
        await decide(decisionReq('req:abc-1', body), {
          params: Promise.resolve({ id: 'req:abc-1' }),
        })
      ).status,
    ).toBe(403);
    expect(calls).toEqual([]);
  });

  it('executes 1-click low-risk approve with surface, auditId, and auto-resume using human token only', async () => {
    const res = await decide(
      decisionReq('req:abc-1', {
        step: 'approve',
        action: 'approve',
        surface: 'pulse-support',
        payloadHash: 'sha256:1234567890abcdef',
      }),
      { params: Promise.resolve({ id: 'req:abc-1' }) },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const data = await res.json();
    expect(data).toMatchObject({
      ok: true,
      approvalId: 'req:abc-1',
      status: 'approved',
      surface: 'pulse-support',
      auditId: 'aud_12345',
      resume: { triggered: true, target: 'mention_queue', eventId: 'evt_55' },
    });
    expect(calls.every((c) => c.bearer === HUMAN)).toBe(true);
    const raw = JSON.stringify(data);
    expect(raw).not.toContain(HUMAN);
    expect(raw).not.toContain(SERVICE);
  });

  it('enforces 2-step preview -> confirm for high/human-only tiers', async () => {
    state.riskTier = 'high';
    state.requiresConfirmationStep = true;

    const directBlocked = await decide(
      decisionReq('req:abc-1', {
        step: 'approve',
        surface: 'pulse-chat',
        payloadHash: 'sha256:1234567890abcdef',
      }),
      { params: Promise.resolve({ id: 'req:abc-1' }) },
    );
    expect(directBlocked.status).toBe(403);
    expect((await directBlocked.json()).code).toBe('confirmation_required');

    const preview = await decide(
      decisionReq('req:abc-1', {
        step: 'preview',
        action: 'approve',
        surface: 'pulse-chat',
        payloadHash: 'sha256:1234567890abcdef',
      }),
      { params: Promise.resolve({ id: 'req:abc-1' }) },
    );
    expect(preview.status).toBe(200);
    const previewBody = await preview.json();
    expect(previewBody.confirmationId).toBe(CONFIRM_ID);

    const confirm = await decide(
      decisionReq('req:abc-1', {
        step: 'confirm',
        action: 'approve',
        surface: 'pulse-chat',
        payloadHash: 'sha256:1234567890abcdef',
        confirmationId: CONFIRM_ID,
      }),
      { params: Promise.resolve({ id: 'req:abc-1' }) },
    );
    expect(confirm.status).toBe(200);
    expect((await confirm.json()).auditId).toBe('aud_12345');
  });

  it('passes through 409 duplicate and 410 expired cleanly', async () => {
    state.postStatus = 409;
    state.postBody = { error: 'duplicate approval', code: 'duplicate_approval' };
    const dup = await decide(
      decisionReq('req:abc-1', {
        step: 'approve',
        surface: 'pulse-assistant',
        payloadHash: 'sha256:1234567890abcdef',
      }),
      { params: Promise.resolve({ id: 'req:abc-1' }) },
    );
    expect(dup.status).toBe(409);
    expect((await dup.json()).code).toBe('duplicate_approval');

    state.postStatus = 410;
    state.postBody = { error: 'approval expired', code: 'approval_expired' };
    const exp = await decide(
      decisionReq('req:abc-1', {
        step: 'approve',
        surface: 'pulse-assistant',
        payloadHash: 'sha256:1234567890abcdef',
      }),
      { params: Promise.resolve({ id: 'req:abc-1' }) },
    );
    expect(exp.status).toBe(410);
    expect((await exp.json()).code).toBe('approval_expired');
  });

  it('returns 503 on retry and 401 reauth when human token is missing', async () => {
    state.humanToken = null;
    state.humanState = 'retry';
    expect((await listApprovals()).status).toBe(503);

    state.humanState = 'reauth';
    const res = await decide(
      decisionReq('req:abc-1', {
        step: 'approve',
        surface: 'pulse-chat',
        payloadHash: 'sha256:1234567890abcdef',
      }),
      { params: Promise.resolve({ id: 'req:abc-1' }) },
    );
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.reauth).toBe(true);
    expect(json.signInPath).toContain('/auth/signin?callbackUrl=');
    expect(calls).toEqual([]);
  });
});
