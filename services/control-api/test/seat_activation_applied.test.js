// POST /api/requests/:id/applied (gateway templates F11, GT18 follow-up): hub-only, except the deployment seat named as
// a seat-activation request's executor may close that request (the transition itself still demands the PR links).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRouter } from '../src/app.js';

function route(records) {
  const transitions = [];
  const requests = {
    get: async (id) => records[id] || null,
    transition: async (id, to, principal, note) => {
      transitions.push({ id, to, persona: principal.persona || principal.kind, note });
      return { id, status: to };
    },
  };
  const router = buildRouter({
    tenants: {},
    directives: {},
    telemetry: {},
    requests,
    tokens: {},
    audit: {},
    breakglass: {},
  });
  const { route: r, params } = router.match('POST', '/api/requests/REQ/applied');
  const call = (principal, id = 'REQ') =>
    r.handlers[r.handlers.length - 1]({
      principal,
      params: { ...params, id },
      body: { note: 'packs https://github.com/o/p/pull/1 fleet https://github.com/o/f/pull/2' },
    });
  return { call, transitions };
}

const diego = { kind: 'hub-agent', persona: 'diego-deployment', scopes: [] };
const sonya = { kind: 'hub-agent', persona: 'sonya-support', scopes: ['requests:approve'] };
const seat = {
  kind: 'seat-activation',
  application: { mode: 'deployment-seat', executor: 'diego-deployment' },
};

test('the executor seat closes its seat-activation; any other hub agent or kind stays hub-only', async () => {
  const { call, transitions } = route({
    REQ: seat,
    BUDGET: { kind: 'budget', application: { executor: 'diego-deployment' } },
  });
  assert.equal((await call(diego)).status, 'applied');
  assert.deepEqual(
    transitions.map((t) => t.persona),
    ['diego-deployment'],
  );
  await assert.rejects(call(sonya), (e) => e.status === 403);
  await assert.rejects(call(diego, 'BUDGET'), (e) => e.status === 403, 'other kinds stay hub-only');
  await assert.rejects(call(diego, 'MISSING'), (e) => e.status === 403);
  assert.equal(
    (await call({ kind: 'hub', slug: null })).status,
    'applied',
    'the hub token still works',
  );
});
