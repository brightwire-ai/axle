// Scopes and roles (PRD 9.2, 12.2): the role table maps onto the closed scope
// set, requireScope enforces it per principal kind, actorOf names the actor.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  actorOf,
  hasScope,
  requireHubOrScope,
  requireScope,
  requireTenantOrScope,
} from '../src/auth.js';
import {
  CORE_APPROVAL_ROLES,
  HUB_GRANTED_SCOPES,
  HUMAN_ONLY_SCOPES,
  HUMAN_ROLE_NAMES,
  HUMAN_ROLES,
  MENTION_QUEUE_SCOPES,
  ROLE_NAMES,
  ROLES,
  resolveScopes,
  SCOPES,
  scopesForHumanRole,
  scopesForRole,
} from '../src/scopes.js';

test('every role maps onto the closed scope set; admin holds all of them but the hub-granted and human-only ones', () => {
  assert.equal(SCOPES.length, 44);
  assert.deepEqual(
    ROLE_NAMES.filter((r) => ROLES[r].includes('cloud-power:read')).sort(),
    [...ROLE_NAMES].sort(),
  );
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('foundry:read')).sort(), [
    'admin',
    'modelops',
  ]);
  // docs/plan/llm-proxy-management-plan.md: every operating role reads the LiteLLM catalog; only modelops (and
  // admin) reconciles or probes; the reviewer seat never touches the proxy.
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('llmproxy:read')).sort(), [
    'admin',
    'deployment',
    'governance',
    'modelops',
    'reliability',
    'support',
  ]);
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('llmproxy:reconcile')).sort(), [
    'admin',
    'modelops',
  ]);
  for (const role of ROLE_NAMES)
    assert.ok(ROLES[role].includes('repos:read'), `${role} reads repositories`);
  for (const role of ROLE_NAMES)
    assert.ok(
      ROLES[role].includes('repos:write'),
      `${role} writes repositories through the merge-class gate`,
    );
  assert.ok(
    !HUMAN_ROLES['hub-admin'].includes('repos:write'),
    'a human hub admin does not carry hub-agent repository writes',
  );
  for (const role of ROLE_NAMES)
    assert.ok(ROLES[role].includes('releases:read'), `${role} reads the release catalog`);
  assert.deepEqual([...ROLE_NAMES].sort(), [
    'admin',
    'deployment',
    'governance',
    'modelops',
    'reliability',
    'reviewer',
    'support',
  ]);
  for (const [role, scopes] of Object.entries(ROLES)) {
    for (const s of scopes) assert.ok(SCOPES.includes(s), `${role}: ${s} is not a scope`);
    assert.equal(new Set(scopes).size, scopes.length, `${role} has duplicate scopes`);
  }
  // admin is every scope except the hub-granted ones (tokens:mint), the human-only ones (ADR-010), and the mention-queue ones: no hub-agent role carries those.
  assert.deepEqual(HUB_GRANTED_SCOPES, ['tokens:mint']);
  assert.deepEqual(HUMAN_ONLY_SCOPES, [
    'tickets:decide',
    'tickets:attest',
    'breakglass:write',
    'secrets:write-value',
  ]);
  assert.deepEqual(
    [...scopesForRole('admin')].sort(),
    SCOPES.filter(
      (s) =>
        !HUB_GRANTED_SCOPES.includes(s) &&
        !HUMAN_ONLY_SCOPES.includes(s) &&
        !MENTION_QUEUE_SCOPES.includes(s),
    ).sort(),
  );
  for (const role of ROLE_NAMES)
    for (const s of HUMAN_ONLY_SCOPES)
      assert.ok(!ROLES[role].includes(s), `hub-agent role ${role} never carries ${s}`);
  for (const role of ROLE_NAMES)
    assert.ok(!ROLES[role].includes('tokens:mint'), `${role} never carries tokens:mint`);
  assert.ok(scopesForRole('reliability').includes('directives:restart'));
  assert.ok(!scopesForRole('reliability').includes('requests:approve'));
  assert.ok(scopesForRole('support').includes('requests:approve'));
  assert.ok(scopesForRole('support').includes('requests:triage'));
  assert.ok(scopesForRole('admin').includes('requests:triage'));
  assert.ok(!scopesForRole('reliability').includes('requests:triage'));
  assert.ok(!scopesForRole('reviewer').includes('requests:triage'));
  assert.deepEqual(
    ROLE_NAMES.filter((r) => ROLES[r].includes('requests:cancel')).sort(),
    [...ROLE_NAMES].sort(),
    'every hub-agent role can cancel; it is not an admin-role privilege',
  );
  assert.ok(
    !HUMAN_ROLES['hub-admin'].includes('requests:cancel'),
    'a human hub admin does not carry the hub-agent scope',
  );
  assert.ok(scopesForRole('reviewer').includes('reviews:post'));
  assert.ok(!scopesForRole('reviewer').includes('runners:create'));
  // Provision plan 4.2: secrets:provision is admin + deployment only; read-meta also reliability/support;
  // nobody but admin/deployment can mint a secret container or version.
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('secrets:provision')).sort(), [
    'admin',
    'deployment',
  ]);
  // HC11: running a build trigger is admin + deployment only.
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('releases:build')).sort(), [
    'admin',
    'deployment',
  ]);
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('secrets:read-meta')).sort(), [
    'admin',
    'deployment',
    'reliability',
    'support',
  ]);
  for (const r of ['governance', 'modelops', 'reviewer'])
    assert.ok(
      !ROLES[r].includes('secrets:provision') && !ROLES[r].includes('secrets:read-meta'),
      `${r} never touches secrets`,
    );
  // Capabilities plan 4.2: diagnostics:read for the roles that diagnose spokes and rollouts; not governance, not reviewer.
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('diagnostics:read')).sort(), [
    'admin',
    'deployment',
    'modelops',
    'reliability',
    'support',
  ]);
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('identity:read')).sort(), [
    'admin',
    'deployment',
    'governance',
    'modelops',
    'reliability',
    'reviewer',
    'support',
  ]);
  assert.deepEqual(ROLE_NAMES.filter((r) => ROLES[r].includes('identity:write')).sort(), [
    'admin',
    'deployment',
    'support',
  ]);
  assert.deepEqual(scopesForRole('nope'), []);
  scopesForRole('admin').pop();
  assert.equal(
    ROLES.admin.length,
    SCOPES.length -
      HUB_GRANTED_SCOPES.length -
      HUMAN_ONLY_SCOPES.length -
      MENTION_QUEUE_SCOPES.length,
    'scopesForRole returns a copy',
  );
  for (const role of ROLE_NAMES)
    for (const s of MENTION_QUEUE_SCOPES)
      assert.ok(!ROLES[role].includes(s), `hub-agent role ${role} never carries ${s}`);
});

