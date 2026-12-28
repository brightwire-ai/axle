// OP10: the checked-in matrix matches the live human route list and role scopes,
// and every missing tool stays an explicit gap.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HUMAN_ROUTES } from '../src/app.js';
import {
  edgeOperations,
  implementedOperations,
  implementedRouteMap,
  operatorContract,
  plannedOperations,
} from '../src/operator-contract.js';
import { CORE_APPROVAL_ROLES, HUMAN_ONLY_SCOPES, HUMAN_ROLES } from '../src/scopes.js';

test('implemented contract routes are exactly HUMAN_ROUTES', () => {
  assert.deepEqual(implementedRouteMap(), HUMAN_ROUTES);
});

test('every implemented scope is on both human roles, and no forbidden scope is', () => {
  for (const op of implementedOperations()) {
    for (const role of Object.keys(HUMAN_ROLES)) {
      assert.ok(HUMAN_ROLES[role].includes(op.scope), `${role} missing ${op.scope} for ${op.id}`);
    }
    assert.equal(operatorContract.forbiddenScopes.includes(op.scope), false, op.id);
  }
  for (const scope of operatorContract.forbiddenScopes) {
    for (const role of Object.values(HUMAN_ROLES)) assert.equal(role.includes(scope), false, scope);
  }
});

test('hub-admin is the only core-approval role; launch clients are not roles', () => {
  assert.deepEqual(CORE_APPROVAL_ROLES, ['hub-admin']);
  assert.deepEqual(Object.keys(operatorContract.roles), ['hub-admin']);
  assert.equal(operatorContract.roles['hub-admin'].coreApproval, true);
  for (const client of operatorContract.launchClients) {
    assert.equal(Object.hasOwn(HUMAN_ROLES, client), false, client);
  }
  assert.deepEqual([...operatorContract.launchClients], ['claude-code', 'codex', 'cursor']);
});

test('human-only scopes stay off persona roles and on the operator for their planned tools', () => {
  const used = new Set(
    operatorContract.operations
      .filter((op) => HUMAN_ONLY_SCOPES.includes(op.scope))
      .map((op) => op.scope),
  );
  for (const scope of HUMAN_ONLY_SCOPES) assert.ok(used.has(scope), scope);
});

test('protected writes require F18 confirmation; ordinary reads do not', () => {
  for (const op of implementedOperations()) {
    if (op.method === 'GET' || op.id === 'confirmations.create' || op.id === 'confirmations.accept')
      assert.equal(op.confirmation, 'none', op.id);
    else assert.equal(op.confirmation, 'f18', op.id);
  }
});

test('planned tools name a gap and do not invent a route', () => {
  const planned = plannedOperations();
  assert.ok(planned.length >= 8);
  for (const op of planned) {
    assert.equal(op.method, null);
    assert.equal(op.pattern, null);
    assert.match(op.gap, /OP\d/);
  }
  const tools = new Set(planned.map((op) => op.tool));
  for (const name of ['operator_queue', 'ticket_attest', 'pr_decide']) {
    assert.ok(tools.has(name), name);
  }
  assert.equal(tools.has('operator_identity'), false);
  assert.equal(tools.has('request_reject'), false, 'reject is implemented');
  assert.equal(tools.has('requests_preview'), false, 'preview is implemented');
  assert.equal(tools.has('request_preview'), false, 'preview is implemented');
});

test('approve still names the OP11a confirmation gap, and coreApproval is enforced', () => {
  const approve = operatorContract.operations.find((op) => op.id === 'requests.approve');
  assert.match(approve.gap, /coreApproval/);
  assert.match(approve.gap, /OP11a/);
  assert.match(approve.gap, /enforced/);
});

test('identity and capabilities are edge tools, not Control API routes', () => {
  assert.deepEqual(
    edgeOperations()
      .map((op) => op.id)
      .sort(),
    ['operator.capabilities', 'operator.identity'],
  );
});

test('request preview is the hub-admin revision read', () => {
  const preview = operatorContract.operations.find((op) => op.id === 'requests.preview');
  assert.equal(preview.status, 'implemented');
  assert.equal(preview.method, 'GET');
  assert.equal(preview.pattern, '/api/requests/:id/preview');
  assert.equal(preview.binding, 'hub');
  assert.equal(preview.scope, 'requests:read');
  assert.equal(preview.confirmation, 'none');
  assert.equal(HUMAN_ROUTES['GET /api/requests/:id/preview'], 'hub');
  assert.match(preview.gap, /site-publish/);
});

test('reject is the human route POST /api/requests/:id/reject', () => {
  const reject = operatorContract.operations.find((op) => op.id === 'requests.reject');
  assert.equal(reject.status, 'implemented');
  assert.equal(reject.method, 'POST');
  assert.equal(reject.pattern, '/api/requests/:id/reject');
  assert.equal(reject.binding, 'hub');
  assert.equal(reject.scope, 'requests:approve');
  assert.equal(reject.confirmation, 'f18');
  assert.match(reject.gap, /OP11a/);
  assert.equal(HUMAN_ROUTES['POST /api/requests/:id/reject'], 'hub');
});

test('request comments are a read on the record, and the write is not an operator confirmation', () => {
  const comments = operatorContract.operations.find((op) => op.id === 'requests.comments');
  assert.equal(comments.status, 'implemented');
  assert.equal(comments.method, 'GET');
  assert.equal(comments.pattern, '/api/requests/:id/comments');
  assert.equal(comments.binding, 'record');
  assert.equal(comments.scope, 'requests:read');
  assert.equal(comments.confirmation, 'none');
  assert.match(comments.gap, /payloadHash/);
  assert.match(comments.gap, /updatedAt/);
  assert.equal(HUMAN_ROUTES['GET /api/requests/:id/comments'], 'record');
  assert.equal(HUMAN_ROUTES['POST /api/requests/:id/comments'], undefined);
  assert.equal(
    operatorContract.operations.some(
      (op) => op.pattern === '/api/requests/:id/comments' && op.method === 'POST',
    ),
    false,
  );
});

test('close is the human route POST /api/requests/:id/close and is not a refusal', () => {
  const close = operatorContract.operations.find((op) => op.id === 'requests.close');
  assert.equal(close.status, 'implemented');
  assert.equal(close.method, 'POST');
  assert.equal(close.pattern, '/api/requests/:id/close');
  assert.equal(close.binding, 'hub');
  assert.equal(close.scope, 'requests:approve');
  assert.equal(close.confirmation, 'f18');
  assert.match(close.gap, /not a refusal/);
  assert.match(close.gap, /correction/);
  assert.equal(HUMAN_ROUTES['POST /api/requests/:id/close'], 'hub');
});
