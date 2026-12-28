/**
 * HP02 decision sequence against a Control API fixture that mirrors the server: the confirmation store and the
 * payload hash are the Control API's own modules (services/control-api/src/confirmations.js), and the route logic
 * below copies app.js (POST /api/confirmations, /accept, consumeHumanConfirmation on approve/reject).
 */
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ControlApiRequest } from '@/lib/control-api-types';
import { confirmDecision, decisionEffect, previewDecision } from '../decision';

interface Store {
  create(a: { subject: string; action: string; payloadHash: string; resource: string }): {
    id: string;
    expiresAt: number;
  };
  accept(a: { id: string; subject: string }): unknown;
  consume(a: {
    id: string;
    subject: string;
    action: string;
    payloadHash: string;
    resource: string;
  }): unknown;
}
let ConfirmationStore: new (o?: { now?: () => number }) => Store;
let requestPayloadHash: (r: unknown) => string;

beforeAll(async () => {
  const mod = await import(
    /* @vite-ignore */ fileURLToPath(
      new URL('../../../../control-api/src/confirmations.js', import.meta.url),
    )
  );
  ConfirmationStore = mod.ConfirmationStore;
  requestPayloadHash = mod.requestPayloadHash;
});

const ADMIN = 'token-admin-casey';
const OTHER_ADMIN = 'token-admin-garrett';
const VIEWER = 'token-viewer';
const people: Record<string, { subject: string; email: string } | 'no-group'> = {
  [ADMIN]: { subject: 'sub-casey', email: 'casey@example.test' },
  [OTHER_ADMIN]: { subject: 'sub-garrett', email: 'garrett@example.test' },
  [VIEWER]: 'no-group',
};

const ID = '6f1c2a7e-0d0a-4b1e-9c55-0c8f2b9e1a01';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
class Http extends Error {
  constructor(
    public status: number,
    message: string,
    public details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function controlApi() {
  let clock = Date.parse('2026-10-07T12:00:00Z');
  const confirmations = new ConfirmationStore({ now: () => clock });
  const requests = new Map<string, ControlApiRequest>();
  const audit: {
    id: string;
    ts: string;
    slug: string;
    event: string;
    actor: string;
    subject: string;
  }[] = [];
  const calls: {
    method: string;
    path: string;
    bearer: string;
    origin: string | null;
    body: Record<string, unknown>;
  }[] = [];
  requests.set(ID, {
    id: ID,
    slug: 'tenant-a-energy',
    kind: 'site-publish',
    summary: 'Publish homepage',
    status: 'needs-human',
    payload: { sha: '0123456789abcdef0123456789abcdef01234567' },
    application: { pr: { url: 'https://github.com/your-org/site-repo/pull/42', number: 42 } },
  });

  const principal = (bearer: string) => {
    const p = people[bearer];
    if (!p) throw new Http(401, 'invalid token: malformed');
    if (p === 'no-group') throw new Http(403, 'human principal is in no hub-admin group');
    return { kind: 'human', ...p, actor: `human:${p.email} via pulse` };
  };
  // app.js consumeHumanConfirmation
  const consume = (
    who: { subject: string },
    r: ControlApiRequest,
    action: string,
    confirmationId: unknown,
  ) => {
    if (!confirmationId) {
      const created = confirmations.create({
        subject: who.subject,
        action,
        payloadHash: requestPayloadHash(r),
        resource: `request:${r.id}`,
      });
      throw new Http(403, 'confirmation required', {
        confirmationId: created.id,
        confirmationUrl: `/confirm?id=${created.id}`,
      });
    }
    try {
      confirmations.consume({
        id: String(confirmationId),
        subject: who.subject,
        action,
        payloadHash: requestPayloadHash(r),
        resource: `request:${r.id}`,
      });
    } catch (err) {
      throw new Http((err as { status?: number }).status ?? 403, (err as Error).message);
    }
  };

  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const bearer = (headers.authorization ?? '').replace(/^Bearer /, '');
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const method = init?.method ?? 'GET';
    calls.push({
      method,
      path: u.pathname + u.search,
      bearer,
      origin: headers.origin ?? null,
      body,
    });
    try {
      const who = principal(bearer);
      let m: RegExpMatchArray | null;
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'GET' && (m = u.pathname.match(/^\/api\/requests\/([^/]+)$/))) {
        const r = requests.get(m[1]);
        if (!r) throw new Http(404, 'unknown request');
        return json(r);
      }
      if (method === 'POST' && u.pathname === '/api/confirmations') {
        if (body.action !== 'request.approve' && body.action !== 'request.reject')
          throw new Http(400, 'action must be request.approve or request.reject');
        const r = requests.get(body.requestId);
        if (!r) throw new Http(404, 'unknown request');
        return json(
          confirmations.create({
            subject: who.subject,
            action: body.action,
            payloadHash: requestPayloadHash(r),
            resource: `request:${r.id}`,
          }),
        );
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'POST' && (m = u.pathname.match(/^\/api\/confirmations\/([^/]+)\/accept$/))) {
        if (headers.origin) throw new Http(403, 'confirmation must be accepted from this host');
        try {
          return json(confirmations.accept({ id: m[1], subject: who.subject }));
        } catch (err) {
          throw new Http((err as { status?: number }).status ?? 403, (err as Error).message);
        }
      }
      if (
        method === 'POST' &&
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        (m = u.pathname.match(/^\/api\/requests\/([^/]+)\/(approve|reject)$/))
      ) {
        const r = requests.get(m[1]);
        if (!r) throw new Http(404, 'unknown request');
        const action = m[2] === 'approve' ? 'request.approve' : 'request.reject';
        consume(who, r, action, body.confirmationId);
        const to = m[2] === 'approve' ? 'approved' : 'rejected';
        const next = {
          ...r,
          status: to,
          decidedBy: who.actor,
          decisionNote: body.note ?? '',
        } as ControlApiRequest;
        requests.set(r.id, next);
        audit.push({
          id: randomUUID(),
          ts: new Date(clock).toISOString(),
          slug: r.slug,
          event: `request.${to}`,
          actor: who.actor,
          subject: r.id,
        });
        return json(next);
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if (method === 'GET' && (m = u.pathname.match(/^\/api\/tenants\/([^/]+)\/audit$/))) {
        return json(
          audit
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            .filter((e) => e.slug === m![1] && e.event === u.searchParams.get('event'))
            .reverse(),
        );
      }
      throw new Http(404, 'not found');
    } catch (err) {
      if (err instanceof Http) return json({ error: err.message, ...err.details }, err.status);
      throw err;
    }
  }) as unknown as typeof fetch;