test('human roles (ADR-010 (1), role ladder): hub-admin is the only human role, narrower than admin, never mintable', () => {
  // secrets:read-meta: the hub Secrets page (PULSE-SECRETS), names and metadata only, GET /api/secrets only.
  // secrets:write-value: secret entry (2026-10-09), POST /api/secrets/:name/value only; human-only, values never returned.
  const OPERATOR = [
    'fleet:read',
    'tenants:read',
    'diagnostics:read',
    'llmproxy:read',
    'foundry:read',
    'audit:read',
    'releases:read',
    'requests:read',
    'tickets:read',
    'repos:read',
    'secrets:read-meta',
    'secrets:write-value',
    'requests:approve',
    'tickets:decide',
    'tickets:attest',
    'breakglass:write',
    'mentions:read',
    'mentions:ack',
  ];
  assert.deepEqual([...HUMAN_ROLE_NAMES], ['hub-admin']);
  assert.deepEqual([...HUMAN_ROLES['hub-admin']].sort(), [...OPERATOR].sort());
  assert.deepEqual(CORE_APPROVAL_ROLES, ['hub-admin']);
  // spoke-admin approves one spoke's publish/rollback only. It is not a Control API human role and not core approval.
  assert.ok(!HUMAN_ROLE_NAMES.includes('spoke-admin') && !HUMAN_ROLE_NAMES.includes('spoke-user'));
  assert.ok(!CORE_APPROVAL_ROLES.includes('spoke-admin'));
  assert.deepEqual(scopesForHumanRole('spoke-admin'), []);
  assert.deepEqual(scopesForHumanRole('spoke-user'), []);
  for (const s of OPERATOR) assert.ok(SCOPES.includes(s), `${s} is a scope`);
  // Never: secret provisioning, runners, token minting, directive writes, builds, identity or proxy writes, reviews.
  const NEVER = [
    'tokens:mint',
    'secrets:provision',
    'runners:create',
    'runners:read',
    'directives:restart',
    'directives:diagnostic',
    'directives:archive',
    'releases:build',
    'releases:write',
    'identity:write',
    'llmproxy:reconcile',
    'policy:propose',
    'requests:create',
    'requests:cancel',
    'reviews:post',
    'reviews:write',
    'digest:post',
  ];
  for (const role of HUMAN_ROLE_NAMES)
    for (const s of NEVER) assert.ok(!HUMAN_ROLES[role].includes(s), `${role} never carries ${s}`);
  // Narrower than admin on everything but the human-only acts.
  for (const s of OPERATOR)
    assert.ok(
      ROLES.admin.includes(s) || HUMAN_ONLY_SCOPES.includes(s) || MENTION_QUEUE_SCOPES.includes(s),
      `${s} is within admin, human-only, or the mention queue`,
    );
  assert.ok(OPERATOR.length < ROLES.admin.length);
  // Human roles are not hub-agent roles: no persona token can be minted with them, and admin is not a human role.
  for (const role of HUMAN_ROLE_NAMES)
    assert.ok(!ROLE_NAMES.includes(role), `${role} is not a hub-agent role`);
  assert.deepEqual(scopesForRole('hub-admin'), []);
  assert.deepEqual(scopesForHumanRole('admin'), []);
  assert.deepEqual(scopesForHumanRole('operator'), [], 'the retired name is not a scope list');
  assert.deepEqual(scopesForHumanRole('__proto__'), []);
  scopesForHumanRole('hub-admin').pop();
  assert.equal(
    HUMAN_ROLES['hub-admin'].length,
    OPERATOR.length,
    'scopesForHumanRole returns a copy',
  );
});

