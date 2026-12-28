import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRouter } from '../src/app.js';
import {
  validateWorkspaceBinding,
  validateWorkspaceBindingState,
  WorkspaceBindings,
} from '../src/workspace-bindings.js';

const binding = {
  requesterKind: 'human',
  issuer: 'https://identity.example/realms/tenant',
  subject: 'stable-keycloak-sub',
  actor: 'sales',
  actorKind: 'persona',
  connection: 'google',
  purpose: 'diagnostics',
};

test('registry accepts stable issuer/subject identity and denies client-chosen authority', () => {
  assert.deepEqual(validateWorkspaceBinding(binding), binding);
  for (const bad of [
    { ...binding, state: 'active' },
    { ...binding, purpose: 'ingestion' },
    { ...binding, issuer: 'person@example.com' },
    { ...binding, issuer: 'http://identity.example/realm' },
    { ...binding, issuer: 'https://user:pass@identity.example/realm' },
    { ...binding, subject: 'person@example.com another' },
    { ...binding, actor: '../other' },
  ])
    assert.throws(
      () => validateWorkspaceBinding(bad),
      (e) => e.status === 400,
    );
  assert.deepEqual(validateWorkspaceBindingState({ state: 'disabled', expectedRevision: 2 }), {
    state: 'disabled',
    expectedRevision: 2,
  });
  for (const bad of [
    { state: 'active' },
    { state: 'pending', expectedRevision: 1 },
    { state: 'active', expectedRevision: 0 },
    { state: 'active', expectedRevision: 1, issuer: 'forged' },
  ]) {
    assert.throws(
      () => validateWorkspaceBindingState(bad),
      (e) => e.status === 400,
    );
  }
});

test('only the hub can manage bindings; changes are audited without identity subjects', async () => {
  const calls = [];
  const audit = [];
  const registry = {
    create: async (slug, input, by) => {
      calls.push(['create', slug, input, by]);
      return { id: 'binding-1', ...input, state: 'pending', revision: 1 };
    },
    list: async (slug) => {
      calls.push(['list', slug]);
      return [];
    },
    setState: async (slug, id, input, by) => {
      calls.push(['state', slug, id, input, by]);
      return { id, state: input.state, revision: 2 };
    },
  };
  const router = buildRouter({
    tenants: { mustExist: async () => ({ slug: 'pilot' }) },
    workspaceBindings: registry,
    audit: { append: async (event) => audit.push(event) },
  });
  const invoke = (method, path, principal, body) => {
    const match = router.match(method, path);
    return match.route.handlers[0]({ principal, params: match.params, body });
  };
  for (const principal of [
    { kind: 'tenant', slug: 'pilot' },
    { kind: 'hub-agent', scopes: ['tenants:read'] },
    { kind: 'human', binding: 'hub' },
    { kind: 'runner' },
  ]) {
    await assert.rejects(
      invoke('POST', '/api/tenants/pilot/workspace-bindings', principal, binding),
      (e) => e.status === 403,
    );
    await assert.rejects(
      invoke('GET', '/api/tenants/pilot/workspace-bindings', principal),
      (e) => e.status === 403,
    );
    await assert.rejects(
      invoke('PATCH', '/api/tenants/pilot/workspace-bindings/binding-1', principal, {
        state: 'active',
        expectedRevision: 1,
      }),
      (e) => e.status === 403,
    );
  }
  assert.equal(calls.length, 0);
  assert.equal(audit.length, 0);
  const hub = { kind: 'hub' };
  const made = await invoke('POST', '/api/tenants/pilot/workspace-bindings', hub, binding);
  assert.equal(made.status, 201);
  assert.equal(made.body.state, 'pending');
  await invoke('GET', '/api/tenants/pilot/workspace-bindings', hub);
  await invoke('PATCH', '/api/tenants/pilot/workspace-bindings/binding-1', hub, {
    state: 'active',
    expectedRevision: 1,
  });
  assert.deepEqual(
    calls.map((c) => c[0]),
    ['create', 'list', 'state'],
  );
  assert.deepEqual(
    audit.map((e) => e.event),
    ['workspace.binding.created', 'workspace.binding.state'],
  );
  assert.equal(JSON.stringify(audit).includes(binding.subject), false);
});

test('registry queries bind identifiers as parameters and state changes require expected revision', async () => {
  const queries = [];
  const pool = {
    query: async (sql, args) => {
      queries.push({ sql, args });
      if (sql.startsWith('INSERT'))
        return { rows: [{ id: args[0], state: 'pending', revision: 1 }] };
      if (sql.startsWith('UPDATE'))
        return { rows: [{ id: args[1], state: args[2], revision: args[4] + 1 }] };
      return { rows: [] };
    },
  };
  const registry = new WorkspaceBindings(pool);
  await registry.create('pilot', binding, 'hub');
  await registry.setState('pilot', 'binding-1', { state: 'active', expectedRevision: 1 }, 'hub');
  await registry.activeFor('pilot', binding.issuer, binding.subject);
  assert.equal(queries.length, 3);
  assert.equal(queries[0].args[3], binding.issuer);
  assert.equal(queries[1].args[4], 1);
  assert.match(queries[1].sql, /revision = \$5 AND state <> \$3/);
  assert.match(queries[2].sql, /state = 'active'/);
  assert.equal(queries[2].args[0], 'pilot');
});

test('stale revisions fail closed and a binding cannot be transitioned across tenants', async () => {
  const pool = {
    query: async (sql, args) => {
      if (sql.startsWith('UPDATE')) return { rows: [] };
      if (args[0] === 'other-tenant') return { rows: [] };
      return { rows: [{ revision: 2, state: 'active' }] };
    },
  };
  const registry = new WorkspaceBindings(pool);
  await assert.rejects(
    registry.setState('pilot', 'binding-1', { state: 'disabled', expectedRevision: 1 }, 'hub'),
    (e) => e.status === 409,
  );
  await assert.rejects(
    registry.setState(
      'other-tenant',
      'binding-1',
      { state: 'disabled', expectedRevision: 1 },
      'hub',
    ),
    (e) => e.status === 404,
  );
});