  return {
    fetchImpl,
    calls,
    audit,
    requests,
    advance: (ms: number) => {
      clock += ms;
    },
    opts: (humanToken: string | null) => ({
      baseUrl: 'http://control-api:8080',
      humanToken,
      fetchImpl,
    }),
  };
}

let api: ReturnType<typeof controlApi>;
beforeEach(() => {
  api = controlApi();
});

describe('decision confirmation sequence', () => {
  it('approve: preview, accept, approve with the confirmation, audit id; every call as the admin, no Origin', async () => {
    const preview = await previewDecision(api.opts(ADMIN), ID, 'approve');
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data).toMatchObject({
      requestId: ID,
      action: 'approve',
      slug: 'tenant-a-energy',
      kind: 'site-publish',
      status: 'needs-human',
      auditEvent: 'request.approved',
      auditStream: 'tenant-a-energy',
      pr: { url: 'https://github.com/your-org/site-repo/pull/42', number: 42 },
      sha: '0123456789abcdef0123456789abcdef01234567',
    });
    expect(preview.data.effect).toMatch(
      /Publishes tenant-a-energy's website to production at commit 01234567/,
    );
    expect(preview.data.confirmationId).toMatch(/^cnf_[0-9a-f]{32}$/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(api.requests.get(ID)!.status).toBe('needs-human');

    const done = await confirmDecision(
      api.opts(ADMIN),
      ID,
      'approve',
      preview.data.confirmationId,
      'ship it',
    );
    expect(done).toEqual({
      ok: true,
      data: {
        requestId: ID,
        action: 'approve',
        status: 'approved',
        decidedBy: 'human:casey@example.test via pulse',
        auditEvent: 'request.approved',
        auditId: api.audit[0].id,
        pr: { url: 'https://github.com/your-org/site-repo/pull/42', number: 42 },
      },
    });
    const cnf = preview.data.confirmationId;
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /api/requests/${ID}`,
      'POST /api/confirmations',
      `POST /api/confirmations/${cnf}/accept`,
      `POST /api/requests/${ID}/approve`,
      'GET /api/tenants/tenant-a-energy/audit?event=request.approved&limit=50',
    ]);
    expect(api.calls[1].body).toEqual({ action: 'request.approve', requestId: ID });
    expect(api.calls[3].body).toEqual({ confirmationId: cnf, note: 'ship it' });
    expect(new Set(api.calls.map((c) => c.bearer))).toEqual(new Set([ADMIN]));
    expect(api.calls.every((c) => c.origin === null)).toBe(true);
  });

  it('reject uses request.reject end to end', async () => {
    const preview = await previewDecision(api.opts(ADMIN), ID, 'reject');
    if (!preview.ok) throw new Error(preview.notice);
    expect(preview.data.effect).toMatch(/rejected\. Nothing is applied/);
    const done = await confirmDecision(api.opts(ADMIN), ID, 'reject', preview.data.confirmationId);
    expect(done).toMatchObject({
      ok: true,
      data: { status: 'rejected', auditEvent: 'request.rejected', auditId: api.audit[0].id },
    });
    expect(api.calls[1].body).toEqual({ action: 'request.reject', requestId: ID });
    expect(api.calls[3].body).toEqual({ confirmationId: preview.data.confirmationId });
  });

  it('is refused when the request changed after the preview (exact-action binding)', async () => {
    const preview = await previewDecision(api.opts(ADMIN), ID, 'approve');
    if (!preview.ok) throw new Error(preview.notice);
    api.requests.set(ID, {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      ...api.requests.get(ID)!,
      payload: { sha: 'fedcba9876543210fedcba9876543210fedcba98' },
    });
    const done = await confirmDecision(api.opts(ADMIN), ID, 'approve', preview.data.confirmationId);
    expect(done).toMatchObject({ ok: false, status: 403 });
    expect(!done.ok && done.notice).toMatch(/confirmation does not match this action/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(api.requests.get(ID)!.status).toBe('needs-human');
    expect(api.audit).toEqual([]);
  });

  it('is refused for the other action, a second use, another person, and after expiry', async () => {
    const p1 = await previewDecision(api.opts(ADMIN), ID, 'approve');
    if (!p1.ok) throw new Error(p1.notice);
    expect(
      await confirmDecision(api.opts(ADMIN), ID, 'reject', p1.data.confirmationId),
    ).toMatchObject({ ok: false, status: 403 });

    const p2 = await previewDecision(api.opts(ADMIN), ID, 'approve');
    if (!p2.ok) throw new Error(p2.notice);
    const other = await confirmDecision(
      api.opts(OTHER_ADMIN),
      ID,
      'approve',
      p2.data.confirmationId,
    );
    expect(!other.ok && other.notice).toMatch(/confirmation does not match this person/);

    const p3 = await previewDecision(api.opts(ADMIN), ID, 'approve');
    if (!p3.ok) throw new Error(p3.notice);
    api.advance(6 * 60_000);
    const late = await confirmDecision(api.opts(ADMIN), ID, 'approve', p3.data.confirmationId);
    expect(!late.ok && late.notice).toMatch(/confirmation expired/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(api.requests.get(ID)!.status).toBe('needs-human');

    const p4 = await previewDecision(api.opts(ADMIN), ID, 'reject');
    if (!p4.ok) throw new Error(p4.notice);
    expect(
      await confirmDecision(api.opts(ADMIN), ID, 'reject', p4.data.confirmationId),
    ).toMatchObject({ ok: true });
    const again = await confirmDecision(api.opts(ADMIN), ID, 'reject', p4.data.confirmationId);
    expect(!again.ok && again.notice).toMatch(/confirmation already used/);
    expect(api.audit).toHaveLength(1);
  });

  it('the fixture refuses what the server refuses: no confirmation, or one never accepted', async () => {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const direct = await api.fetchImpl('http://control-api:8080/api/requests/' + ID + '/approve', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}` },
      body: '{}',
    });
    expect(direct.status).toBe(403);
    expect(await direct.json()).toMatchObject({
      error: 'confirmation required',
      confirmationId: expect.stringMatching(/^cnf_/),
    });
    const created = (await (
      await api.fetchImpl('http://control-api:8080/api/confirmations', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ action: 'request.approve', requestId: ID }),
      })
    ).json()) as { id: string };
    const unaccepted = await api.fetchImpl(`http://control-api:8080/api/requests/${ID}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ confirmationId: created.id }),
    });
    expect(await unaccepted.json()).toEqual({
      error: 'confirmation has not been accepted in the browser',
    });
  });

  it('a viewer (no hub-admins group) gets a clear 403 notice and nothing is created', async () => {
    const out = await previewDecision(api.opts(VIEWER), ID, 'approve');
    expect(out).toMatchObject({ ok: false, status: 403 });
    expect(!out.ok && out.notice).toBe(
      'The Control API refused this for your account (403: human principal is in no hub-admin group). Hub admin actions need the hub realm group `hub-admins`.',
    );
    expect(api.calls).toHaveLength(1);
  });

  it('fails closed without a human token: 401 with reauth, no Control API call', async () => {
    expect(await previewDecision(api.opts(null), ID, 'approve')).toMatchObject({
      ok: false,
      status: 401,
      reauth: true,
    });
    expect(
      await confirmDecision(api.opts(null), ID, 'approve', `cnf_${'a'.repeat(32)}`),
    ).toMatchObject({ ok: false, status: 401, reauth: true });
    expect(api.calls).toEqual([]);
  });

  it('refuses a request that is no longer needs-human, and malformed ids, before writing', async () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    api.requests.set(ID, { ...api.requests.get(ID)!, status: 'approved' });
    expect(await previewDecision(api.opts(ADMIN), ID, 'approve')).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(await previewDecision(api.opts(ADMIN), '../tokens', 'approve')).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await confirmDecision(api.opts(ADMIN), ID, 'approve', 'cnf_../../tokens')).toMatchObject(
      { ok: false, status: 400 },
    );
    expect(api.calls.map((c) => c.method)).toEqual(['GET']);
  });
});

describe('decisionEffect', () => {
  const r = (kind: string): ControlApiRequest => ({
    id: 'abcdef0123',
    slug: 'brightwire',
    kind: kind as never,
    summary: '',
    status: 'needs-human',
  });
  it('names the effect per kind', () => {
    expect(decisionEffect(r('pack-pin'), 'approve')).toMatch(/opens the pin pull request/);
    expect(decisionEffect(r('budget'), 'approve')).toMatch(/fleet pull request or directive/);
    expect(decisionEffect(r('budget'), 'reject')).toMatch(/rejected/);
  });
});