test('requireScope / requireTenantOrScope for the human principal: by scope, binding from the realm', () => {
  const hubOp = {
    kind: 'human',
    binding: 'hub',
    slug: null,
    scopes: scopesForHumanRole('hub-admin'),
    email: 'op@example.test',
    client: 'claude-code',
  };
  const acmeOp = { ...hubOp, binding: 'tenant:acme', slug: 'acme' };
  assert.doesNotThrow(() => requireScope(hubOp, 'requests:approve'));
  assert.throws(
    () => requireScope(hubOp, 'tokens:mint'),
    (e) => e.status === 403 && /tokens:mint/.test(e.message),
  );
  assert.throws(
    () => requireScope(hubOp, 'secrets:provision'),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(
    () => requireScope(hubOp, 'secrets:read-meta'),
    'hub Secrets page: metadata read only',
  );
  assert.throws(
    () => requireScope(acmeOp, 'secrets:read-meta'),
    (e) => e.status === 403,
    'never for a tenant-bound human',
  );
  assert.throws(
    () => requireScope(acmeOp, 'requests:read'),
    (e) => e.status === 403 && /tenant-bound operator token on a hub route/.test(e.message),
  );
  assert.doesNotThrow(() => requireTenantOrScope(acmeOp, 'acme', 'audit:read'));
  assert.throws(
    () => requireTenantOrScope(acmeOp, 'other', 'audit:read'),
    (e) => e.status === 403 && /not bound to this tenant/.test(e.message),
  );
  assert.doesNotThrow(() => requireTenantOrScope(hubOp, 'other', 'audit:read'));
  assert.throws(
    () => requireTenantOrScope(hubOp, 'acme', 'runners:read'),
    (e) => e.status === 403,
  );
  assert.equal(hasScope(hubOp, 'tickets:attest'), true);
  assert.equal(
    hasScope({ ...hubOp, scopes: undefined }, 'fleet:read'),
    false,
    'missing scopes array fails closed',
  );
});

test('resolveScopes narrows a role but never widens it and rejects unknown scopes', () => {
  assert.deepEqual(resolveScopes('reliability', ['telemetry:read', 'requests:approve']), [
    'telemetry:read',
  ]);
  assert.deepEqual(resolveScopes('reviewer'), scopesForRole('reviewer'));
  assert.throws(() => resolveScopes('reviewer', ['root:all']), /unknown scope/);
  assert.throws(() => resolveScopes('reviewer', 'reviews:post'), /array/);
});

test('requireScope: hub passes, hub-agent by scope, tenant and runner never', () => {
  const hub = { kind: 'hub' };
  const agent = { kind: 'hub-agent', persona: 'reliability', scopes: scopesForRole('reliability') };
  const tenant = { kind: 'tenant', slug: 'acme', scopes: [] };
  const runner = { kind: 'runner', runnerId: 'r1', slug: 'hub' };
  assert.doesNotThrow(() => requireScope(hub, 'requests:approve'));
  assert.doesNotThrow(() => requireScope(agent, 'directives:restart'));
  assert.throws(
    () => requireScope(agent, 'requests:approve'),
    (e) => e.status === 403 && /scope requests:approve required/.test(e.message),
  );
  assert.throws(
    () => requireScope(tenant, 'telemetry:read'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => requireScope(runner, 'runners:read'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => requireScope({ kind: 'hub-agent', persona: 'x' }, 'telemetry:read'),
    (e) => e.status === 403,
    'missing scopes array fails closed',
  );
  assert.equal(requireHubOrScope, requireScope);
  assert.equal(hasScope(agent, 'fleet:read'), true);
  assert.equal(hasScope(tenant, 'fleet:read'), false);
});

test('requireTenantOrScope: tenant on its own slug, hub-agent by scope, hub always', () => {
  const agent = { kind: 'hub-agent', persona: 'support', scopes: scopesForRole('support') };
  assert.doesNotThrow(() =>
    requireTenantOrScope({ kind: 'tenant', slug: 'acme' }, 'acme', 'audit:read'),
  );
  assert.throws(
    () => requireTenantOrScope({ kind: 'tenant', slug: 'acme' }, 'other', 'audit:read'),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => requireTenantOrScope(agent, 'acme', 'requests:read'));
  assert.throws(
    () => requireTenantOrScope(agent, 'acme', 'audit:read'),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => requireTenantOrScope({ kind: 'hub' }, 'acme', 'audit:read'));
  assert.throws(
    () =>
      requireTenantOrScope({ kind: 'runner', runnerId: 'r', slug: 'acme' }, 'acme', 'audit:read'),
    (e) => e.status === 403,
  );
});

test('actorOf names every principal kind', () => {
  assert.equal(actorOf({ kind: 'hub' }), 'hub');
  assert.equal(actorOf({ kind: 'hub-agent', persona: 'reliability' }), 'hub-agent:reliability');
  assert.equal(actorOf({ kind: 'tenant', slug: 'acme' }), 'tenant:acme');
  assert.equal(actorOf({ kind: 'runner', runnerId: 'abc' }), 'runner:abc');
  assert.equal(
    actorOf({ kind: 'human', email: 'casey@example.test', client: 'claude-code' }),
    'human:casey@example.test via claude-code',
  );
  assert.equal(
    actorOf({ kind: 'control-api', requester: 'control-api:request:1' }),
    'control-api:request:1',
  );
});
