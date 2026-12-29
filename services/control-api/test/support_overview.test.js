import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler, requestListFilter } from '../src/app.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { MemoryPlansStore, PlansService } from '../src/plans.js';
import { Requests } from '../src/requests.js';

function makeOverviewPool(seedRequests = [], seedComments = []) {
  const tables = {
    requests: [...seedRequests],
    request_comments: [...seedComments],
  };
  return {
    tables,
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('SELECT id, slug, kind, summary')) {
        let rows = [...tables.requests];
        if (s.includes('WHERE id = $1')) {
          rows = rows.filter((r) => r.id === params[0]);
        } else {
          rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          rows = rows.slice(0, Number(params[0]) || 100);
        }
        return {
          rows: rows.map((r) => ({
            id: r.id,
            slug: r.slug,
            kind: r.kind,
            summary: r.summary,
            payload: r.payload,
            status: r.status,
            requester: r.requester,
            decidedBy: r.decided_by,
            decisionNote: r.decision_note,
            approval: r.approval,
            application: r.application,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
            appliedAt: r.applied_at,
            closeReason: r.close_reason,
            trackingRef: r.tracking_ref,
          })),
          rowCount: rows.length,
        };
      }
      if (s.startsWith('SELECT DISTINCT ON (request_id)')) {
        const ids = new Set(params[0] || []);
        const out = [];
        for (const id of ids) {
          const cs = tables.request_comments
            .filter((c) => c.request_id === id)
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
          if (cs.length) {
            out.push({
              requestId: id,
              author: cs[0].author,
              createdAt: cs[0].created_at,
              count: cs.length,
            });
          }
        }
        return { rows: out, rowCount: out.length };
      }
      if (s.includes('FROM request_comments WHERE request_id = $1')) {
        const rows = tables.request_comments
          .filter((c) => c.request_id === params[0])
          .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
          .map((c) => ({
            id: c.id,
            requestId: c.request_id,
            author: c.author,
            body: c.body,
            createdAt: c.created_at,
          }));
        return { rows, rowCount: rows.length };
      }
      if (s.startsWith('UPDATE requests SET status = $2')) {
        const r = tables.requests.find((x) => x.id === params[0]);
        if (!r) return { rows: [], rowCount: 0 };
        r.status = params[1];
        if (params[2] !== null) r.decided_by = params[2];
        r.decision_note = params[3];
        r.updated_at = new Date().toISOString();
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('SELECT count(*)::int AS total FROM requests')) {
        return { rows: [{ total: tables.requests.length }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

test('requestListFilter normalizes ?status=needs-admin to needs-human and deduplicates', () => {
  const q = (s) => new URLSearchParams(s);
  assert.equal(requestListFilter(q('status=needs-admin')).status, 'needs-human');
  assert.equal(requestListFilter(q('status=needs-admin,needs-human')).status, 'needs-human');
  assert.deepEqual(requestListFilter(q('status=open,needs-admin')).status, ['open', 'needs-human']);
});

test('GET /api/hub/support/overview computes live KPIs, G3-safe tickets with zero raw customer text, and pendingApproval descriptors; GET /api/hub/approvals & POST /needs-admin work', async () => {
  const SECRET_CUSTOMER_TEXT = 'CUSTOMER_PRIVATE_PROMPT_XYZ_DO_NOT_LEAK';
  const SECRET_COMMENT_TEXT = 'PRIVATE_COMMENT_BODY_ABC_DO_NOT_LEAK';
  const pool = makeOverviewPool(
    [
      {
        id: 'req-open-1',
        slug: 'alpha',
        kind: 'support',
        summary: SECRET_CUSTOMER_TEXT,
        payload: {
          category: 'ops',
          urgency: 'normal',
          cardId: 'card-101',
          rawNote: SECRET_CUSTOMER_TEXT,
        },
        status: 'open',
        requester: 'tenant:alpha',
        decided_by: null,
        decision_note: '',
        approval: null,
        application: null,
        created_at: '2026-12-29T10:00:00.000Z',
        updated_at: '2026-12-29T10:00:00.000Z',
        applied_at: null,
        close_reason: null,
        tracking_ref: null,
      },
      {
        id: 'req-needs-admin-1',
        slug: 'beta',
        kind: 'secret-rotate',
        summary: SECRET_CUSTOMER_TEXT,
        payload: { name: 'tenant--beta--API_KEY' },
        status: 'needs-human',
        requester: 'tenant:beta',
        decided_by: 'hub-agent:sonya-support',
        decision_note: SECRET_CUSTOMER_TEXT,
        approval: {
          delegation: { allowed: false, rule: 'not-delegable' },
          at: '2026-12-29T10:05:00.000Z',
        },
        application: null,
        created_at: '2026-12-29T10:00:00.000Z',
        updated_at: '2026-12-29T10:05:00.000Z',
        applied_at: null,
        close_reason: null,
        tracking_ref: null,
      },
      {
        id: 'req-resolved-auto',
        slug: 'alpha',
        kind: 'support',
        summary: SECRET_CUSTOMER_TEXT,
        payload: {},
        status: 'closed',
        requester: 'tenant:alpha',
        decided_by: 'hub-agent:sonya-support',
        decision_note: SECRET_CUSTOMER_TEXT,
        approval: { kind: 'hub-agent', at: '2026-12-29T10:20:00.000Z' },
        application: null,
        created_at: '2026-12-29T10:00:00.000Z',
        updated_at: '2026-12-29T10:20:00.000Z',
        applied_at: null,
        close_reason: 'already_resolved',
        tracking_ref: 'https://github.com/example-org/platform/pull/99',
      },
      {
        id: 'req-resolved-admin',
        slug: 'beta',
        kind: 'budget',
        summary: SECRET_CUSTOMER_TEXT,
        payload: { monthlyUsd: 200 },
        status: 'applied',
        requester: 'tenant:beta',
        decided_by: 'human:admin@example.test',
        decision_note: '',
        approval: { kind: 'human', at: '2026-12-29T10:10:00.000Z' },
        application: { appliedAt: '2026-12-29T10:40:00.000Z' },
        created_at: '2026-12-29T10:00:00.000Z',
        updated_at: '2026-12-29T10:40:00.000Z',
        applied_at: '2026-12-29T10:40:00.000Z',
        close_reason: null,
        tracking_ref: null,
      },
    ],
    [
      {
        id: 'cm-1',
        request_id: 'req-resolved-auto',
        author: 'hub-agent:sonya-support',
        body: SECRET_COMMENT_TEXT,
        created_at: '2026-12-29T10:02:00.000Z',
      },
    ],
  );

  const audit = {
    async append() {
      return { id: 'aud-1' };
    },
  };
  const requests = new Requests({ pool, audit, now: () => Date.parse('2026-12-29T11:00:00.000Z') });
  const plans = new PlansService({
    store: new MemoryPlansStore(),
    resolvePolicy: async () => ({
      valid: true,
      resolvedSha: 'sha256:p',
      policy: { security_floor_version: 'v1', actions: { allow: [] } },
    }),
    audit,
  });

  const confirmations = new ConfirmationStore({
    now: () => Date.parse('2026-12-29T11:00:00.000Z'),
  });
  const router = buildRouter({ requests, plans, confirmations, audit, hubSlug: 'hub' });
  const principals = {
    'tok-admin': {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'admin@example.test',
      subject: 'sub-admin',
      scopes: ['requests:read', 'requests:approve', 'requests:triage'],
    },
    'tok-assistant': {
      kind: 'assistant',
      tier: 'restricted',
      clientId: 'haa',
      scopes: ['assistant:plans-read'],
    },
    'tok-tenant': {
      kind: 'tenant',
      slug: 'alpha',
      scopes: ['requests:create'],
    },
    'tok-agent': {
      kind: 'hub-agent',
      persona: 'sonya-support',
      binding: 'hub',
      scopes: ['requests:triage', 'requests:read'],
    },
  };
  const handler = createHandler({
    router,
    authenticator: {
      async authenticate(req) {
        const tok = String(req.headers.authorization || '')
          .replace(/^Bearer\s+/i, '')
          .trim();
        return principals[tok] || null;
      },
    },
  });

  const call = (tok, method, path, body = null) =>
    new Promise((resolve, reject) => {
      const srv = http.createServer(handler);
      srv.listen(0, '127.0.0.1', async () => {
        try {
          const { port } = srv.address();
          const res = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers: {
              ...(tok ? { authorization: `Bearer ${tok}` } : {}),
              ...(body ? { 'content-type': 'application/json' } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          const text = await res.text();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.status, body: json ?? text, raw: text });
        } catch (err) {
          reject(err);
        } finally {
          srv.close();
        }
      });
    });

  // Non-human callers are refused on overview and approvals
  for (const tok of ['tok-assistant', 'tok-tenant', 'tok-agent']) {
    assert.equal((await call(tok, 'GET', '/api/hub/support/overview')).status, 403);
    assert.equal((await call(tok, 'GET', '/api/hub/approvals')).status, 403);
  }

  // Human hub-admin reads live overview
  const ov = await call('tok-admin', 'GET', '/api/hub/support/overview?limit=500');
  assert.equal(ov.status, 200);
  // Strictly G3-safe: zero raw customer bodies/summaries/comments anywhere in response!
  assert.ok(
    !ov.raw.includes(SECRET_CUSTOMER_TEXT),
    'overview must NOT leak raw customer summary/payload/notes',
  );
  assert.ok(!ov.raw.includes(SECRET_COMMENT_TEXT), 'overview must NOT leak raw comment bodies');

  const { kpis, tickets } = ov.body;
  assert.equal(tickets.length, 4);
  assert.equal(kpis.openCount, 2);
  assert.equal(kpis.awaitingAdminApproval, 1);
  assert.equal(kpis.resolvedCount, 2);
  assert.equal(kpis.resolutionVolume.autoResolved, 1);
  assert.equal(kpis.resolutionVolume.adminApproved, 1);
  assert.equal(kpis.timeToFirstResponseMs.sample, 3);
  assert.equal(kpis.timeToResolutionMs.sample, 2);
  assert.equal(kpis.escalationRate.total, 4);
  assert.ok(kpis.escalationRate.ratio > 0);

  const openTicket = tickets.find((t) => t.id === 'req-open-1');
  assert.deepEqual(openTicket.cardRef, {
    boardId: null,
    cardId: 'card-101',
    listName: 'Open',
    url: null,
  });

  const needsAdminTicket = tickets.find((t) => t.id === 'req-needs-admin-1');
  assert.equal(needsAdminTicket.queueState, 'needs-admin');
  assert.equal(needsAdminTicket.legacyListName, 'Needs Admin');
  assert.ok(needsAdminTicket.pendingApproval);
  assert.equal(needsAdminTicket.pendingApproval.approvalId, 'req:req-needs-admin-1');
  assert.equal(needsAdminTicket.pendingApproval.tierCode, 'T3_VERIFIED');
  assert.equal(needsAdminTicket.pendingApproval.riskTier, 'human-only');
  assert.equal(needsAdminTicket.pendingApproval.requiresConfirmationStep, true);
  assert.deepEqual(needsAdminTicket.pendingApproval.scope, {
    tenant: 'beta',
    resource: 'request:req-needs-admin-1',
    target: 'beta:secret-rotate',
  });

  // GET /api/hub/approvals & GET /api/hub/approvals/:id
  const listRes = await call('tok-admin', 'GET', '/api/hub/approvals?status=pending&limit=50');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.approvals.length, 2);

  const detailRes = await call('tok-admin', 'GET', '/api/hub/approvals/req:req-needs-admin-1');
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.approvalId, 'req:req-needs-admin-1');
  assert.equal(detailRes.body.tierCode, 'T3_VERIFIED');
  assert.deepEqual(detailRes.body.scope, {
    tenant: 'beta',
    resource: 'request:req-needs-admin-1',
    target: 'beta:secret-rotate',
  });

  // POST /api/confirmations accepts approval.approve for request targets, and
  // rejecting a T3_VERIFIED request succeeds 1-click without confirmationId
  const cnfRes = await call('tok-admin', 'POST', '/api/confirmations', {
    action: 'approval.approve',
    approvalId: 'req:req-needs-admin-1',
  });
  assert.equal(cnfRes.status, 200);
  assert.ok(cnfRes.body.id);

  // Approving T3_VERIFIED without confirmationId is still refused 403
  const unconfirmedApprove = await call(
    'tok-admin',
    'POST',
    '/api/hub/approvals/req:req-needs-admin-1/approve',
    { surface: 'pulse-support', payloadHash: detailRes.body.payloadHash },
  );
  assert.equal(unconfirmedApprove.status, 403);
  assert.equal(unconfirmedApprove.body.code, 'confirmation_required');

  // Rejecting T3_VERIFIED without confirmationId succeeds cleanly (200)
  const rejected = await call(
    'tok-admin',
    'POST',
    '/api/hub/approvals/req:req-needs-admin-1/reject',
    { surface: 'pulse-support', payloadHash: detailRes.body.payloadHash, note: 'Not authorized' },
  );
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'rejected');

  // preview() includes additive needsAdmin alongside needsHuman
  const preview = await requests.preview('req-open-1');
  assert.equal(preview.needsHuman, false);
  assert.equal(preview.needsAdmin, false);

  // POST /api/requests/:id/needs-admin delegates identically to /needs-human
  const moved = await call('tok-agent', 'POST', '/api/requests/req-open-1/needs-admin', {
    note: 'Escalating to admin review',
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.status, 'needs-human');
  const movedPreview = await requests.preview('req-open-1');
  assert.equal(movedPreview.needsHuman, true);
  assert.equal(movedPreview.needsAdmin, true);
});
