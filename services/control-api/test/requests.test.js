// Requests: delegated-bound approval, fleet PR application and merge polling,
// persona -> apply-overlay-patch directive, human approver bypass.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  blockerFingerprint,
  blockerLoopEnabledFromValues,
  blockerLoopLoader,
  normalizeBlockerNeed,
} from '../src/blocker.js';
import {
  planFleetChange,
  readBudgets,
  setModuleEnabled,
  setNestedScalar,
  setTenantPolicySet,
} from '../src/fleet.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { DEFAULT_MENTION_QUEUE_CALLERS } from '../src/mention-router.js';
import { clearMergeClassesCache } from '../src/mergeclasses.js';
import { parseYaml } from '../src/miniyaml.js';
import {
  CLOSE_REASONS,
  canTransition,
  evaluateDelegation,
  hasAutomatedApplication,
  REQUEST_STATES,
  Requests,
  requestCreatedResponse,
  requestOutcome,
  validateApprover,
  validateRequestInput,
} from '../src/requests.js';
import { FakeAudit, FakeDirectives, FakeGitHub, FakeReqPool } from './fakes.js';

const SPOKE_VALUES = `# canary
slug: canary
pack:
  name: spoke-base
  verify:
    signature:
      enabled: true
      publicKey: |
        -----BEGIN PUBLIC KEY-----
        MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEexample
        -----END PUBLIC KEY-----
budgets:
  monthlyUsd: 150   # soft cap
  softAlertPercent: 80
  hardStop: true
  maxPersonas: 5
egress:
  allowlistRef: default
`;
const MODULES = `# Module opt-ins. Modules not opted in are not deployed.
modules:
  planka:
    enabled: false
  twenty:
    enabled: false
`;
const HUB_VALUES = `governedGateway:
  enabled: true
  tenants:
    canary:
      policySet: default
      servers:
        - planka
`;
const DELEGATION = `delegation:
  agentApprovable: [budget, persona, module-optin]
  budget:
    maxIncreasePercent: 25
    maxMonthlyUsd: 500
  persona:
    withinPackLimit: true
  module-optin:
    modules:
      - planka
      - twenty
`;

const hub = { kind: 'hub', slug: null };
const hubAdmin = {
  kind: 'human',
  binding: 'hub',
  slug: null,
  role: 'hub-admin',
  coreApproval: true,
  email: 'casey@brightwire.ai',
  subject: 'casey-hub',
  client: 'cursor',
  scopes: ['requests:approve'],
};
const tenant = { kind: 'tenant', slug: 'canary' };

function build(files = {}) {
  const github = new FakeGitHub({
    'policies/delegation.yaml': DELEGATION,
    'spokes/canary/values.yaml': SPOKE_VALUES,
    'spokes/canary/modules.yaml': MODULES,
    'hub/values.yaml': HUB_VALUES,
    ...files,
  });
  const directives = new FakeDirectives();
  const audit = new FakeAudit();
  const requests = new Requests({
    pool: new FakeReqPool(),
    audit,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    directives,
  });
  return { github, directives, audit, requests };
}

test('miniyaml parses the fleet subset and fleet edits are line-precise', () => {
  const doc = parseYaml(SPOKE_VALUES);
  assert.equal(doc.budgets.monthlyUsd, 150);
  assert.match(
    doc.pack.verify.signature.publicKey,
    /^-----BEGIN PUBLIC KEY-----\nMFkw.*\n-----END PUBLIC KEY-----\n$/s,
    'block scalar kept',
  );
  assert.deepEqual(
    readBudgets('x: [unparsable\nbudgets:\n  monthlyUsd: 42 # c\n  hardStop: true\nother: 1\n'),
    { monthlyUsd: 42, maxPersonas: 0, softAlertPercent: 0, hardStop: true },
    'regex fallback',
  );
  assert.equal(doc.budgets.hardStop, true);
  assert.deepEqual(parseYaml(DELEGATION).delegation.agentApprovable, [
    'budget',
    'persona',
    'module-optin',
  ]);
  assert.deepEqual(parseYaml(DELEGATION).delegation['module-optin'].modules, ['planka', 'twenty']);
  assert.deepEqual(readBudgets(SPOKE_VALUES), {
    monthlyUsd: 150,
    maxPersonas: 5,
    softAlertPercent: 80,
    hardStop: true,
  });
  const edited = setNestedScalar(SPOKE_VALUES, 'budgets', 'monthlyUsd', '180');
  assert.match(edited, /monthlyUsd: 180 {3}# soft cap/);
  assert.equal(edited.split('\n').length, SPOKE_VALUES.split('\n').length, 'only one line changes');
  assert.throws(() => setNestedScalar(SPOKE_VALUES, 'budgets', 'nope', '1'), /no budgets.nope/);
  const mods = setModuleEnabled(MODULES, 'planka', true);
  assert.match(mods, /planka:\n {4}enabled: true\n {2}twenty:\n {4}enabled: false/);
  assert.match(
    setModuleEnabled('modules: {}\n', 'twenty', true),
    /modules:\n {2}twenty:\n {4}enabled: true/,
  );
  assert.match(
    setTenantPolicySet(HUB_VALUES, 'canary', 'strict'),
    /canary:\n {6}policySet: strict/,
  );
  assert.throws(
    () => setTenantPolicySet(HUB_VALUES, 'other', 'strict'),
    /no governedGateway.tenants.other/,
  );
  assert.equal(
    planFleetChange({ slug: 'canary', kind: 'budget', payload: { monthlyUsd: 180 } }).path,
    'spokes/canary/values.yaml',
  );
  assert.equal(
    planFleetChange({ slug: 'canary', kind: 'module-optin', payload: { module: 'planka' } }).path,
    'spokes/canary/modules.yaml',
  );
  assert.equal(
    planFleetChange({ slug: 'canary', kind: 'policy', payload: { policySet: 'strict' } }).path,
    'hub/values.yaml',
  );
});

test('validation: kinds, payload shapes, approver records', () => {
  assert.throws(
    () => validateRequestInput({ kind: 'budget', summary: 'more', payload: {} }),
    /monthlyUsd/,
  );
  assert.throws(
    () =>
      validateRequestInput({ kind: 'persona', summary: 'add', payload: { id: 'Bad', name: 'x' } }),
    /payload.id/,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'persona',
        summary: 'add',
        payload: { id: 'ops', name: 'Ops', workspace: '/etc' },
      }),
    /outside the tenant overlay contract/,
  );
  // SEV2 Oct 18 (request 68ece343): OpenClaw refuses a plain string identity (gateway exit 78).
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'persona',
        summary: 'add sss',
        payload: { id: 'sss', name: 'SSS Assistant', identity: 'You are SSS Assistant.' },
      }),
    /payload.identity must be an object/,
  );
  for (const bad of [['Maria'], 42, true]) {
    assert.throws(
      () =>
        validateRequestInput({
          kind: 'persona',
          summary: 'add sss',
          payload: { id: 'sss', name: 'SSS Assistant', identity: bad },
        }),
      /payload.identity must be an object/,
    );
  }
  assert.equal(
    validateRequestInput({
      kind: 'persona',
      summary: 'add sss',
      payload: { id: 'sss', name: 'SSS Assistant', identity: { name: 'Maria', emoji: '📈' } },
    }).payload.identity.emoji,
    '📈',
    'object identity accepted',
  );
  assert.equal(
    validateRequestInput({
      kind: 'persona',
      summary: 'clear identity',
      payload: { id: 'sss', name: 'SSS Assistant', identity: null },
    }).payload.identity,
    null,
    'null clears the key',
  );
  assert.equal(
    validateRequestInput({
      kind: 'module-optin',
      summary: 'planka please',
      payload: { module: 'planka' },
    }).kind,
    'module-optin',
  );
  // idp: microsoft is pinned to one Entra tenant; google takes no tenant; disable needs none.
  const tid = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  assert.equal(
    validateRequestInput({
      kind: 'idp-enable',
      summary: 'enable microsoft',
      payload: { provider: 'microsoft', tenantId: tid },
    }).payload.tenantId,
    tid,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'idp-enable',
        summary: 'enable microsoft',
        payload: { provider: 'microsoft' },
      }),
    /needs payload.tenantId/,
  );
  for (const bad of ['common', 'organizations', 'example.test', '']) {
    assert.throws(
      () =>
        validateRequestInput({
          kind: 'idp-enable',
          summary: 'enable microsoft',
          payload: { provider: 'microsoft', tenantId: bad },
        }),
      /Entra tenant id/,
    );
  }
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'idp-enable',
        summary: 'enable google',
        payload: { provider: 'google', tenantId: tid },
      }),
    /microsoft only/,
  );
  assert.equal(
    validateRequestInput({
      kind: 'idp-enable',
      summary: 'enable google',
      payload: { provider: 'google', hostedDomain: '' },
    }).kind,
    'idp-enable',
  );
  // Only what the hub chart renders: string values, no hostedDomain on microsoft (the route always sends '').
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'idp-enable',
        summary: 'enable microsoft',
        payload: { provider: 'microsoft', tenantId: tid, hostedDomain: 'example.test' },
      }),
    /google option/,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'idp-disable',
        summary: 'ms off',
        payload: { provider: 'microsoft', hostedDomain: 'example.test' },
      }),
    /google option/,
  );
  assert.equal(
    validateRequestInput({
      kind: 'idp-enable',
      summary: 'enable microsoft',
      payload: { provider: 'microsoft', tenantId: tid, hostedDomain: '' },
    }).kind,
    'idp-enable',
  );
  for (const provider of [['microsoft'], { microsoft: true }, ['google']]) {
    assert.throws(
      () =>
        validateRequestInput({ kind: 'idp-enable', summary: 'enable idp', payload: { provider } }),
      /payload.provider/,
    );
  }
  for (const tenantId of [[tid], { tid }, 42, null]) {
    assert.throws(
      () =>
        validateRequestInput({
          kind: 'idp-enable',
          summary: 'enable microsoft',
          payload: { provider: 'microsoft', tenantId },
        }),
      /Entra tenant id/,
    );
  }
  assert.equal(
    validateRequestInput({
      kind: 'idp-enable',
      summary: 'enable microsoft',
      payload: { provider: 'microsoft', tenantId: tid.toUpperCase() },
    }).payload.tenantId,
    tid,
    'stored lower case',
  );
  assert.equal(
    validateRequestInput({
      kind: 'idp-disable',
      summary: 'ms off',
      payload: { provider: 'microsoft' },
    }).kind,
    'idp-disable',
  );
  assert.deepEqual(validateApprover({}, hub), { kind: 'hub-agent', via: 'hub' });
  assert.equal(
    validateApprover(
      { approver: { kind: 'human', identity: 'a@example.test', ticket: 'T-1' } },
      hub,
    ).kind,
    'human',
  );
  assert.throws(
    () => validateApprover({ approver: { kind: 'human', identity: 'nope' } }, hub),
    /email/,
  );
});

test('delegation: budget within 25% allowed, above it or over the ceiling not; modules by list; missing policy fails closed', () => {
  const policy = parseYaml(DELEGATION);
  assert.equal(
    evaluateDelegation(
      policy,
      { kind: 'budget', payload: { monthlyUsd: 180 } },
      { currentMonthlyUsd: 150 },
    ).allowed,
    true,
  );
  const over = evaluateDelegation(
    policy,
    { kind: 'budget', payload: { monthlyUsd: 200 } },
    { currentMonthlyUsd: 150 },
  );
  assert.equal(over.allowed, false);
  assert.equal(over.rule, 'delegation.budget.maxIncreasePercent');
  assert.equal(
    evaluateDelegation(
      policy,
      { kind: 'budget', payload: { monthlyUsd: 600 } },
      { currentMonthlyUsd: 500 },
    ).rule,
    'delegation.budget.maxMonthlyUsd',
  );
  assert.equal(
    evaluateDelegation(policy, { kind: 'budget', payload: { monthlyUsd: 100 } }, {}).rule,
    'delegation.budget.current',
  );
  assert.equal(
    evaluateDelegation(policy, { kind: 'module-optin', payload: { module: 'planka' } }).allowed,
    true,
  );
  assert.equal(
    evaluateDelegation(policy, { kind: 'module-optin', payload: { module: 'crm' } }).allowed,
    false,
  );
  assert.equal(
    evaluateDelegation(policy, { kind: 'policy', payload: { policySet: 'x' } }).rule,
    'delegation.agentApprovable',
  );
  assert.equal(
    evaluateDelegation(null, { kind: 'budget', payload: {} }).rule,
    'delegation.missing',
  );
});

test('budget request: approve within bounds opens a fleet PR with the approval record; merge -> applied', async () => {
  const { github, audit, requests } = build();
  const r = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 180',
      payload: { monthlyUsd: 180 },
    }),
    tenant,
  );
  const approved = await requests.approve(r.id, hub, { note: 'ok' });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decidedBy, 'hub-agent:hub');
  assert.equal(approved.application.mode, 'fleet-pr');
  assert.equal(approved.application.pr.branch, `request/canary/${r.id}`);
  assert.equal(github.prs.length, 1);
  assert.match(github.prs[0].files['spokes/canary/values.yaml'], /monthlyUsd: 180/);
  assert.match(github.prs[0].body, new RegExp(r.id));
  assert.match(github.prs[0].body, /tenant:canary/);
  assert.match(github.prs[0].body, /hub agent within delegated bounds/);
  assert.ok(audit.events.some((e) => e.event === 'request.pr.opened'));
  assert.equal(await requests.poll(), 0, 'open PR: nothing changes');
  github.prs[0].merged = true;
  github.prs[0].state = 'closed';
  assert.equal(await requests.poll(), 1);
  const done = await requests.get(r.id);
  assert.equal(done.status, 'applied');
  assert.equal(done.application.pr.mergeCommit, 'deadbeef');
  assert.ok(audit.events.some((e) => e.event === 'request.applied' && e.actor === 'control-api'));
});

test('budget request over the delegated bound goes needs-human (409); a human approver then approves it', async () => {
  const { github, requests } = build();
  const r = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 300',
      payload: { monthlyUsd: 300 },
    }),
    tenant,
  );
  await assert.rejects(requests.approve(r.id, hub, {}), (err) => {
    assert.equal(err.status, 409);
    assert.match(err.message, /maxIncreasePercent/);
    assert.equal(err.details.delegation.allowed, false);
    return true;
  });
  assert.equal((await requests.get(r.id)).status, 'needs-human');
  assert.equal(github.prs.length, 0);
  const ok = await requests.approve(r.id, hub, {
    approver: { kind: 'human', identity: 'admin@example.test', ticket: 'AX-9' },
    note: 'board approved',
  });
  assert.equal(ok.status, 'approved');
  assert.equal(ok.decidedBy, 'human:admin@example.test');
  assert.equal(github.prs.length, 1);
  assert.match(github.prs[0].body, /human \(admin@example.test, ticket AX-9\)/);
});

test('module-optin and policy requests edit the right files; policy is never agent-approvable', async () => {
  const { github, requests } = build();
  const m = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'module-optin',
      summary: 'enable planka',
      payload: { module: 'planka' },
    }),
    tenant,
  );
  await requests.approve(m.id, hub, {});
  assert.match(github.prs[0].files['spokes/canary/modules.yaml'], /planka:\n {4}enabled: true/);
  const p = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'policy',
      summary: 'strict set',
      payload: { policySet: 'strict' },
    }),
    tenant,
  );
  await assert.rejects(requests.approve(p.id, hub, {}), /not delegated/);
  await requests.approve(p.id, hub, {
    approver: { kind: 'human', identity: 'admin@example.test', ticket: 'AX-10' },
  });
  assert.match(github.prs[1].files['hub/values.yaml'], /policySet: strict/);
});

test('persona request: approve issues apply-overlay-patch with the pack limit; directive done -> applied, failed -> needs-human', async () => {
  const { directives, requests, audit } = build();
  const r = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'persona',
      summary: 'add ops persona',
      payload: { id: 'ops', name: 'Ops Desk', model: 'litellm/default' },
    }),
    tenant,
  );
  const approved = await requests.approve(r.id, hub, {});
  assert.equal(approved.application.mode, 'overlay-directive');
  const d = directives.created.find((item) => item.type === 'apply-overlay-patch');
  assert.ok(d, 'approve issues the overlay directive');
  assert.equal(d.type, 'apply-overlay-patch');
  assert.equal(d.requester, `control-api:request:${r.id}`);
  assert.deepEqual(d.params.patch, {
    entries: { ops: { name: 'Ops Desk', model: 'litellm/default' } },
  });
  assert.deepEqual(d.params.limits, { maxPersonas: 5 });
  assert.equal(await requests.poll(), 0);
  d.status = 'done';
  d.result = { written: true };
  assert.equal(await requests.poll(), 1);
  assert.equal((await requests.get(r.id)).status, 'applied');
  const r2 = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'persona',
      summary: 'add sixth',
      payload: { id: 'six', name: 'Six' },
    }),
    tenant,
  );
  await requests.approve(r2.id, hub, {});
  const failedOverlay =
    directives.created
      .filter((item) => item.type === 'apply-overlay-patch' && item.ticket === r2.id)
      .at(-1) || directives.created.filter((item) => item.type === 'apply-overlay-patch').at(-1);
  failedOverlay.status = 'failed';
  failedOverlay.result = { error: 'persona limit 5 reached' };
  await requests.poll();
  const nh = await requests.get(r2.id);
  assert.equal(nh.status, 'needs-human');
  assert.match(nh.decisionNote, /persona limit/);
  assert.ok(audit.events.filter((e) => e.event === 'request.needs-human').length >= 1);
});

test('SEV2 Oct 18: a stale string-identity persona request is flagged at preview and refused at approval', async () => {
  const { directives, requests } = build();
  // Filed before the schema was enforced (request 68ece343 shape): create() does not re-validate,
  // so this row simulates a stored request with a plain string identity.
  const stale = await requests.create(
    'canary',
    {
      kind: 'persona',
      summary: 'add sss persona',
      payload: {
        id: 'sss',
        name: 'SSS Assistant',
        identity: 'You are SSS Assistant. Never call the Control API.',
      },
    },
    tenant,
  );
  const preview = await requests.preview(stale.id);
  assert.equal(preview.mcpDecision, 'refused');
  assert.match(preview.mcpDecisionReason, /payload.identity must be an object/);
  assert.equal(preview.schemaErrors.length, 1);
  await assert.rejects(
    requests.approve(stale.id, hub, {}),
    (e) => e.status === 400 && /payload.identity must be an object/.test(e.message),
  );
  await assert.rejects(
    requests.approve(stale.id, hub, {
      approver: { kind: 'human', identity: 'admin@example.test', ticket: 'AX-11' },
    }),
    /payload.identity must be an object/,
    'a human approver cannot land it either',
  );
  assert.equal((await requests.get(stale.id)).status, 'open', 'refused before any transition');
  assert.equal(
    directives.created.filter((item) => item.type === 'apply-overlay-patch').length,
    0,
    'no overlay directive is issued',
  );
  // A valid object identity still previews as approvable and approves into a directive.
  const ok = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'persona',
      summary: 'add sss persona',
      payload: { id: 'sss', name: 'SSS Assistant', identity: { name: 'Maria', emoji: '📈' } },
    }),
    tenant,
  );
  const okPreview = await requests.preview(ok.id);
  assert.equal(okPreview.mcpDecision, 'allowed');
  assert.equal(okPreview.schemaErrors, undefined);
  await requests.approve(ok.id, hub, {});
  const d = directives.created.find(
    (item) => item.type === 'apply-overlay-patch' && item.ticket === `request:${ok.id}`,
  );
  assert.ok(d, 'approve issues the overlay directive');
  assert.deepEqual(d.params.patch, {
    entries: { sss: { name: 'SSS Assistant', identity: { name: 'Maria', emoji: '📈' } } },
  });
});

test('without GitHub credentials, hub-agent approvals fail closed to needs-human and no PR is attempted', async () => {
  const requests = new Requests({
    pool: new FakeReqPool(),
    audit: new FakeAudit(),
    github: null,
    fleet: {},
    directives: new FakeDirectives(),
  });
  const r = await requests.create(
    'canary',
    validateRequestInput({ kind: 'budget', summary: 'raise', payload: { monthlyUsd: 160 } }),
    tenant,
  );
  await assert.rejects(requests.approve(r.id, hub, {}), /delegation.missing/);
  assert.equal((await requests.get(r.id)).status, 'needs-human');
});

test('hub-agent persona approvals take the delegated-bounds path, never the human bypass; decidedBy names the persona', async () => {
  const { github, audit, requests } = build();
  const support = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'support',
    role: 'support',
    scopes: ['requests:approve', 'requests:read'],
  };
  const r = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 180',
      payload: { monthlyUsd: 180 },
    }),
    support,
  );
  assert.equal(r.requester, 'hub-agent:support');
  await assert.rejects(
    requests.approve(r.id, support, {
      approver: { kind: 'human', identity: 'admin@example.test', ticket: 'AX-1' },
    }),
    (e) => e.status === 403 && /delegated bounds/.test(e.message),
  );
  assert.equal((await requests.get(r.id)).status, 'open', 'refused before any transition');
  const approved = await requests.approve(r.id, support, { note: 'within bounds' });
  assert.equal(approved.decidedBy, 'hub-agent:support');
  assert.equal(approved.approval.kind, 'hub-agent');
  assert.equal(approved.approval.persona, 'support');
  assert.equal(approved.approval.delegation.allowed, true);
  assert.equal(github.prs.length, 1);
  assert.ok(
    audit.events.some((e) => e.event === 'request.approved' && e.actor === 'hub-agent:support'),
  );
  const over = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 300',
      payload: { monthlyUsd: 300 },
    }),
    tenant,
  );
  await assert.rejects(requests.approve(over.id, support, {}), (e) => e.status === 409);
  const nh = await requests.get(over.id);
  assert.equal(nh.status, 'needs-human');
  assert.equal(nh.decidedBy, 'hub-agent:support');
  assert.ok(
    audit.events.some((e) => e.event === 'request.needs-human' && e.actor === 'hub-agent:support'),
  );
});

test('approve parks a non-delegated kind with a Decision needed comment and one hub-admin-assistant mention', async () => {
  const { requests, audit } = build();
  const queue = new MemoryMentionQueue({ now: () => Date.parse('2026-10-28T16:00:00Z') });
  requests.mentionQueue = queue;
  const sonya = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'sonya-support',
    role: 'support',
    scopes: ['requests:approve'],
  };
  const r = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'support',
      summary: 'copy the gmail attachment into drive',
      payload: {},
    }),
    sonya,
  );
  await assert.rejects(requests.approve(r.id, sonya, { note: 'trying' }), (err) => {
    assert.equal(err.status, 409);
    assert.match(err.message, /not delegated/);
    assert.equal(err.details.request.status, 'needs-human');
    assert.match(err.details.request.comments[0].body, /^Decision needed:/);
    return true;
  });
  const parked = await requests.get(r.id);
  assert.equal(parked.status, 'needs-human');
  assert.match(parked.decisionNote, /^delegated bound:/);
  assert.equal(parked.comments.length, 1);
  assert.match(
    parked.comments[0].body,
    /^Decision needed: kind support is not delegated to hub agents/,
  );
  assert.equal(parked.comments[0].author, 'hub-agent:sonya-support');
  assert.match(parked.comments[0].body, /Why not the hub agent: delegation\.agentApprovable/);
  assert.match(parked.comments[0].body, /Recommendation: hub-admin-assistant\./);
  assert.doesNotMatch(parked.comments[0].body, /casey/i);
  const pending = await queue.listPending({ limit: 10 });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].rule, 'hub-admin-assistant');
  assert.equal(pending[0].mention, 'hub-admin-assistant');
  assert.equal(pending[0].userName, 'hub-agent:sonya-support');
  assert.equal(pending[0].mode, 'fanout');
  assert.match(pending[0].text, /^@hub-admin-assistant Decision needed on canary support ticket/);
  assert.match(pending[0].text, new RegExp(r.id));
  assert.match(pending[0].text, /Evidence is on the request/);
  assert.doesNotMatch(pending[0].text, /casey/i);
  assert.ok(
    audit.events.some(
      (e) =>
        e.event === 'request.commented' &&
        e.actor === 'hub-agent:sonya-support' &&
        e.data.handoff === 'needs-human',
    ),
  );
  // Production hub-admin-assistant rule has responders. Fan-out mode stays visible to the assistant list immediately.
  const api = new MentionQueueApi({
    store: queue,
    audit: new FakeAudit(),
    now: () => Date.parse('2026-10-28T16:00:00Z'),
    sleep: async () => {},
    config: {
      enabled: true,
      queue: { callers: DEFAULT_MENTION_QUEUE_CALLERS, maxWaitSeconds: 0, retentionHours: 168 },
      rules: [
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          responders: [
            { name: 'grok-bot', route: 'webhook', priority: 1 },
            { name: 'claude-code', route: 'queue', priority: 2, after: '120s' },
          ],
        },
      ],
    },
  });
  const listed = await api.list(
    { kind: 'hub-agent', persona: 'hub-admin-assistant', role: 'reviewer', scopes: [] },
    { limit: 10, rule: 'hub-admin-assistant', waitSeconds: 0 },
  );
  assert.equal(listed.mentions.length, 1);
  assert.equal(listed.mentions[0].postId, pending[0].postId);
  assert.equal(listed.mentions[0].mention, 'hub-admin-assistant');
  assert.doesNotMatch(listed.mentions[0].text, /casey/i);

  await assert.rejects(requests.approve(r.id, sonya, {}), (err) => err.status === 409);
  assert.equal(
    (await requests.get(r.id)).comments.length,
    1,
    'a second approve of an already parked row does not comment again',
  );
  assert.equal(
    (await queue.listPending({ limit: 10 })).length,
    1,
    'a second approve does not enqueue again',
  );

  const budget = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 180',
      payload: { monthlyUsd: 180 },
    }),
    hub,
  );
  const approved = await requests.approve(budget.id, hub, { note: 'within bounds' });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.comments.length, 0);
  assert.equal(
    (await queue.listPending({ limit: 10 })).length,
    1,
    'a delegated approve does not enqueue',
  );

  const bare = build().requests;
  const support = await bare.create(
    'canary',
    validateRequestInput({ kind: 'support', summary: 'no queue wired', payload: {} }),
    sonya,
  );
  await assert.rejects(bare.approve(support.id, sonya, {}), (err) => err.status === 409);
  const commented = await bare.get(support.id);
  assert.equal(commented.status, 'needs-human');
  assert.match(commented.comments[0].body, /^Decision needed:/);
  assert.equal(commented.comments[0].author, 'hub-agent:sonya-support');
});

test('site-publish: validated sha, never delegated (needs-human on hub/persona approval), human approval creates the release tag and applies', async () => {
  const { github, audit, requests } = build();
  github.tags = [];
  github.createTag = async (repo, tag, sha) => {
    github.tags.push({ repo, tag, sha });
    return { ref: `refs/tags/${tag}`, sha, existing: false };
  };
  requests.siteRepos = { canary: 'org/canary-content' };
  requests.now = () => Date.parse('2026-09-22T12:00:00Z');
  assert.throws(
    () => validateRequestInput({ kind: 'site-publish', summary: 'publish', payload: {} }),
    /payload.sha/,
  );
  assert.throws(
    () =>
      validateRequestInput({ kind: 'site-publish', summary: 'publish', payload: { sha: 'zz' } }),
    /payload.sha/,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'site-publish',
        summary: 'publish',
        payload: { sha: 'abcdef1234', hostnames: ['bad host'] },
      }),
    /hostnames/,
  );
  const input = validateRequestInput({
    kind: 'site-publish',
    summary: 'publish the canary site',
    payload: {
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      hostnames: ['www.alpha.example.test'],
      cardUrl: 'https://boards.example.test/c/1',
    },
  });
  assert.equal(input.kind, 'site-publish');
  const r = await requests.create('canary', input, tenant);
  // The hub token, a named email on that token, and a persona token cannot approve. The request stays open.
  await assert.rejects(
    requests.approve(r.id, hub, {}),
    (e) => e.status === 403 && /hub identity cannot approve/.test(e.message),
  );
  assert.equal((await requests.get(r.id)).status, 'open');
  await assert.rejects(
    requests.approve(r.id, hub, {
      approver: { kind: 'human', identity: 'casey@example.test', ticket: 'card-1' },
    }),
    (e) => e.status === 403,
  );
  const persona = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'sophia',
    role: 'marketing',
    scopes: ['requests:approve'],
  };
  await assert.rejects(
    requests.approve(r.id, persona, {}),
    (e) => e.status === 403 && /hub-agent identity cannot approve/.test(e.message),
  );
  const spokeAdminPrincipal = {
    kind: 'human',
    binding: 'tenant:canary',
    slug: 'canary',
    role: 'spoke-admin',
    email: 'owner@canary.example',
    subject: 'sa',
    client: 'pulse',
    scopes: [],
  };
  await assert.rejects(
    requests.approve(r.id, spokeAdminPrincipal, {}),
    (e) => e.status === 403 && /spoke-admin/.test(e.message),
  );
  const otherSpoke = {
    ...spokeAdminPrincipal,
    binding: 'tenant:other',
    slug: 'other',
    email: 'owner@other.example',
  };
  await assert.rejects(requests.approve(r.id, otherSpoke, {}), (e) => e.status === 403);
  assert.equal(github.tags.length, 0, 'no tag before a hub-admin approves');
  assert.equal((await requests.get(r.id)).status, 'open');
  const ok = await requests.approve(r.id, hubAdmin, { note: 'publish', ticket: 'card-1' });
  assert.equal(ok.status, 'applied');
  assert.equal(ok.decidedBy, 'human:casey@brightwire.ai via cursor');
  assert.equal(ok.approval.role, 'hub-admin');
  assert.equal(ok.approval.authority, 'keycloak');
  assert.deepEqual(github.tags, [
    {
      repo: 'org/canary-content',
      tag: requests.releaseTag(r),
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
    },
  ]);
  assert.equal(ok.application.mode, 'release-tag');
  assert.equal(ok.application.tag, requests.releaseTag(r));
  const pub = audit.events.find((e) => e.event === 'site.published');
  assert.ok(
    pub &&
      pub.data.tag === requests.releaseTag(r) &&
      pub.data.approvedBy === 'human:casey@brightwire.ai via cursor' &&
      pub.data.approver.role === 'hub-admin' &&
      pub.data.approver.authority === 'keycloak',
  );
  assert.equal(pub.data.approver.ticket, 'card-1');
  assert.deepEqual(pub.data.hostnames, ['www.alpha.example.test']);
  // A tenant without a content repository: approval records, application fails, needs-human.
  requests.siteRepos = {};
  const r2 = await requests.create('canary', input, tenant);
  await assert.rejects(
    requests.approve(r2.id, hubAdmin, { note: 'publish' }),
    (e) => e.status === 503 && /RUNNER_TENANT_REPOS/.test(e.message),
  );
  assert.equal((await requests.get(r2.id)).status, 'needs-human');
  assert.equal(github.tags.length, 1);
});

test('pulse-link stays open on every gate, and an agent cannot approve the row', async () => {
  const { requests } = build();
  let opened = 0;
  let verified = 0;
  requests.sitePublish = { enabled: true, gateFor: () => 'open' };
  requests.openGatePublish = async () => {
    opened += 1;
    throw new Error('open gate must not run for pulse-link');
  };
  requests.verifyTenantApproval = async () => {
    verified += 1;
    throw new Error('teams verify must not run for pulse-link');
  };
  const link = validateRequestInput({
    kind: 'site-publish',
    summary: 'publish from the link',
    payload: { sha: 'abcdef1234', channel: 'pulse-link', rollback: false },
  });
  const onOpen = await requests.create('canary', link, tenant);
  assert.equal(onOpen.status, 'open');
  assert.equal(onOpen.payload.channel, 'pulse-link');
  requests.sitePublish.gateFor = () => 'tenant-user';
  const onTenant = await requests.create('canary', link, tenant);
  assert.equal(onTenant.status, 'open');
  assert.equal(opened, 0);
  assert.equal(verified, 0);
  const agent = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'engineering',
    role: 'engineering',
    scopes: ['requests:approve'],
  };
  await assert.rejects(
    requests.approve(onTenant.id, agent, {}),
    (e) => e.status === 403 && /hub-agent identity cannot approve/.test(e.message),
  );
  const spokeAgent = { kind: 'tenant', slug: 'canary', persona: 'main' };
  await assert.rejects(
    requests.approve(onTenant.id, spokeAgent, {}),
    (e) => e.status === 403 && /tenant identity cannot approve/.test(e.message),
  );
  assert.equal((await requests.get(onTenant.id)).status, 'open');
  requests.sitePublish.gateFor = () => 'open';
  const pulse = validateRequestInput({
    kind: 'site-publish',
    summary: 'publish from pulse',
    payload: { sha: 'abcdef1234', channel: 'pulse' },
  });
  await assert.rejects(
    requests.create('canary', pulse, tenant),
    /open gate must not run for pulse-link/,
  );
  assert.equal(opened, 1, 'channel pulse still enters the open gate');
  assert.equal(verified, 0);
});

test('IT operator (human principal, OP03): the approver record comes from the token; outside delegated bounds it approves; a typed other identity is 403', async () => {
  const { github, audit, requests } = build();
  const operator = {
    kind: 'human',
    binding: 'hub',
    slug: null,
    role: 'hub-admin',
    coreApproval: true,
    email: 'casey@example.test',
    subject: 'sub-1',
    client: 'claude-code',
    scopes: ['requests:approve'],
  };
  const r = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 300',
      payload: { monthlyUsd: 300 },
    }),
    tenant,
  );
  await assert.rejects(
    requests.approve(r.id, operator, {
      approver: { kind: 'human', identity: 'someone@example.test', ticket: 'AX-2' },
    }),
    (e) => e.status === 403 && /approves as themself/.test(e.message),
  );
  assert.equal((await requests.get(r.id)).status, 'open', 'refused before any transition');
  const ok = await requests.approve(r.id, operator, {
    note: 'over the bound, approved by the operator',
  });
  assert.equal(ok.status, 'approved');
  assert.equal(ok.decidedBy, 'human:casey@example.test via claude-code');
  assert.equal(ok.approval.kind, 'human');
  assert.equal(ok.approval.identity, 'casey@example.test');
  assert.equal(
    ok.approval.ticket,
    `request:${r.id}`,
    'the request is the record when no ticket is given',
  );
  assert.equal(ok.approval.subject, 'sub-1');
  assert.equal(ok.approval.coreApproval, true);
  assert.equal(
    ok.approval.delegation,
    undefined,
    'a human approval does not take the delegated-bounds path',
  );
  assert.match(
    github.prs[0].body,
    new RegExp(`human \\(casey@example.test, ticket request:${r.id}\\)`),
  );
  assert.ok(
    audit.events.some(
      (e) =>
        e.event === 'request.approved' && e.actor === 'human:casey@example.test via claude-code',
    ),
  );
  assert.equal(
    validateApprover({ ticket: 'INC-7', approver: { identity: 'CASEY@example.test' } }, operator, {
      requestId: 'x',
    }).ticket,
    'INC-7',
  );
});

const MERGE_CLASSES = `version: 1
defaults:
  unlisted: b
repos:
  org/fleet:
    core:
      - hub/**
      - policies/**
      - bootstrap/**
    b:
      - spokes/**
    a:
      - spokes/canary/**
  org/packs:
    core:
      - validate-pack.py
    b:
      - tenants/**
`;

test('coreApproval (OP03b): an operator may approve and reject a non-core change, and neither a core/Class C change nor a model-supplied boolean', async () => {
  clearMergeClassesCache();
  const { github, requests } = build({ 'policies/merge-classes.yaml': MERGE_CLASSES });
  const operator = {
    kind: 'human',
    binding: 'hub',
    slug: null,
    role: 'operator',
    coreApproval: false,
    email: 'casey@example.test',
    subject: 'sub-1',
    client: 'codex',
    scopes: ['requests:approve'],
  };
  const admin = { ...operator, role: 'hub-admin', coreApproval: true, client: 'cursor' };
  const support = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'support',
    role: 'support',
    scopes: ['requests:approve'],
  };

  const budget = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 180',
      payload: { monthlyUsd: 180 },
    }),
    tenant,
  );
  const approved = await requests.approve(budget.id, operator, {
    note: 'class A pin of the canary spoke',
    confirmed: true,
    coreApproval: true,
  });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.approval.coreApproval, false, 'the body boolean is not the entitlement');
  assert.equal(github.prs.length, 1);

  const persona = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'persona',
      summary: 'add ops persona',
      payload: { id: 'ops', name: 'Ops Desk' },
    }),
    tenant,
  );
  assert.equal(
    (await requests.approve(persona.id, operator, {})).status,
    'approved',
    'a kind merge-classes does not label is not treated as core',
  );

  const core = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'policy',
      summary: 'strict set',
      payload: { policySet: 'strict' },
    }),
    tenant,
  );
  await assert.rejects(
    requests.approve(core.id, operator, {
      note: 'please',
      confirmed: true,
      coreApproval: true,
      approver: { coreApproval: true },
    }),
    (e) => e.status === 403 && /core\/Class C/.test(e.message) && /coreApproval/.test(e.message),
  );
  assert.equal(
    (await requests.get(core.id)).status,
    'open',
    'a denied operator approval does not move the request',
  );
  assert.equal(github.prs.length, 1, 'no fleet PR for the refused core change');

  const byAdmin = await requests.approve(core.id, admin, { note: 'hub-admin core change' });
  assert.equal(byAdmin.status, 'approved');
  assert.equal(byAdmin.approval.coreApproval, true);
  assert.match(github.prs[1].files['hub/values.yaml'], /policySet: strict/);

  const coreAgent = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'policy',
      summary: 'strict again',
      payload: { policySet: 'strict' },
    }),
    tenant,
  );
  await assert.rejects(
    requests.approve(coreAgent.id, support, { confirmed: true, coreApproval: true }),
    (e) => e.status === 409 && /not delegated/.test(e.message),
  );
  assert.equal(
    (await requests.get(coreAgent.id)).status,
    'needs-human',
    'hub-agent authority is unchanged',
  );

  const legacy = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'policy',
      summary: 'legacy hub record',
      payload: { policySet: 'loose' },
    }),
    tenant,
  );
  const byHub = await requests.approve(legacy.id, hub, {
    approver: { kind: 'human', identity: 'admin@example.test', ticket: 'AX-3' },
  });
  assert.equal(byHub.status, 'approved', 'a hub-token human record is not an operator principal');

  const rejectBudget = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 160',
      payload: { monthlyUsd: 160 },
    }),
    tenant,
  );
  const rejected = await requests.reject(rejectBudget.id, operator, { note: 'not now' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decidedBy, 'human:casey@example.test via codex');
  assert.equal(rejected.approval.decision, 'rejected');
  assert.equal(rejected.approval.coreApproval, false);

  const rejectCore = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'policy',
      summary: 'another strict',
      payload: { policySet: 'strict' },
    }),
    tenant,
  );
  await assert.rejects(
    requests.reject(rejectCore.id, operator, { note: 'no', confirmed: true, coreApproval: true }),
    (e) => e.status === 403 && /core\/Class C/.test(e.message),
  );
  assert.equal((await requests.get(rejectCore.id)).status, 'open');
  const rejectedByAdmin = await requests.reject(rejectCore.id, admin, {
    note: 'hub-admin rejects the core change',
  });
  assert.equal(rejectedByAdmin.status, 'rejected');
  assert.equal(rejectedByAdmin.approval.coreApproval, true);
  assert.equal(rejectedByAdmin.decidedBy, 'human:casey@example.test via cursor');

  await assert.rejects(
    requests.reject(rejectBudget.id, operator, { approver: { identity: 'someone@example.test' } }),
    (e) => e.status === 403 && /approves as themself/.test(e.message),
  );
});

test('coreApproval fails closed for an operator when a labeled change has no readable merge class', async () => {
  clearMergeClassesCache();
  const { github, requests } = build();
  const operator = {
    kind: 'human',
    binding: 'hub',
    slug: null,
    role: 'operator',
    coreApproval: false,
    email: 'casey@example.test',
    subject: 'sub-1',
    client: 'claude-code',
    scopes: ['requests:approve'],
  };
  const admin = { ...operator, role: 'hub-admin', coreApproval: true };
  const missing = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 160',
      payload: { monthlyUsd: 160 },
    }),
    tenant,
  );
  await assert.rejects(
    requests.approve(missing.id, operator, { confirmed: true }),
    (e) =>
      e.status === 403 &&
      /merge class is unknown/.test(e.message) &&
      /coreApproval/.test(e.message),
  );
  assert.equal((await requests.get(missing.id)).status, 'open');
  assert.equal(github.prs.length, 0);
  const byAdmin = await requests.approve(missing.id, admin, {
    note: 'class unreadable, hub-admin may still decide',
  });
  assert.equal(byAdmin.status, 'approved');
  assert.equal(byAdmin.approval.coreApproval, true);
});

test('site-publish: same-day A -> B -> A rollback creates a new event, retry reuses that event', async () => {
  const { github, requests } = build();
  const tags = new Map();
  const events = [];
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  github.createTag = async (repo, tag, sha) => {
    const existing = tags.has(tag);
    if (!existing) {
      tags.set(tag, sha);
      events.push(sha);
    }
    return { ref: `refs/tags/${tag}`, sha, existing };
  };
  requests.siteRepos = { canary: 'org/canary-content' };
  requests.now = () => Date.parse('2026-09-27T12:00:00Z');
  const A = 'a'.repeat(40),
    B = 'b'.repeat(40);
  let last;
  for (const sha of [A, B, A]) {
    const r = await requests.create(
      'canary',
      validateRequestInput({
        kind: 'site-publish',
        summary: 'canary lifecycle test',
        payload: { sha },
      }),
      tenant,
    );
    last = await requests.approve(r.id, hubAdmin, { note: 'rollback or publish' });
  }
  assert.deepEqual(
    events,
    [A, B, A],
    'rollback must trigger deployment even when A was already tagged today',
  );
  requests.now = () => Date.parse('2026-09-28T12:00:00Z');
  await requests.applyViaReleaseTag(last);
  assert.deepEqual(
    events,
    [A, B, A],
    'retry of the same request must not create another deployment',
  );
});

test('site-publish: bounded deterministic tag fits the immutable EC OIDC subject', () => {
  const { requests } = build();
  const id = 'b190d144-d5a3-4f77-bb3b-3af425c1f779';
  const r = { id, payload: { sha: 'a44ac39fa26a510774bd0a5437b73b4687f2e1af' } };
  const tag = requests.releaseTag(r);
  assert.equal(tag, 'site-va44ac39f-c0bfe43cea6a');
  assert.equal(requests.releaseTag(r), tag, 'unpersisted retry is deterministic');
  // google.subject limit is 127 bytes. The incident subject was 131. The repo name is a
  // synthetic placeholder of the same length as the incident repository, so the raw
  // subject is still over the limit before bounding.
  const prefix = 'repo:brightwire-ai@287009291/tenant-d-examples-content@1379291667:ref:refs/tags/';
  const SUBJECT_LIMIT = 127;
  assert.equal(Buffer.byteLength(`${prefix}site-va44ac39f-${id}`), 131, 'incident regression');
  assert.ok(Buffer.byteLength(prefix + tag) <= SUBJECT_LIMIT);
  assert.equal(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    Buffer.byteLength('repo:your-org/content-repo:ref:refs/tags/' + tag),
    68,
  );
  assert.ok(Buffer.byteLength(`repo:your-org/content-repo:ref:refs/tags/${tag}`) <= SUBJECT_LIMIT);
  const samePrefix = { ...r, id: 'b190d144-d5a3-4f77-bb3b-000000000000' };
  assert.notEqual(requests.releaseTag(samePrefix), tag, 'hash includes the entire request ID');
  assert.match(
    requests.releaseTag({ ...r, id: 'x'.repeat(1000) }),
    /^site-va44ac39f-[0-9a-f]{12}$/,
  );
});

test('site-publish: persisted legacy release tag is retained on retry', () => {
  const { requests } = build();
  const old = {
    id: 'request-id',
    payload: { sha: 'a'.repeat(40) },
    application: {
      mode: 'release-tag',
      tag: 'site-va44ac39f-b190d144-d5a3-4f77-bb3b-3af425c1f779',
    },
  };
  assert.equal(requests.releaseTag(old), old.application.tag);
  old.application.tag = 'site-v20260927-aaaaaaaa';
  assert.equal(requests.releaseTag(old), old.application.tag);
});

// ---- module-optin site: website provisioning by request (WR17, siteprovision.js) ----
import { readFileSync as readFixture } from 'node:fs';
import { parseProvisionPolicy, Secrets } from '../src/secrets.js';
import { SiteProvisioner, TenantIdTokenVerifier } from '../src/siteprovision.js';
import { FakeGcp, FakeKube } from './fakes.js';
import { jwksFetch, makeKey, mint } from './oidc_helpers.js';

const siteFx = (name) =>
  readFixture(new URL(`./fixtures/site-optin/${name}`, import.meta.url), 'utf8');
const SITE_FLEET = 'example-org/fleet';
const SITE_CONTENT = 'example-org/acme-content';
const SITE_ISSUER = 'https://auth.axle.example.test/realms/client-acme';
const siteDelegation = (mods) =>
  `delegation:\n  agentApprovable: [budget, persona, module-optin]\n  module-optin:\n    modules:\n${mods.map((m) => `      - ${m}`).join('\n')}\n`;

/** GitHub fake keyed by repo and path; PR heads are readable at their sha; checks and merges are scriptable. */
class SiteGitHub {
  constructor(files) {
    this.files = files; // `${repo}:${path}` -> text
    this.prs = [];
    this.checks = {
      pending: 0,
      failed: 0,
      total: 2,
      names: ['secrets (gitleaks)', 'schema validation'],
    };
    this.merges = [];
  }
  async getFile(repo, path, ref) {
    const pr = this.prs.find((p) => p.repo === repo && p.sha === ref);
    const text = pr
      ? (pr.files[path] ?? this.files[`${repo}:${path}`])
      : this.files[`${repo}:${path}`];
    return text === undefined ? null : { text, sha: 'x' };
  }
  async repoReachable(repo) {
    return Object.keys(this.files).some((k) => k.startsWith(`${repo}:`));
  }
  async openPullRequest({ repo, branch, files, title, body }) {
    const number = 200 + this.prs.length;
    this.prs.push({
      repo,
      number,
      branch,
      files,
      title,
      body,
      state: 'open',
      merged: false,
      sha: `head${number}`,
    });
    return {
      number,
      url: `https://github.com/${repo}/pull/${number}`,
      branch,
      sha: `head${number}`,
      reused: false,
    };
  }
  pr(repo, number) {
    return this.prs.find((p) => p.repo === repo && p.number === number);
  }
  async pullRequestState(repo, number) {
    const pr = this.pr(repo, number);
    return {
      state: pr.state,
      merged: pr.merged,
      mergedAt: pr.merged ? '2026-09-29T12:00:00Z' : null,
      mergeCommit: pr.merged ? 'deadbeef' : null,
    };
  }
  async pullRequest(repo, number) {
    const pr = this.pr(repo, number);
    return { state: pr.state, merged: pr.merged, headSha: pr.sha };
  }
  async pullRequestFiles(repo, number) {
    return Object.keys(this.pr(repo, number).files);
  }
  async commitChecks() {
    return this.checks;
  }
  async mergePullRequest(repo, number, { sha }) {
    const pr = this.pr(repo, number);
    this.merges.push({ repo, number, sha });
    pr.merged = true;
    pr.state = 'closed';
    return { sha: 'm1', merged: true };
  }
}

class SiteRunners {
  constructor() {
    this.enabled = true;
    this.created = [];
    this.runs = {};
  }
  async create(input, principal, { slug }) {
    const id = `run-${this.created.length + 1}-0000-0000`;
    this.created.push({ input, principal, slug });
    this.runs[id] = { id, status: 'queued', pr: null, result: null };
    return { id };
  }
  async get(id) {
    return this.runs[id] || null;
  }
}

function buildSite({
  delegated = ['planka', 'twenty', 'site'],
  modules = siteFx('modules.yaml'),
  now = () => Date.parse('2026-09-29T12:00:00Z'),
  siteOpts = {},
  extraFiles = {},
} = {}) {
  const github = new SiteGitHub({
    ...extraFiles,
    [`${SITE_FLEET}:policies/delegation.yaml`]: siteDelegation(delegated),
    [`${SITE_FLEET}:hub/values.yaml`]: siteFx('hub-values.yaml'),
    [`${SITE_FLEET}:spokes/acme/modules.yaml`]: modules,
    [`${SITE_CONTENT}:.github/workflows/publish.yml`]: siteFx('publish.before.yml'),
  });
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  const secrets = new Secrets({ gcp, audit, policy: parseProvisionPolicy('{}'), now });
  const runners = new SiteRunners();
  const kube = new FakeKube();
  const key = makeKey('RS256');
  const fetch = jwksFetch({ [`${SITE_ISSUER}/protocol/openid-connect/certs`]: [key] });
  const requests = new Requests({
    pool: new FakeReqPool(),
    audit,
    github,
    fleet: { repo: SITE_FLEET, base: 'main' },
    now,
  });
  const site = new SiteProvisioner({
    secrets,
    runners,
    github,
    kube,
    audit,
    fleet: { repo: SITE_FLEET, base: 'main' },
    now,
    fetch,
    ...siteOpts,
  });
  requests.siteProvision = site;
  const idToken = (over = {}) => {
    const t = Math.floor(now() / 1000);
    return mint(key, {
      iss: SITE_ISSUER,
      aud: 'pulse',
      azp: 'pulse',
      typ: 'ID',
      sub: 'sub-pat-1',
      email: 'Pat@Acme.example',
      email_verified: true,
      auth_time: t - 60,
      iat: t - 60,
      exp: t + 300,
      ...over,
    });
  };
  return { github, audit, gcp, secrets, runners, kube, requests, site, idToken, now };
}

const siteTenant = { kind: 'tenant', slug: 'acme', persona: 'main' };
const fileSite = (s, payload = {}, principal = siteTenant) =>
  s.requests.create(
    'acme',
    validateRequestInput({
      kind: 'module-optin',
      summary: 'website for acme',
      payload: { module: 'site', idToken: s.idToken(), ...payload },
    }),
    principal,
  );

test('module-optin site: no verified tenant human -> refused with the reason; the ID token is verified and never stored', async () => {
  const s = buildSite();
  await assert.rejects(
    s.requests.create(
      'acme',
      validateRequestInput({
        kind: 'module-optin',
        summary: 'website for acme',
        payload: { module: 'site' },
      }),
      siteTenant,
    ),
    (e) => e.status === 422 && /verified tenant human/.test(e.message),
  );
  await assert.rejects(
    fileSite(s, { idToken: s.idToken({ email_verified: false }) }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    fileSite(s, {
      idToken: s.idToken({ iss: 'https://auth.axle.example.test/realms/client-other' }),
    }),
    (e) => e.status === 401 && /issuer/.test(e.message),
  );
  await assert.rejects(
    fileSite(s, { idToken: s.idToken({ auth_time: Math.floor(s.now() / 1000) - 3600 }) }),
    (e) => e.status === 401 && /sign in again/.test(e.message),
  );
  await assert.rejects(
    fileSite(s, { idToken: s.idToken({ aud: 'site' }) }),
    (e) => e.status === 401 && /audience/.test(e.message),
  );
  const r = await fileSite(s);
  assert.equal(r.status, 'open');
  assert.equal(r.payload.idToken, undefined);
  assert.deepEqual(r.payload.requestedBy, {
    identity: 'pat@acme.example',
    sub: 'sub-pat-1',
    via: 'tenant-realm ID token (Pulse sign-in)',
  });
  assert.ok(!JSON.stringify(s.audit.events).includes('eyJ'), 'no JWT in the audit stream');
  // A tenant-bound human principal is a verified human too.
  const s2 = buildSite();
  const h = await s2.requests.create(
    'acme',
    validateRequestInput({
      kind: 'module-optin',
      summary: 'website for acme',
      payload: { module: 'site' },
    }),
    {
      kind: 'human',
      binding: 'tenant:acme',
      email: 'it@acme.example',
      subject: 'sub-it',
      client: 'mcp-axle',
      scopes: [],
    },
  );
  assert.equal(h.payload.requestedBy.identity, 'it@acme.example');
});

test('module-optin site: a spoke that already has the module answers 409 (at filing and at approval)', async () => {
  const s = buildSite({ modules: `${siteFx('modules.yaml')}  - name: site\n    enabled: true\n` });
  await assert.rejects(
    fileSite(s),
    (e) => e.status === 409 && /already has the site module/.test(e.message),
  );
  const s2 = buildSite();
  const r = await fileSite(s2);
  s2.github.files[`${SITE_FLEET}:spokes/acme/modules.yaml`] +=
    '  - name: site\n    enabled: true\n';
  await assert.rejects(
    s2.requests.approve(r.id, hub, {}),
    (e) => e.status === 409 && /already has the site module/.test(e.message),
  );
  assert.equal((await s2.requests.get(r.id)).status, 'needs-human');
  assert.equal(s2.github.prs.length, 0);
  assert.equal(
    Object.keys(s2.gcp.secrets).length,
    0,
    'the 409 stops the request before the secret is created',
  );
});

test('module-optin site: delegation refused when site is not in the delegated module list', async () => {
  const s = buildSite({ delegated: ['planka', 'twenty'] });
  const r = await fileSite(s);
  await assert.rejects(
    s.requests.approve(r.id, hub, {}),
    (e) =>
      e.status === 409 &&
      /delegation\.module-optin\.modules/.test(e.message) &&
      /module site is not delegated/.test(e.message),
  );
  const after = await s.requests.get(r.id);
  assert.equal(after.status, 'needs-human');
  assert.equal(s.github.prs.length, 0);
  assert.equal(Object.keys(s.gcp.secrets).length, 0, 'nothing provisioned before the approval');
  // A human approver still can.
  const ok = await s.requests.approve(r.id, hub, {
    approver: { kind: 'human', identity: 'admin@example.test', ticket: 'WR17' },
  });
  assert.equal(ok.application.mode, 'site-provision');
});

test('module-optin site: approve -> cookie secret once, one fleet PR (golden), seed brief from the template, CI PR; poll -> applied with the URLs', async () => {
  const s = buildSite();
  const r = await fileSite(s);
  const a = await s.requests.approve(r.id, hub, {});
  assert.equal(a.status, 'approved');
  const app = a.application;
  assert.equal(app.mode, 'site-provision');
  // 1. Secret: generated once, URL-safe base64 of 32 bytes, never on the request or the audit stream.
  const sec = s.gcp.secrets['tenant--acme--SITE_OAUTH2_COOKIE_SECRET'];
  assert.equal(sec.versions.length, 1);
  assert.match(sec.versions[0], /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(sec.versions[0], 'base64url').length, 32);
  assert.equal(sec.labels['axle-encoding'], 'base64url');
  assert.deepEqual(app.secret, {
    name: 'tenant--acme--SITE_OAUTH2_COOKIE_SECRET',
    created: true,
    versionCount: 1,
  });
  assert.ok(
    !JSON.stringify([s.audit.events, await s.requests.get(r.id)]).includes(sec.versions[0]),
  );
  // 2. One fleet PR carrying both files; the diff is the golden one (the verified requester is the first publisher).
  const fleetPrs = s.github.prs.filter((p) => p.repo === SITE_FLEET);
  assert.equal(fleetPrs.length, 1);
  assert.equal(fleetPrs[0].branch, `request/acme/${r.id}`);
  assert.deepEqual(Object.keys(fleetPrs[0].files).sort(), [
    'hub/values.yaml',
    'spokes/acme/modules.yaml',
  ]);
  const golden = (t) =>
    t
      .replaceAll(r.id.slice(0, 8), '0f1e2d3c')
      .replace('keycloakSub: sub-pat-1', 'keycloakSub: 5a8e2c1d-0000-4000-8000-000000000001')
      .replace('identity: pat@acme.example', 'identity: pat@acme.example');
  assert.equal(
    golden(fleetPrs[0].files['spokes/acme/modules.yaml']),
    siteFx('modules.expected.yaml'),
  );
  assert.equal(golden(fleetPrs[0].files['hub/values.yaml']), siteFx('hub-values.expected.yaml'));
  assert.match(fleetPrs[0].body, /First publisher \| pat@acme\.example/);
  // 3. Seed brief: a tenant-scoped edit task on site/** of the content repo, content from docs/templates/site.
  assert.equal(s.runners.created.length, 1);
  const brief = s.runners.created[0];
  assert.equal(brief.slug, 'acme');
  assert.equal(brief.input.repo, SITE_CONTENT);
  assert.equal(brief.input.review, true);
  assert.deepEqual(brief.input.task.ops, [
    {
      op: 'write',
      path: 'site/site.yaml',
      content: 'title: "Acme Energy"\ndescription: "Coming soon."\n',
    },
    { op: 'write', path: 'site/redirects.yaml', content: '[]\n' },
  ]);
  assert.equal(brief.principal.requester, `control-api:request:${r.id}`);
  // CI PR through the App: publish.yml (embedded site check, preview branch) and CODEOWNERS.
  const ciPr = s.github.prs.find((p) => p.repo === SITE_CONTENT);
  assert.deepEqual(Object.keys(ciPr.files).sort(), [
    '.github/CODEOWNERS',
    '.github/workflows/publish.yml',
  ]);
  assert.equal(ciPr.files['.github/workflows/publish.yml'], siteFx('publish.after.yml'));
  assert.match(ciPr.files['.github/CODEOWNERS'], /@clean-casey/);
  assert.match(ciPr.files['.github/CODEOWNERS'], /\/\.github\//);
  assert.match(ciPr.files['.github/workflows/publish.yml'], /site-preview\/acme/);
  assert.deepEqual(app.urls, {
    dev: 'https://site-dev.acme.axle.example.test/',
    prod: 'https://www.acme.axle.example.test/',
    pulse: 'https://acme-pulse.axle.example.test/website',
  });

  // Poll: CI checks pending -> nothing; fleet unmerged -> still approved.
  s.github.checks = { pending: 1, failed: 0, total: 2, names: [] };
  assert.equal(await s.requests.poll(), 0);
  assert.equal(s.github.merges.length, 0);
  // Checks green -> the Control API merges its own CI PR at the head it checked.
  s.github.checks = { pending: 0, failed: 0, total: 2, names: [] };
  assert.equal(await s.requests.poll(), 0);
  assert.deepEqual(s.github.merges, [{ repo: SITE_CONTENT, number: ciPr.number, sha: ciPr.sha }]);
  // Seed runner opens its PR and it merges; the fleet PR merges; Argo not yet healthy -> still approved.
  s.runners.runs[app.seed.runnerId] = {
    id: app.seed.runnerId,
    status: 'succeeded',
    pr: { number: 7, url: `https://github.com/${SITE_CONTENT}/pull/7` },
  };
  s.github.prs.push({
    repo: SITE_CONTENT,
    number: 7,
    files: { 'site/site.yaml': '' },
    state: 'closed',
    merged: true,
    sha: 'seed7',
  });
  fleetPrs[0].merged = true;
  fleetPrs[0].state = 'closed';
  s.kube.apps.argocd = [
    {
      metadata: { name: 'spoke-acme-site' },
      status: {
        sync: { status: 'OutOfSync' },
        health: { status: 'Progressing' },
        operationState: { phase: 'Running' },
      },
    },
  ];
  assert.equal(await s.requests.poll(), 0);
  let cur = await s.requests.get(r.id);
  assert.equal(cur.status, 'approved');
  assert.equal(cur.application.argo.health, 'Progressing');
  assert.ok(
    cur.application.fleet.mergedAt && cur.application.seed.mergedAt && cur.application.ci.mergedAt,
  );
  // Synced + Healthy + the PostSync verify hook's operation Succeeded -> applied, URLs on the request.
  s.kube.apps.argocd[0].status = {
    sync: { status: 'Synced' },
    health: { status: 'Healthy' },
    operationState: { phase: 'Succeeded' },
  };
  assert.equal(await s.requests.poll(), 1);
  cur = await s.requests.get(r.id);
  assert.equal(cur.status, 'applied');
  assert.match(
    cur.decisionNote,
    /dev https:\/\/site-dev\.acme\.axle\.example\.test\/.*prod https:\/\/www\.acme\.axle\.example\.test\/.*Pulse https:\/\/acme-pulse\.axle\.example\.test\/website/,
  );
  assert.ok(cur.application.verifiedAt);
});

test('module-optin site: the cookie secret is created once; a re-apply and an existing secret are no-ops', async () => {
  const s = buildSite();
  await s.gcp.createSecret('tenant--acme--SITE_OAUTH2_COOKIE_SECRET', {
    'axle-managed-by': 'bootstrap',
  });
  await s.gcp.addSecretVersion('tenant--acme--SITE_OAUTH2_COOKIE_SECRET', 'existing-value');
  const r = await fileSite(s);
  const a = await s.requests.approve(r.id, hub, {});
  assert.deepEqual(a.application.secret, {
    name: 'tenant--acme--SITE_OAUTH2_COOKIE_SECRET',
    created: false,
    versionCount: 1,
  });
  assert.deepEqual(s.gcp.secrets['tenant--acme--SITE_OAUTH2_COOKIE_SECRET'].versions, [
    'existing-value',
  ]);
  // Re-applying the same request (e.g. after a failure) adds no version, opens no second fleet PR, no second brief.
  await s.site.apply(await s.requests.get(r.id), s.requests);
  assert.equal(s.gcp.secrets['tenant--acme--SITE_OAUTH2_COOKIE_SECRET'].versions.length, 1);
  assert.equal(s.github.prs.filter((p) => p.repo === SITE_FLEET).length, 1);
  assert.equal(s.runners.created.length, 1);
  assert.ok(s.audit.events.some((e) => e.event === 'secret.provision_noop'));
});

test('module-optin site: a seeded repo and a site-ready workflow are skipped; an edited CI PR is not merged; failures land on the request', async () => {
  const s = buildSite();
  s.github.files[`${SITE_CONTENT}:site/site.yaml`] = 'title: "Acme"\n';
  s.github.files[`${SITE_CONTENT}:.github/workflows/publish.yml`] = siteFx('publish.after.yml');
  const r = await fileSite(s);
  const a = await s.requests.approve(r.id, hub, {});
  assert.deepEqual(a.application.seed, { skipped: 'site/site.yaml present' });
  assert.deepEqual(a.application.ci, { skipped: 'workflow already publishes the site' });
  assert.equal(s.runners.created.length, 0);

  const t = buildSite();
  const r2 = await fileSite(t);
  await t.requests.approve(r2.id, hub, {});
  const ciPr = t.github.prs.find((p) => p.repo === SITE_CONTENT);
  ciPr.files['.github/workflows/publish.yml'] += '# edited\n';
  assert.equal(await t.requests.poll(), 1);
  const cur = await t.requests.get(r2.id);
  assert.equal(cur.status, 'needs-human');
  assert.match(cur.decisionNote, /edited after the Control API opened it/);
  assert.equal(t.github.merges.length, 0);
});

test('module-optin site: domains are phase 2 (refused at filing with the reason)', async () => {
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'module-optin',
        summary: 'website with domain',
        payload: { module: 'site', domains: ['acme.example', 'www.acme.example'] },
      }),
    (e) => e.status === 422 && /^domains: phase 2/.test(e.message),
  );
  assert.throws(
    () =>
      validateRequestInput(
        {
          kind: 'module-optin',
          summary: 'website with domain',
          payload: { module: 'site', domains: ['www.acme.example'] },
        },
        { cloudProvider: 'gcp' },
      ),
    (e) => e.status === 422,
  );
});

test('module-optin site on azure: a custom domain waits for its DNS on the edge, then one fleet PR adds the listener and the site domain (plan unit A4)', async () => {
  const EDGE = 'fe-ax1.fz42.alb.azure.com';
  const dns = { cname: {}, a: { [EDGE]: ['20.10.0.1', '20.10.0.2'] } };
  const resolver = {
    resolveCname: async (h) =>
      dns.cname[h] || Promise.reject(Object.assign(new Error('ENODATA'), { code: 'ENODATA' })),
    resolve4: async (h) =>
      dns.a[h] || Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
  };
  const platformPath = 'bootstrap/values/axle-platform.yaml';
  const s = buildSite({
    siteOpts: {
      cloudProvider: 'azure',
      edge: { hostname: EDGE, addresses: [], platformValuesPath: platformPath },
      resolver,
    },
    extraFiles: {
      [`${SITE_FLEET}:${platformPath}`]:
        'edge:\n  enabled: true\n  siteCustomDomains: []\n  tls:\n    secretPrefix: edge-tls-\n',
    },
  });
  const r = await s.requests.create(
    'acme',
    validateRequestInput(
      {
        kind: 'module-optin',
        summary: 'website with domain',
        payload: { module: 'site', idToken: s.idToken(), domains: ['www.acme.example'] },
      },
      { cloudProvider: 'azure' },
    ),
    siteTenant,
  );
  assert.deepEqual(r.payload.domains, ['www.acme.example']);
  // DNS not there yet: refused with the exact record, nothing created.
  await assert.rejects(
    s.requests.approve(r.id, hub, {}),
    (e) => e.status === 409 && e.message.includes(`www.acme.example CNAME ${EDGE}.`),
  );
  assert.equal(s.github.prs.length, 0);
  assert.equal(Object.keys(s.gcp.secrets).length, 0, 'the DNS gate runs before the cookie secret');
  // The customer CNAMEs www to the AGC frontend; a human approves again.
  dns.cname['www.acme.example'] = [`${EDGE}.`];
  const a = await s.requests.approve(r.id, hub, {
    approver: { kind: 'human', identity: 'admin@example.test', ticket: 'A4' },
  });
  assert.equal(a.application.mode, 'site-provision');
  const fleetPrs = s.github.prs.filter((p) => p.repo === SITE_FLEET);
  assert.equal(fleetPrs.length, 1);
  const files = fleetPrs[0].files;
  assert.deepEqual(Object.keys(files).sort(), [
    platformPath,
    'hub/values.yaml',
    'spokes/acme/modules.yaml',
  ]);
  assert.equal(
    files[platformPath],
    'edge:\n  enabled: true\n  siteCustomDomains:\n    - www.acme.example\n  tls:\n    secretPrefix: edge-tls-\n',
  );
  assert.match(
    files['spokes/acme/modules.yaml'],
    /\n {8}prod:\n {10}domains:\n {12}- www\.acme\.example\n/,
  );
  assert.ok(
    a.application.fleet.changes.includes('edge.siteCustomDomains www.acme.example'),
    a.application.fleet.changes,
  );
});

test('TenantIdTokenVerifier: signed by the tenant realm, pulse audience, ID token, fresh sign-in', async () => {
  const key = makeKey('RS256');
  const es = makeKey('ES256');
  const now = () => Date.parse('2026-09-29T12:00:00Z');
  const t = Math.floor(now() / 1000);
  const v = new TenantIdTokenVerifier({
    issuerFor: async () => SITE_ISSUER,
    fetch: jwksFetch({ [`${SITE_ISSUER}/protocol/openid-connect/certs`]: [key, es] }),
    now,
  });
  const c = {
    iss: SITE_ISSUER,
    aud: 'pulse',
    typ: 'ID',
    sub: 's1',
    email: 'a@b.example',
    email_verified: true,
    auth_time: t - 10,
    exp: t + 60,
  };
  assert.deepEqual(await v.verify('acme', mint(key, c)), { identity: 'a@b.example', sub: 's1' });
  assert.equal((await v.verify('acme', mint(es, c))).identity, 'a@b.example');
  await assert.rejects(v.verify('acme', mint(key, c, { alg: 'HS256' })), /bad signature/);
  await assert.rejects(v.verify('acme', mint(key, { ...c, typ: 'Bearer' })), /not an ID token/);
  await assert.rejects(v.verify('acme', mint(key, { ...c, exp: t - 120 })), /expired/);
  const forged = mint(key, c).split('.');
  forged[1] = Buffer.from(JSON.stringify({ ...c, email: 'boss@b.example' })).toString('base64url');
  await assert.rejects(v.verify('acme', forged.join('.')), /bad signature/);
});

test('seat-activation (GT16): payload shape, delegation bounds, deployment-seat hand-off, pack.activated on applied', async () => {
  // validation
  const ok = validateRequestInput({
    kind: 'seat-activation',
    summary: 'marketing seats for the website launch',
    payload: {
      department: 'marketing',
      personas: ['sophia-marketing', 'diana-designer'],
      card: 'https://boards/x',
      extra: 1,
    },
  });
  assert.deepEqual(ok.payload, {
    department: 'marketing',
    personas: ['sophia-marketing', 'diana-designer'],
    card: 'https://boards/x',
  });
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'seat-activation',
        summary: 'x seats',
        payload: { personas: ['a'] },
      }),
    /payload.department/,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'seat-activation',
        summary: 'x seats',
        payload: { department: 'marketing', personas: [] },
      }),
    /payload.personas/,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'seat-activation',
        summary: 'x seats',
        payload: { department: 'marketing', personas: ['a', 'a'] },
      }),
    /duplicates/,
  );
  assert.throws(
    () =>
      validateRequestInput({
        kind: 'seat-activation',
        summary: 'x seats',
        payload: { department: 'marketing', personas: ['Bad Id'] },
      }),
    /payload.personas/,
  );

  // delegation bounds
  const policy = parseYaml(`delegation:
  agentApprovable: [seat-activation]
  seat-activation:
    departments: [marketing, sales]
    maxPersonasPerRequest: 4
    targets: [canary]
`);
  const req = (slug, department, personas) => ({
    kind: 'seat-activation',
    slug,
    payload: { department, personas },
  });
  assert.equal(
    evaluateDelegation(policy, req('tenant-a-energy', 'marketing', ['a', 'b']), {
      canary: 'tenant-a-energy',
    }).allowed,
    true,
  );
  assert.equal(
    evaluateDelegation(policy, req('tenant-a-energy', 'legal', ['a']), {
      canary: 'tenant-a-energy',
    }).rule,
    'delegation.seat-activation.departments',
  );
  assert.equal(
    evaluateDelegation(policy, req('tenant-a-energy', 'marketing', ['a', 'b', 'c', 'd', 'e']), {
      canary: 'tenant-a-energy',
    }).rule,
    'delegation.seat-activation.maxPersonasPerRequest',
  );
  assert.equal(
    evaluateDelegation(policy, req('brightwire', 'marketing', ['a']), { canary: 'tenant-a-energy' })
      .rule,
    'delegation.seat-activation.targets',
    'a customer spoke is a human decision',
  );
  assert.equal(
    evaluateDelegation(policy, req('tenant-a-energy', 'marketing', ['a']), {}).rule,
    'delegation.seat-activation.targets',
    'unknown canary fails closed',
  );
  const named = parseYaml(
    `delegation:\n  agentApprovable: [seat-activation]\n  seat-activation:\n    departments: [marketing]\n    targets: ['spoke:brightwire']\n`,
  );
  assert.equal(
    evaluateDelegation(named, req('brightwire', 'marketing', ['a']), {}).allowed,
    true,
    'an explicitly named spoke may be delegated',
  );

  // approve on the canary -> handed to the deployment seat, no PR from the Control API; applied needs PR links
  const { github, audit, requests } = build({
    'policies/delegation.yaml': `delegation:\n  agentApprovable: [seat-activation]\n  seat-activation:\n    departments: [marketing]\n    maxPersonasPerRequest: 4\n    targets: [canary]\n`,
    'roster.yaml': 'canary: canary\n',
  });
  const r = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'seat-activation',
      summary: 'marketing for the launch',
      payload: { department: 'marketing', personas: ['sophia-marketing'] },
    }),
    tenant,
  );
  const approved = await requests.approve(r.id, hub, { decisionNote: 'seat plan on the card' });
  assert.equal(
    approved.approval.note,
    'seat plan on the card',
    'decisionNote is accepted as the approval note',
  );
  assert.equal(approved.status, 'approved');
  assert.equal(approved.application.mode, 'deployment-seat');
  assert.equal(approved.application.executor, 'diego-deployment');
  assert.equal(github.prs.length, 0, 'the Control API opens no PR itself');
  assert.ok(audit.events.some((e) => e.event === 'seat-activation.accepted'));
  await assert.rejects(
    requests.transition(r.id, 'applied', hub, 'done'),
    /pack PR and the fleet pin PR/,
  );
  const done = await requests.transition(
    r.id,
    'applied',
    hub,
    'packs https://github.com/org/agent-packs/pull/12 fleet https://github.com/org/fleet/pull/34 restart d-1',
  );
  assert.equal(done.status, 'applied');
  const act = audit.events.find((e) => e.event === 'pack.activated');
  assert.deepEqual(act.data.prs, [
    'https://github.com/org/agent-packs/pull/12',
    'https://github.com/org/fleet/pull/34',
  ]);
  assert.deepEqual(act.data.personas, ['sophia-marketing']);

  // off the canary: needs-human
  const r2 = await requests.create(
    'brightwire',
    validateRequestInput({
      kind: 'seat-activation',
      summary: 'marketing for brightwire',
      payload: { department: 'marketing', personas: ['sophia-marketing'] },
    }),
    hub,
  );
  await assert.rejects(requests.approve(r2.id, hub, {}), /seat-activation.targets/);
  assert.equal((await requests.get(r2.id)).status, 'needs-human');
});

test('mcp channel: preview, compare-and-set, policy coreApproval, site-publish and agents refused', async () => {
  clearMergeClassesCache();
  const { requests, audit, github } = build({ 'policies/merge-classes.yaml': MERGE_CLASSES });
  github.createTag = async () => {
    throw new Error('site-publish must not be tagged from the mcp channel');
  };
  const admin = hubAdmin;
  const operator = { ...hubAdmin, role: 'operator', coreApproval: false, client: 'codex' };
  const noCore = { ...hubAdmin, coreApproval: false };
  const agent = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'support',
    role: 'support',
    scopes: ['requests:approve'],
  };
  const spoke = { kind: 'tenant', slug: 'canary', persona: 'owner' };

  const budget = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 180',
      payload: { monthlyUsd: 180 },
    }),
    tenant,
  );
  const preview = await requests.preview(budget.id);
  assert.equal(preview.kind, 'budget');
  assert.equal(preview.status, 'open');
  assert.equal(preview.delegation.policy, 'policies/delegation.yaml');
  assert.equal(preview.delegation.inside, true);
  assert.equal(preview.policyClassification.mergeClass, 'a');
  assert.equal(preview.policyClassification.coreApprovalRequired, false);
  assert.equal(preview.mcpDecision, 'allowed');
  assert.equal(preview.needsHuman, false);
  assert.match(preview.payloadHash, /^[a-f0-9]{64}$/);
  assert.equal(typeof preview.updatedAt, 'string');

  const approved = await requests.approve(budget.id, admin, {
    channel: 'mcp',
    note: 'reviewed in the assistant',
    payloadHash: preview.payloadHash,
    updatedAt: preview.updatedAt,
  });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decidedBy, 'hub-admin:casey@brightwire.ai');
  assert.equal(approved.approval.channel, 'mcp');
  const ev = audit.events.find((e) => e.event === 'request.approved' && e.subject === budget.id);
  assert.equal(ev.actor, 'hub-admin:casey@brightwire.ai');
  assert.equal(ev.data.channel, 'mcp');
  assert.equal(ev.data.decidedBy, 'hub-admin:casey@brightwire.ai');
  assert.equal(ev.data.approval.channel, 'mcp');

  const stale = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 160',
      payload: { monthlyUsd: 160 },
    }),
    tenant,
  );
  const seen = await requests.preview(stale.id);
  const row = requests.pool.rows.find((item) => item.id === stale.id);
  row.payload = { monthlyUsd: 200 };
  row.updatedAt = new Date('2026-10-08T00:00:00.000Z');
  await assert.rejects(
    requests.approve(stale.id, admin, {
      channel: 'mcp',
      note: 'stale',
      payloadHash: seen.payloadHash,
      updatedAt: seen.updatedAt,
    }),
    (e) => e.status === 409 && /payload hash/.test(e.message),
  );
  assert.equal((await requests.get(stale.id)).status, 'open');
  const fresh = await requests.preview(stale.id);
  await assert.rejects(
    requests.approve(stale.id, admin, {
      channel: 'mcp',
      note: 'stale time',
      payloadHash: fresh.payloadHash,
      updatedAt: seen.updatedAt,
    }),
    (e) => e.status === 409 && /updatedAt/.test(e.message),
  );
  assert.equal((await requests.get(stale.id)).status, 'open');

  const policy = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'policy',
      summary: 'strict set',
      payload: { policySet: 'strict' },
    }),
    tenant,
  );
  const policyPreview = await requests.preview(policy.id);
  assert.equal(policyPreview.delegation.inside, false);
  assert.equal(policyPreview.policyClassification.mergeClass, 'core');
  assert.equal(policyPreview.policyClassification.coreApprovalRequired, true);
  await assert.rejects(
    requests.approve(policy.id, noCore, {
      channel: 'mcp',
      note: 'no',
      payloadHash: policyPreview.payloadHash,
      updatedAt: policyPreview.updatedAt,
    }),
    (e) => e.status === 403 && /coreApproval/.test(e.message),
  );
  await assert.rejects(
    requests.approve(policy.id, operator, {
      channel: 'mcp',
      note: 'no',
      payloadHash: policyPreview.payloadHash,
      updatedAt: policyPreview.updatedAt,
    }),
    (e) => e.status === 403 && /hub-admin/.test(e.message),
  );
  assert.equal((await requests.get(policy.id)).status, 'open');
  const byAdmin = await requests.approve(policy.id, admin, {
    channel: 'mcp',
    note: 'hub-admin policy change',
    payloadHash: policyPreview.payloadHash,
    updatedAt: policyPreview.updatedAt,
  });
  assert.equal(byAdmin.status, 'approved');
  assert.equal(byAdmin.decidedBy, 'hub-admin:casey@brightwire.ai');
  assert.match(github.prs.at(-1).files['hub/values.yaml'], /policySet: strict/);

  const parked = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 170',
      payload: { monthlyUsd: 170 },
    }),
    tenant,
  );
  await requests.transition(parked.id, 'needs-human', { kind: 'hub' }, 'parked');
  const parkedPreview = await requests.preview(parked.id);
  assert.equal(parkedPreview.needsHuman, true);
  await assert.rejects(
    requests.approve(parked.id, agent, {
      channel: 'mcp',
      note: 'agent',
      payloadHash: parkedPreview.payloadHash,
      updatedAt: parkedPreview.updatedAt,
    }),
    (e) => e.status === 403 && /hub-admin/.test(e.message),
  );
  assert.equal((await requests.get(parked.id)).status, 'needs-human');
  assert.equal(
    (
      await requests.approve(parked.id, admin, {
        channel: 'mcp',
        note: 'human takes the parked request',
        payloadHash: parkedPreview.payloadHash,
        updatedAt: parkedPreview.updatedAt,
      })
    ).status,
    'approved',
  );

  const publish = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'site-publish',
      summary: 'publish the canary site',
      payload: { sha: 'abcdef1234567890abcdef1234567890abcdef12' },
    }),
    tenant,
  );
  const pubPreview = await requests.preview(publish.id);
  assert.equal(pubPreview.mcpDecision, 'refused');
  assert.equal(pubPreview.delegation.inside, false);
  await assert.rejects(
    requests.approve(publish.id, admin, {
      channel: 'mcp',
      note: 'publish from mcp',
      payloadHash: pubPreview.payloadHash,
      updatedAt: pubPreview.updatedAt,
    }),
    (e) => e.status === 403 && /Pulse path/.test(e.message),
  );
  await assert.rejects(
    requests.reject(publish.id, admin, {
      channel: 'mcp',
      note: 'reject from mcp',
      payloadHash: pubPreview.payloadHash,
      updatedAt: pubPreview.updatedAt,
    }),
    (e) => e.status === 403 && /Pulse path/.test(e.message),
  );
  assert.equal((await requests.get(publish.id)).status, 'open');

  const other = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 190',
      payload: { monthlyUsd: 190 },
    }),
    tenant,
  );
  const otherPreview = await requests.preview(other.id);
  await assert.rejects(
    requests.reject(other.id, spoke, {
      channel: 'mcp',
      note: 'no',
      payloadHash: otherPreview.payloadHash,
      updatedAt: otherPreview.updatedAt,
    }),
    (e) => e.status === 403,
  );
  await assert.rejects(
    requests.approve(other.id, hub, {
      channel: 'mcp',
      note: 'no',
      payloadHash: otherPreview.payloadHash,
      updatedAt: otherPreview.updatedAt,
    }),
    (e) => e.status === 403,
  );
  assert.equal((await requests.get(other.id)).status, 'open');
  const rejected = await requests.reject(other.id, admin, {
    channel: 'mcp',
    note: 'not this change',
    payloadHash: otherPreview.payloadHash,
    updatedAt: otherPreview.updatedAt,
  });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decidedBy, 'hub-admin:casey@brightwire.ai');
  assert.equal(rejected.approval.channel, 'mcp');
  const rej = audit.events.find((e) => e.event === 'request.rejected' && e.subject === other.id);
  assert.equal(rej.actor, 'hub-admin:casey@brightwire.ai');
  assert.equal(rej.data.channel, 'mcp');
  assert.equal(rej.data.decidedBy, 'hub-admin:casey@brightwire.ai');
});

test('mcp applied (requests_applied): hub-admin marks a manual-kind request applied; automated kinds, other principals and stale revisions refused', async () => {
  clearMergeClassesCache();
  const { requests, audit } = build({ 'policies/merge-classes.yaml': MERGE_CLASSES });
  const admin = hubAdmin;
  const operator = { ...hubAdmin, role: 'operator', client: 'codex' };
  const spokeAdmin = { ...hubAdmin, role: 'spoke-admin', binding: 'tenant:canary' };
  const agent = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'support',
    role: 'support',
    scopes: ['requests:approve'],
  };
  const spoke = { kind: 'tenant', slug: 'canary', persona: 'owner' };
  const body = (p, note = 'closed PR #34 by hand; route has one source') => ({
    channel: 'mcp',
    note,
    payloadHash: p.payloadHash,
    updatedAt: p.updatedAt,
  });

  assert.equal(hasAutomatedApplication({ kind: 'support' }), false);
  for (const kind of [
    'site-publish',
    'budget',
    'policy',
    'module-optin',
    'persona',
    'pack-pin',
    'image-pin',
    'secret-rotate',
    'integration',
    'rag-source',
    'seat-activation',
  ]) {
    assert.equal(hasAutomatedApplication({ kind }), true, kind);
  }

  // open -> applied for a support request, recorded in the request and the audit with the note.
  const support = await requests.create(
    'canary',
    validateRequestInput({ kind: 'support', summary: 'close stale PR #34', payload: { pr: 34 } }),
    tenant,
  );
  const sp = await requests.preview(support.id);
  for (const who of [operator, spokeAdmin, agent, spoke, hub]) {
    await assert.rejects(
      requests.markAppliedByHubAdmin(support.id, who, body(sp)),
      (e) => e.status === 403,
      who.role || who.kind,
    );
  }
  await assert.rejects(
    requests.markAppliedByHubAdmin(support.id, admin, {
      note: 'no channel',
      payloadHash: sp.payloadHash,
      updatedAt: sp.updatedAt,
    }),
    (e) => e.status === 400 && /channel mcp/.test(e.message),
  );
  await assert.rejects(
    requests.markAppliedByHubAdmin(support.id, admin, body(sp, '')),
    (e) => e.status === 400,
  );
  await assert.rejects(
    requests.markAppliedByHubAdmin(support.id, admin, body(sp, 'ok')),
    (e) => e.status === 400 && /describing the completed work/.test(e.message),
  );
  await assert.rejects(
    requests.markAppliedByHubAdmin(support.id, admin, { ...body(sp), payloadHash: 'b'.repeat(64) }),
    (e) => e.status === 409 && /payload hash/.test(e.message),
  );
  await assert.rejects(
    requests.markAppliedByHubAdmin(support.id, admin, {
      ...body(sp),
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    (e) => e.status === 409 && /updatedAt/.test(e.message),
  );
  assert.equal((await requests.get(support.id)).status, 'open');
  const done = await requests.markAppliedByHubAdmin(support.id, admin, body(sp));
  assert.equal(done.status, 'applied');
  assert.equal(done.decidedBy, 'hub-admin:casey@brightwire.ai');
  assert.equal(done.decisionNote, 'closed PR #34 by hand; route has one source');
  assert.equal(done.application.mode, 'manual');
  assert.equal(done.application.channel, 'mcp');
  assert.ok(done.appliedAt);
  const ev = audit.events.find((e) => e.event === 'request.applied' && e.subject === support.id);
  assert.equal(ev.actor, 'hub-admin:casey@brightwire.ai');
  assert.equal(ev.data.from, 'open');
  assert.equal(ev.data.channel, 'mcp');
  assert.equal(ev.data.note, 'closed PR #34 by hand; route has one source');
  // Terminal: a second call is refused.
  const again = await requests.preview(support.id);
  await assert.rejects(
    requests.markAppliedByHubAdmin(support.id, admin, body(again)),
    (e) => e.status === 409,
  );

  // needs-human support -> applied on the same path.
  const parked = await requests.create(
    'canary',
    validateRequestInput({ kind: 'support', summary: 'parked support', payload: {} }),
    tenant,
  );
  await requests.transition(parked.id, 'needs-human', hub, 'parked');
  const pp = await requests.preview(parked.id);
  assert.equal(
    (await requests.markAppliedByHubAdmin(parked.id, admin, body(pp, 'done by hand'))).status,
    'applied',
  );

  // A kind with an automated application path is refused, even for the hub admin; it stays open.
  const budget = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 210',
      payload: { monthlyUsd: 210 },
    }),
    tenant,
  );
  const bp = await requests.preview(budget.id);
  await assert.rejects(
    requests.markAppliedByHubAdmin(budget.id, admin, body(bp)),
    (e) => e.status === 409 && /automated application path/.test(e.message),
  );
  assert.equal((await requests.get(budget.id)).status, 'open');
  const publish = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'site-publish',
      summary: 'publish',
      payload: { sha: 'abcdef1234567890abcdef1234567890abcdef12' },
    }),
    tenant,
  );
  const pub = await requests.preview(publish.id);
  await assert.rejects(
    requests.markAppliedByHubAdmin(publish.id, admin, body(pub)),
    (e) => e.status === 403 && /Pulse path/.test(e.message),
  );
  assert.equal((await requests.get(publish.id)).status, 'open');

  // The hub token's transition() path is unchanged: open -> applied is still refused there.
  const legacy = await requests.create(
    'canary',
    validateRequestInput({ kind: 'support', summary: 'legacy path', payload: {} }),
    tenant,
  );
  await assert.rejects(
    requests.transition(legacy.id, 'applied', hub, 'done by hand'),
    (e) => e.status === 409,
  );
});

test('request outcome is plain language for every status, and closed is not a refusal', () => {
  assert.equal(requestOutcome({ status: 'open' }), 'Open. The hub has not decided this request.');
  assert.equal(requestOutcome({ status: 'needs-human' }), 'Waiting on a human. Not a refusal.');
  assert.equal(
    requestOutcome({ status: 'approved' }),
    'Approved. The change is accepted and is not applied yet.',
  );
  assert.equal(requestOutcome({ status: 'applied' }), 'Applied. The requested work is done.');
  assert.equal(requestOutcome({ status: 'rejected' }), 'Refused by Hub Admin.');
  // A Pulse withdraw lands on rejected but is the publisher closing their own request: withdrawn wording, role named.
  assert.equal(
    requestOutcome({
      status: 'rejected',
      approval: { decision: 'withdrawn', kind: 'tenant-user', role: 'spoke-admin' },
    }),
    'Withdrawn by the spoke-admin in Pulse. Not a refusal; nothing was published.',
  );
  assert.equal(
    requestOutcome({
      status: 'rejected',
      approval: { decision: 'withdrawn', kind: 'hub-admin', role: 'hub-admin' },
    }),
    'Withdrawn by the hub-admin in Pulse. Not a refusal; nothing was published.',
  );
  assert.equal(
    requestOutcome({
      status: 'rejected',
      approval: { decision: 'withdrawn', kind: 'tenant-user' },
    }),
    'Withdrawn by the publisher in Pulse. Not a refusal; nothing was published.',
  );
  assert.equal(
    requestOutcome({ status: 'rejected', approval: { decision: 'rejected', kind: 'human' } }),
    'Refused by Hub Admin.',
  );
  assert.equal(requestOutcome({ status: 'rejected', approval: null }), 'Refused by Hub Admin.');
  assert.equal(
    requestOutcome({ status: 'cancelled' }),
    'Cancelled. The request was withdrawn before it finished. Not a refusal.',
  );
  assert.equal(
    requestOutcome({ status: 'closed', closeReason: 'tracked_elsewhere' }),
    'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
  );
  assert.equal(REQUEST_STATES.includes('closed'), true);
  assert.equal(canTransition('rejected', 'closed'), true);
  assert.equal(canTransition('closed', 'rejected'), false);
  assert.equal(canTransition('applied', 'closed'), false);
  assert.equal(canTransition('cancelled', 'closed'), false);
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.match(sql, /ALTER TABLE requests ADD COLUMN IF NOT EXISTS close_reason text/);
  assert.match(sql, /ALTER TABLE requests ADD COLUMN IF NOT EXISTS tracking_ref text/);
});

test('close: hub-admin compare-and-set, optional note and trackingRef, rejected correction once, agents refused', async () => {
  const { requests, audit } = build();
  const admin = hubAdmin;
  const agent = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'support',
    role: 'support',
    scopes: ['requests:approve'],
  };
  const spoke = { kind: 'tenant', slug: 'canary', persona: 'owner' };
  const spokeAdmin = { ...hubAdmin, role: 'spoke-admin', binding: 'tenant:canary' };
  const mcp = (preview, extra = {}) => ({
    channel: 'mcp',
    payloadHash: preview.payloadHash,
    updatedAt: preview.updatedAt,
    ...extra,
  });

  const created = await requests.create(
    'tenant-d',
    validateRequestInput({
      kind: 'support',
      summary: 'duplicate of the fleet card',
      payload: { category: 'question' },
    }),
    { kind: 'tenant', slug: 'tenant-d' },
  );
  assert.equal(created.outcome, 'Open. The hub has not decided this request.');
  assert.equal(created.closeReason, null);
  assert.equal(created.trackingRef, null);
  const listed = await requests.list({ slug: 'tenant-d' });
  assert.equal(listed[0].outcome, created.outcome);

  const preview = await requests.preview(created.id);
  for (const who of [spoke, spokeAdmin]) {
    await assert.rejects(
      requests.close(created.id, who, { ...mcp(preview), closeReason: 'duplicate' }),
      (e) => e.status === 403,
      who.role || who.kind,
    );
  }
  await assert.rejects(
    requests.close(created.id, agent, { ...mcp(preview), closeReason: 'duplicate' }),
    (e) => e.status === 400 && /note/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, admin, { ...mcp(preview), closeReason: 'nope' }),
    (e) => e.status === 400 && /closeReason/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, admin, {
      ...mcp(preview),
      closeReason: 'duplicate',
      payloadHash: 'b'.repeat(64),
    }),
    (e) => e.status === 409 && /payload hash/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, admin, {
      ...mcp(preview),
      closeReason: 'duplicate',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    (e) => e.status === 409 && /updatedAt/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, admin, {
      ...mcp(preview),
      closeReason: 'duplicate',
      trackingRef: 'x'.repeat(501),
    }),
    (e) => e.status === 400 && /trackingRef/.test(e.message),
  );
  assert.equal((await requests.get(created.id)).status, 'open');

  const closed = await requests.close(created.id, admin, {
    ...mcp(preview),
    closeReason: 'tracked_elsewhere',
    trackingRef: 'https://boards.example.test/cards/1878',
  });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closeReason, 'tracked_elsewhere');
  assert.equal(closed.trackingRef, 'https://boards.example.test/cards/1878');
  assert.equal(closed.decisionNote, '');
  assert.equal(closed.decidedBy, 'hub-admin:casey@brightwire.ai');
  assert.equal(
    closed.outcome,
    'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
  );
  assert.equal(closed.approval.channel, 'mcp');
  assert.equal(closed.approval.decision, 'closed');
  const ev = audit.events.find((e) => e.event === 'request.closed' && e.subject === created.id);
  assert.equal(ev.actor, 'hub-admin:casey@brightwire.ai');
  assert.equal(ev.data.from, 'open');
  assert.equal(ev.data.channel, 'mcp');
  assert.equal(ev.data.closeReason, 'tracked_elsewhere');
  assert.equal(ev.data.trackingRef, 'https://boards.example.test/cards/1878');
  assert.equal(ev.data.correction, undefined);
  const again = await requests.preview(created.id);
  await assert.rejects(
    requests.close(created.id, admin, { ...mcp(again), closeReason: 'duplicate' }),
    (e) => e.status === 409 && /closed/.test(e.message),
  );

  const refused = await requests.create(
    'tenant-d',
    validateRequestInput({ kind: 'support', summary: 'looks refused', payload: {} }),
    { kind: 'tenant', slug: 'tenant-d' },
  );
  const refusedPreview = await requests.preview(refused.id);
  const rejected = await requests.reject(refused.id, admin, {
    ...mcp(refusedPreview),
    note: 'no such capability',
  });
  assert.equal(rejected.outcome, 'Refused by Hub Admin.');
  const rejectedPreview = await requests.preview(refused.id);
  const corrected = await requests.close(refused.id, admin, {
    ...mcp(rejectedPreview),
    closeReason: 'duplicate',
    note: 'already on the fleet card',
    trackingRef: 'card-1878',
  });
  assert.equal(corrected.status, 'closed');
  assert.equal(corrected.closeReason, 'duplicate');
  assert.equal(corrected.decisionNote, 'already on the fleet card');
  assert.equal(
    corrected.outcome,
    'Closed by Hub Admin, not refused. Reason: duplicate. Do not re-file; see trackingRef.',
  );
  const correction = audit.events.find(
    (e) => e.event === 'request.closed' && e.subject === refused.id,
  );
  assert.equal(correction.data.correction, true);
  assert.equal(correction.data.from, 'rejected');
  assert.equal(correction.data.previousDecisionNote, 'no such capability');
  await assert.rejects(
    requests.close(refused.id, admin, {
      ...mcp(await requests.preview(refused.id)),
      closeReason: 'other',
    }),
    (e) => e.status === 409,
  );

  const byHub = await requests.create(
    'canary',
    validateRequestInput({ kind: 'support', summary: 'hub token close', payload: {} }),
    tenant,
  );
  const hubClosed = await requests.close(byHub.id, hub, {
    closeReason: 'no_longer_needed',
    note: 'the spoke withdrew it',
  });
  assert.equal(hubClosed.status, 'closed');
  assert.equal(hubClosed.decidedBy, 'hub');
  assert.equal(hubClosed.closeReason, 'no_longer_needed');
  assert.equal(hubClosed.trackingRef, null);
  assert.match(hubClosed.outcome, /no_longer_needed/);

  for (const status of ['applied', 'cancelled']) {
    const row = await requests.create(
      'canary',
      validateRequestInput({ kind: 'support', summary: `cannot close ${status}`, payload: {} }),
      tenant,
    );
    requests.pool.rows.find((item) => item.id === row.id).status = status;
    await assert.rejects(
      requests.close(row.id, hub, { closeReason: 'other' }),
      (e) => e.status === 409 && new RegExp(status).test(e.message),
    );
  }
  await assert.rejects(
    requests.transition(byHub.id, 'closed', hub, 'skip the reason'),
    (e) => e.status === 400 && /use close/.test(e.message),
  );

  const publish = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'site-publish',
      summary: 'publish',
      payload: { sha: 'abcdef1234567890abcdef1234567890abcdef12' },
    }),
    tenant,
  );
  const pub = await requests.preview(publish.id);
  await assert.rejects(
    requests.close(publish.id, admin, { ...mcp(pub), closeReason: 'superseded' }),
    (e) => e.status === 403 && /Pulse path/.test(e.message),
  );
  assert.equal((await requests.get(publish.id)).status, 'open');
  assert.deepEqual(
    [...CLOSE_REASONS],
    [
      'superseded',
      'tracked_elsewhere',
      'duplicate',
      'no_longer_needed',
      'completed_elsewhere',
      'other',
    ],
  );
});

test('close: a hub agent closes support with a note and a reference, and a spoke or a non-support kind is refused', async () => {
  const { requests, audit } = build();
  const agent = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'carlos',
    role: 'support',
    scopes: ['requests:approve'],
  };
  const spoke = { kind: 'tenant', slug: 'canary', persona: 'owner' };
  const spokeAdmin = { ...hubAdmin, role: 'spoke-admin', binding: 'tenant:canary' };
  const spokeUser = {
    ...hubAdmin,
    role: 'spoke-user',
    binding: 'tenant:canary',
    email: 'pat@canary.example',
  };
  const mcp = (preview, extra = {}) => ({
    channel: 'mcp',
    payloadHash: preview.payloadHash,
    updatedAt: preview.updatedAt,
    ...extra,
  });
  const support = (summary) =>
    requests.create(
      'tenant-d',
      validateRequestInput({ kind: 'support', summary, payload: { category: 'question' } }),
      { kind: 'tenant', slug: 'tenant-d' },
    );

  const created = await support('tracked on a merged packs pull request');
  const preview = await requests.preview(created.id);
  for (const who of [spoke, spokeAdmin, spokeUser]) {
    await assert.rejects(
      requests.close(created.id, who, {
        ...mcp(preview),
        closeReason: 'duplicate',
        note: 'already filed',
      }),
      (e) => e.status === 403,
      who.role || who.kind,
    );
  }
  await assert.rejects(
    requests.close(created.id, agent, { ...mcp(preview), closeReason: 'duplicate' }),
    (e) => e.status === 400 && /note/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, agent, {
      ...mcp(preview),
      closeReason: 'other',
      note: 'not a reason an agent may use',
    }),
    (e) => e.status === 400 && /closeReason/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, agent, {
      ...mcp(preview),
      closeReason: 'tracked_elsewhere',
      note: 'the packs pull request',
    }),
    (e) => e.status === 400 && /trackingRef/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, agent, {
      ...mcp(preview),
      closeReason: 'tracked_elsewhere',
      note: 'the board card',
      trackingRef: 'https://boards.example.test/cards/1878',
    }),
    (e) => e.status === 400 && /trackingRef/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, agent, {
      ...mcp(preview),
      closeReason: 'duplicate',
      note: 'stale',
      payloadHash: 'b'.repeat(64),
    }),
    (e) => e.status === 409 && /payload hash/.test(e.message),
  );
  await assert.rejects(
    requests.close(created.id, agent, {
      ...mcp(preview),
      closeReason: 'duplicate',
      note: 'stale',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
    (e) => e.status === 409 && /updatedAt/.test(e.message),
  );
  assert.equal((await requests.get(created.id)).status, 'open');

  const closed = await requests.close(created.id, agent, {
    ...mcp(preview),
    closeReason: 'tracked_elsewhere',
    note: 'merged in the packs pull request',
    trackingRef: 'https://github.com/your-org/packs-repo/pull/240',
  });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.closeReason, 'tracked_elsewhere');
  assert.equal(closed.trackingRef, 'https://github.com/your-org/packs-repo/pull/240');
  assert.equal(closed.decidedBy, 'hub-agent:carlos');
  assert.equal(closed.decisionNote, 'merged in the packs pull request');
  assert.equal(closed.approval.kind, 'hub-agent');
  assert.equal(closed.approval.persona, 'carlos');
  assert.equal(closed.approval.channel, 'mcp');
  assert.equal(
    closed.outcome,
    'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
  );
  const ev = audit.events.find((e) => e.event === 'request.closed' && e.subject === created.id);
  assert.equal(ev.actor, 'hub-agent:carlos');
  assert.equal(ev.data.closeReason, 'tracked_elsewhere');
  assert.equal(ev.data.trackingRef, 'https://github.com/your-org/packs-repo/pull/240');
  assert.equal(ev.data.channel, 'mcp');
  assert.equal(ev.data.correction, undefined);
  await assert.rejects(
    requests.close(created.id, agent, {
      ...mcp(await requests.preview(created.id)),
      closeReason: 'duplicate',
      note: 'again',
    }),
    (e) => e.status === 409 && /closed/.test(e.message),
  );

  const finished = await support('finished on an earlier request');
  const finishedPreview = await requests.preview(finished.id);
  const byRequest = await requests.close(finished.id, agent, {
    ...mcp(finishedPreview),
    closeReason: 'completed_elsewhere',
    note: 'the earlier request finished it',
    trackingRef: 'afa45e4e',
  });
  assert.equal(byRequest.status, 'closed');
  assert.equal(byRequest.trackingRef, 'afa45e4e');
  assert.equal(byRequest.decidedBy, 'hub-agent:carlos');

  const dup = await support('same question filed twice');
  const duplicate = await requests.close(dup.id, agent, {
    ...mcp(await requests.preview(dup.id)),
    closeReason: 'duplicate',
    note: 'same as the open ticket',
  });
  assert.equal(duplicate.closeReason, 'duplicate');
  assert.equal(duplicate.trackingRef, null);
  for (const closeReason of ['superseded', 'no_longer_needed']) {
    const row = await support(`reason ${closeReason}`);
    const out = await requests.close(row.id, agent, {
      ...mcp(await requests.preview(row.id)),
      closeReason,
      note: `closed as ${closeReason}`,
    });
    assert.equal(out.closeReason, closeReason);
    assert.equal(out.decidedBy, 'hub-agent:carlos');
  }

  const budget = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise the cap',
      payload: { monthlyUsd: 180 },
    }),
    tenant,
  );
  await assert.rejects(
    requests.close(budget.id, agent, {
      ...mcp(await requests.preview(budget.id)),
      closeReason: 'duplicate',
      note: 'not a support ticket',
    }),
    (e) => e.status === 403 && /support requests only/.test(e.message),
  );
  const policy = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'policy',
      summary: 'change the set',
      payload: { policySet: 'default' },
    }),
    tenant,
  );
  await assert.rejects(
    requests.close(policy.id, agent, {
      ...mcp(await requests.preview(policy.id)),
      closeReason: 'superseded',
      note: 'not a support ticket',
    }),
    (e) => e.status === 403 && /support requests only/.test(e.message),
  );
  const publish = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'site-publish',
      summary: 'publish',
      payload: { sha: 'abcdef1234567890abcdef1234567890abcdef12' },
    }),
    tenant,
  );
  await assert.rejects(
    requests.close(publish.id, agent, {
      ...mcp(await requests.preview(publish.id)),
      closeReason: 'no_longer_needed',
      note: 'publish stays human',
    }),
    (e) => e.status === 403 && /support requests only/.test(e.message),
  );
  assert.equal((await requests.get(budget.id)).status, 'open');
  assert.equal((await requests.get(publish.id)).status, 'open');

  const refused = await support('looks refused');
  const refusedPreview = await requests.preview(refused.id);
  await requests.reject(refused.id, hubAdmin, {
    ...mcp(refusedPreview),
    note: 'no such capability',
  });
  const corrected = await requests.close(refused.id, agent, {
    ...mcp(await requests.preview(refused.id)),
    closeReason: 'duplicate',
    note: 'already on the packs pull request',
  });
  assert.equal(corrected.status, 'closed');
  assert.equal(corrected.decidedBy, 'hub-agent:carlos');
  const correction = audit.events.find(
    (e) => e.event === 'request.closed' && e.subject === refused.id,
  );
  assert.equal(correction.actor, 'hub-agent:carlos');
  assert.equal(correction.data.correction, true);
  assert.equal(correction.data.from, 'rejected');
});

test('a comment leaves the preview revision approve compares against unchanged', async () => {
  clearMergeClassesCache();
  const { requests } = build({ 'policies/merge-classes.yaml': MERGE_CLASSES });
  const budget = await requests.create(
    'canary',
    validateRequestInput({
      kind: 'budget',
      summary: 'raise canary to 180',
      payload: { monthlyUsd: 180 },
    }),
    tenant,
  );
  const row = requests.pool.rows.find((item) => item.id === budget.id);
  const fixed = new Date('2026-10-01T00:00:00.000Z');
  row.updatedAt = fixed;
  const preview = await requests.preview(budget.id);
  const queries = [];
  const orig = requests.pool.query.bind(requests.pool);
  requests.pool.query = async (sql, args) => {
    queries.push(sql.replace(/\s+/g, ' ').trim());
    return orig(sql, args);
  };
  const commented = await requests.addComment(budget.id, hubAdmin, {
    body: 'checked the current cap before approving',
  });
  assert.equal(
    queries.some((sql) => sql.startsWith('UPDATE requests')),
    false,
    'a comment must not write the requests row',
  );
  assert.equal(
    queries.some((sql) => sql.startsWith('INSERT INTO request_comments')),
    true,
  );
  assert.equal(row.updatedAt, fixed);
  assert.equal(commented.request.status, 'open');
  assert.equal(commented.request.payloadHash, preview.payloadHash);
  assert.equal(commented.request.updatedAt, preview.updatedAt);
  assert.equal(commented.request.decidedBy, null);
  const again = await requests.preview(budget.id);
  assert.equal(again.payloadHash, preview.payloadHash);
  assert.equal(again.updatedAt, preview.updatedAt);
  const approved = await requests.approve(budget.id, hubAdmin, {
    channel: 'mcp',
    note: 'the preview from before the comment still matches',
    payloadHash: preview.payloadHash,
    updatedAt: preview.updatedAt,
  });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.comments.length, 1);
  assert.equal(approved.comments[0].body, 'checked the current cap before approving');
});

// Spoke self-unblocking phase 1 (units 1, 2, 4). The loop is off unless blockerLoop returns true.
const spoke = { kind: 'tenant', slug: 'brightwire', persona: 'main' };
const sonya = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'sonya-support',
  role: 'support',
  scopes: ['requests:triage'],
};
const SECRET = `ghp_${'A'.repeat(36)}`;

function loopHarness() {
  let tick = Date.parse('2026-10-26T15:00:00.000Z');
  const now = () => tick++;
  const pool = new FakeReqPool({ now });
  const directives = new FakeDirectives();
  const audit = new FakeAudit();
  const requests = new Requests({
    pool,
    audit,
    directives,
    now,
    hubSlug: 'hub',
    blockerLoop: async () => true,
  });
  return { pool, directives, audit, requests };
}

function blockerBody({
  agent = 'santiago-sales',
  need = 'grant the read tool',
  error,
  summary = 'sales seat is missing a read tool',
} = {}) {
  return validateRequestInput({
    kind: 'support',
    summary,
    payload: {
      blocker: {
        class: 'tool',
        agent,
        tenant: 'brightwire',
        need,
        verify: 'the seat can call the read tool',
        tried: ['retried the call once'],
        ...(error !== undefined ? { error } : {}),
        callback: {
          sessionKey: `agent:${agent}:mattermost:root`,
          channel: 'mattermost',
          threadId: 'mmthread0123456789012345',
        },
      },
    },
  });
}

function mcpClose(preview, extra = {}) {
  return {
    channel: 'mcp',
    payloadHash: preview.payloadHash,
    updatedAt: preview.updatedAt,
    ...extra,
  };
}

test('blocker loop flag defaults off; only a boolean true in spoke values turns it on', async () => {
  assert.equal(blockerLoopEnabledFromValues({ blockerLoop: { enabled: true } }), true);
  assert.equal(blockerLoopEnabledFromValues({ blockerLoop: { enabled: 'true' } }), false);
  assert.equal(blockerLoopEnabledFromValues({}), false);
  assert.equal(await blockerLoopLoader()('brightwire'), false);
  const on = blockerLoopLoader({
    github: {
      async getFile() {
        return { text: 'blockerLoop:\n  enabled: true\n' };
      },
    },
    repo: 'org/fleet',
  });
  assert.equal(await on('brightwire'), true);
  assert.equal(requestCreatedResponse({ id: 'new' }).status, 201);
  assert.equal(requestCreatedResponse({ id: 'old', attached: true }).status, 200);
  assert.equal(normalizeBlockerNeed('Grant  Tool   123456'), 'grant tool');
  assert.notEqual(normalizeBlockerNeed('grant tool 1234'), normalizeBlockerNeed('grant tool 9999'));
  assert.equal(
    blockerFingerprint({
      slug: 'brightwire',
      className: 'tool',
      agent: 'santiago-sales',
      need: 'grant tool 12345678',
    }),
    blockerFingerprint({
      slug: 'brightwire',
      className: 'tool',
      agent: 'santiago-sales',
      need: 'grant tool 99999999',
    }),
  );
});

test('blocker filing: valid row, attach on the same fingerprint, 429 over the cap, secret redacted, old support body unchanged', async () => {
  const { directives, audit, requests } = loopHarness();
  const filed = await requests.create(
    'brightwire',
    blockerBody({ error: `provider said ${SECRET}`, summary: `sales blocked ${SECRET}` }),
    spoke,
  );
  assert.equal(filed.attached, undefined);
  assert.equal(filed.payload.blocker.agent, 'santiago-sales');
  assert.match(filed.payload.blocker.error, /\[redacted:github-token\]/);
  assert.match(filed.summary, /\[redacted:github-token\]/);
  assert.equal(JSON.stringify(filed).includes(SECRET), false);
  assert.equal(JSON.stringify(audit.events).includes(SECRET), false);
  assert.ok(
    audit.events.some((event) => event.event === 'blocker.filed' && event.subject === filed.id),
  );
  const hubTurns = directives.created.filter((d) => d.slug === 'hub');
  assert.equal(hubTurns.length, 1, 'a blocker create wakes sonya-support once');
  assert.equal(hubTurns[0].params.agent, 'sonya-support');
  assert.equal(hubTurns[0].params.rule, 'CONVERSATION');
  assert.match(hubTurns[0].params.message, new RegExp(filed.id));
  assert.match(hubTurns[0].params.message, /Class: tool/);
  assert.match(hubTurns[0].params.message, /Need: grant the read tool/);
  assert.match(hubTurns[0].params.message, /run support-triage for this id/);
  assert.equal(hubTurns[0].params.sessionKey, `agent:sonya-support:support:${filed.id}`);

  const attached = await requests.create(
    'brightwire',
    blockerBody({ error: 'a different retry', need: 'grant the read tool' }),
    spoke,
  );
  assert.equal(attached.attached, true);
  assert.equal(attached.id, filed.id);
  assert.equal(requestCreatedResponse(attached).status, 200);
  assert.ok(
    audit.events.some((event) => event.event === 'blocker.attached' && event.subject === filed.id),
  );
  assert.equal(
    directives.created.filter((d) => d.slug === 'hub').length,
    1,
    'an attach does not wake the hub again',
  );

  const second = await requests.create(
    'brightwire',
    blockerBody({ need: 'grant the other read' }),
    spoke,
  );
  const third = await requests.create(
    'brightwire',
    blockerBody({ need: 'grant the third read' }),
    spoke,
  );
  await assert.rejects(
    requests.create('brightwire', blockerBody({ need: 'grant a fourth read' }), spoke),
    (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.details.requestId, third.id);
      return true;
    },
  );
  const still = await requests.create(
    'brightwire',
    blockerBody({ need: 'grant the read tool' }),
    spoke,
  );
  assert.equal(still.attached, true);
  assert.equal(still.id, filed.id, 'over the cap, an open fingerprint still attaches');

  const plain = await requests.create(
    'brightwire',
    validateRequestInput({
      kind: 'support',
      summary: 'ordinary question',
      payload: { category: 'question' },
    }),
    spoke,
  );
  assert.equal(plain.payload.blocker, undefined);
  assert.equal(plain.attached, undefined);
  const plainWake = directives.created.find((d) => d.ticket === plain.id && d.slug === 'hub');
  assert.ok(plainWake, 'an ordinary support request wakes sonya-support');
  assert.equal(plainWake.params.agent, 'sonya-support');
  assert.match(plainWake.params.message, /hub-support-triage/);
  assert.equal(
    plainWake.params.message.includes('ordinary question'),
    false,
    'the wake does not carry the summary',
  );
  assert.notEqual(second.payload.blocker.fingerprint, filed.payload.blocker.fingerprint);

  const mismatched = validateRequestInput({
    kind: 'support',
    summary: 'session persona does not match',
    payload: {
      blocker: {
        class: 'tool',
        agent: 'santiago-sales',
        need: 'session persona must match',
        verify: 'the callback names the same seat',
        callback: { sessionKey: 'agent:other-seat:main', channel: 'mattermost' },
      },
    },
  });
  await assert.rejects(
    requests.create('brightwire', mismatched, spoke),
    (err) => err.status === 400 && /sessionKey/.test(err.message),
  );

  const off = build();
  const raw = `ghp_${'B'.repeat(36)}`;
  const unchanged = await off.requests.create(
    'brightwire',
    validateRequestInput({
      kind: 'support',
      summary: 'flag off keeps the body',
      payload: { blocker: { error: raw } },
    }),
    spoke,
  );
  assert.equal(unchanged.payload.blocker.fingerprint, undefined);
  assert.match(unchanged.payload.blocker.error, /\[redacted:github-token\]/);
  assert.equal(JSON.stringify(unchanged).includes(raw), false);
  assert.equal(
    off.directives.created.filter((d) => String(d.params?.message || '').includes('Class:')).length,
    0,
    'the loop flag off does not issue a blocker wake',
  );
  assert.equal(
    off.directives.created.some(
      (d) => d.ticket === unchanged.id && d.params?.agent === 'sonya-support',
    ),
    true,
    'the row still wakes triage as an ordinary ticket',
  );
  assert.equal(
    off.audit.events.some((event) => String(event.event).startsWith('blocker.')),
    false,
  );
});

test('blocker resume: a comment wakes once, a repeat does not, the fourth event does not, close resolves, a bad session does not', async () => {
  const { pool, directives, audit, requests } = loopHarness();
  const filed = await requests.create('brightwire', blockerBody(), spoke);
  const resumes = () =>
    directives.created.filter(
      (d) => d.slug === 'brightwire' && String(d.params?.rule || '').startsWith('TICKET_'),
    );
  const first = await requests.addComment(filed.id, sonya, { body: 'fixed the grant' });
  assert.equal(resumes().length, 1);
  const wake = resumes()[0];
  assert.equal(wake.params.rule, 'TICKET_QUESTION');
  assert.equal(wake.params.sessionKey, 'agent:santiago-sales:mattermost:root');
  assert.equal(wake.params.agent, 'santiago-sales');
  assert.equal(wake.params.correlationId, `ticket:${filed.id}:resume:c-${first.comment.id}`);
  assert.match(wake.params.message, /continue the original ask if the verify check passes/);
  assert.match(wake.params.message, /do not file again/);
  assert.equal(wake.params.blockerStatus.line, `Hub request ${filed.id}: fixed the grant.`);
  assert.equal(wake.params.blockerStatus.channel, 'mattermost');
  assert.equal(wake.params.blockerStatus.threadId, 'mmthread0123456789012345');
  assert.ok(
    audit.events.some(
      (event) =>
        event.event === 'blocker.resumed' && event.data.correlationId === wake.params.correlationId,
    ),
  );

  await requests.resumeBlocker(await requests.get(filed.id), {
    eventKey: first.comment.id,
    rule: 'TICKET_QUESTION',
    text: 'fixed the grant',
    actor: 'hub-agent:sonya-support',
  });
  assert.equal(resumes().length, 1, 'the same comment does not wake a second time');

  await requests.addComment(filed.id, sonya, { body: 'still working on the grant' });
  await requests.addComment(filed.id, sonya, { body: 'the pack pull request is open' });
  assert.equal(resumes().length, 3);
  await requests.addComment(filed.id, sonya, { body: 'fourth note stays on the request' });
  assert.equal(resumes().length, 3, 'the fourth event does not wake');
  assert.equal((await requests.listComments(filed.id, sonya)).comments.length, 4);

  const other = await requests.create(
    'brightwire',
    blockerBody({ agent: 'main', need: 'grant main a different read' }),
    spoke,
  );
  const preview = await requests.preview(other.id);
  const closed = await requests.close(
    other.id,
    sonya,
    mcpClose(preview, {
      closeReason: 'completed_elsewhere',
      note: 'merged the pack pull request',
      trackingRef: 'https://github.com/your-org/packs-repo/pull/240',
    }),
  );
  assert.equal(closed.status, 'closed');
  const resolved = directives.created.find((d) => d.params?.rule === 'TICKET_RESOLVED');
  assert.ok(resolved, 'close wakes with TICKET_RESOLVED');
  assert.equal(resolved.params.sessionKey, 'agent:main:mattermost:root');
  assert.match(resolved.params.correlationId, new RegExp(`^ticket:${other.id}:resume:close-\\d+$`));
  assert.match(resolved.params.message, /Closed by Hub Admin, not refused/);
  assert.equal(
    resolved.params.blockerStatus.line,
    `Hub request ${other.id}: merged the pack pull request.`,
  );
  assert.ok(
    audit.events.some(
      (event) => event.event === 'blocker.resumed' && event.data.rule === 'TICKET_RESOLVED',
    ),
  );

  pool.rows.push({
    id: 'bad-session',
    slug: 'brightwire',
    kind: 'support',
    summary: 'bad session key',
    payload: {
      blocker: {
        class: 'tool',
        agent: 'santiago-sales',
        fingerprint: 'brightwire|tool|santiago-sales|bad',
        callback: {
          sessionKey: 'agent:other-seat:main',
          channel: 'mattermost',
          threadId: 'mmthread0123456789012345',
        },
      },
    },
    status: 'open',
    requester: 'tenant:brightwire',
    decidedBy: null,
    decisionNote: null,
    approval: null,
    application: {},
    createdAt: new Date(),
    updatedAt: new Date(),
    appliedAt: null,
    closeReason: null,
    trackingRef: null,
  });
  const before = resumes().length;
  await requests.addComment('bad-session', sonya, {
    body: 'this session persona does not match the agent',
  });
  assert.equal(resumes().length, before, 'a session persona other than agent does not wake');
});

test('blocker caps: eight filings a tenant per UTC day, three a persona, and a later day starts again', async () => {
  let tick = Date.parse('2026-10-26T23:00:00.000Z');
  const now = () => tick++;
  const requests = new Requests({
    pool: new FakeReqPool({ now }),
    audit: new FakeAudit(),
    directives: new FakeDirectives(),
    now,
    blockerLoop: async () => true,
  });
  const file = (agent, need) => requests.create('brightwire', blockerBody({ agent, need }), spoke);
  for (const need of ['alpha read', 'beta read', 'gamma read']) await file('santiago-sales', need);
  for (const need of ['delta read', 'epsilon read', 'zeta read']) await file('main', need);
  await file('billing-bot', 'eta read');
  await file('billing-bot', 'theta read');
  await assert.rejects(
    file('billing-bot', 'iota read'),
    (err) => err.status === 429 && Boolean(err.details.requestId),
  );
  tick = Date.parse('2026-10-27T00:10:00.000Z');
  const nextDay = await file('billing-bot', 'next day read');
  assert.equal(nextDay.status, 'open');
  assert.equal(nextDay.attached, undefined);
});

test('hub agent tracked_elsewhere close accepts a GitHub issue URL while completed_elsewhere requires a PR or request id', async () => {
  const { requests } = build();
  const agent = { kind: 'hub-agent', persona: 'sonya-support', role: 'support' };
  const req1 = await requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'missing platform tool', payload: {} }),
    { kind: 'tenant', slug: 'acme', persona: 'main' },
  );
  const p1 = await requests.preview(req1.id);
  const issueUrl = 'https://github.com/example-org/example-repo/issues/42';
  const closed = await requests.close(req1.id, agent, {
    channel: 'mcp',
    payloadHash: p1.payloadHash,
    updatedAt: p1.updatedAt,
    closeReason: 'tracked_elsewhere',
    note: 'Filed upstream platform capability issue',
    trackingRef: issueUrl,
  });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.trackingRef, issueUrl);

  const req2 = await requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'already fixed elsewhere', payload: {} }),
    { kind: 'tenant', slug: 'acme', persona: 'main' },
  );
  const p2 = await requests.preview(req2.id);
  await assert.rejects(
    requests.close(req2.id, agent, {
      channel: 'mcp',
      payloadHash: p2.payloadHash,
      updatedAt: p2.updatedAt,
      closeReason: 'completed_elsewhere',
      note: 'still open issue is not completed',
      trackingRef: issueUrl,
    }),
    (err) => err.status === 400 && /trackingRef/.test(err.message),
  );
});

test('blocker hub wake includes server-classified Gap line', async () => {
  const { directives, requests } = loopHarness();
  const filed = await requests.create(
    'brightwire',
    blockerBody({
      summary: 'Missing read-only transcript tool. The binary is absent.',
      need: 'missing read-only transcript tool',
    }),
    spoke,
  );
  const wake = directives.created.find((d) => d.slug === 'hub' && d.ticket === filed.id);
  assert.ok(wake, 'blocker create wakes triage');
  assert.match(wake.params.message, /Gap: dispatch read-only-gap/);
  assert.match(wake.params.message, /Follow the Gap line/);
});

test('blocker resume fires on markAppliedByHubAgent, markAppliedByHubAdmin, transition (applied/needs-human), reject, and poll; TICKET_RESOLVED sets blockerDelivery', async () => {
  const acmeSpoke = { kind: 'tenant', slug: 'acme', persona: 'main' };
  const admin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'admin@example.com',
    subject: 'sub-admin',
    scopes: ['requests:approve'],
  };
  const acmeBlocker = (need, agent = 'sales-seat') =>
    validateRequestInput({
      kind: 'support',
      summary: `blocked on ${need}`,
      payload: {
        blocker: {
          class: 'tool',
          agent,
          tenant: 'acme',
          need,
          verify: 'retry the blocked call',
          callback: {
            sessionKey: `agent:${agent}:mattermost:root`,
            channel: 'mattermost',
            threadId: 'mmthread0123456789012345',
          },
        },
      },
    });

  // 1. markAppliedByHubAgent -> TICKET_RESOLVED with blockerDelivery: true
  const h1 = loopHarness();
  const r1 = await h1.requests.create('acme', acmeBlocker('hub agent applied fix'), acmeSpoke);
  const p1 = await h1.requests.preview(r1.id);
  const appliedByAgent = await h1.requests.markAppliedByHubAgent(r1.id, sonya, {
    note: 'Verified fix with verify-turns on spoke acme.',
    payloadHash: p1.payloadHash,
    updatedAt: p1.updatedAt,
  });
  assert.equal(appliedByAgent.status, 'applied');
  const wake1 = h1.directives.created.find(
    (d) => d.slug === 'acme' && d.params?.rule === 'TICKET_RESOLVED',
  );
  assert.ok(wake1, 'markAppliedByHubAgent must emit TICKET_RESOLVED resume');
  assert.equal(wake1.params.blockerDelivery, true, 'TICKET_RESOLVED sets blockerDelivery');

  // 2. markAppliedByHubAdmin -> TICKET_RESOLVED with blockerDelivery: true
  const r2 = await h1.requests.create('acme', acmeBlocker('hub admin applied fix'), acmeSpoke);
  const p2 = await h1.requests.preview(r2.id);
  await h1.requests.markAppliedByHubAdmin(r2.id, admin, {
    channel: 'mcp',
    note: 'Applied manually on spoke acme',
    payloadHash: p2.payloadHash,
    updatedAt: p2.updatedAt,
  });
  const wake2 = h1.directives.created.find(
    (d) => d.slug === 'acme' && d.ticket === r2.id && d.params?.rule === 'TICKET_RESOLVED',
  );
  assert.ok(wake2, 'markAppliedByHubAdmin must emit TICKET_RESOLVED resume');
  assert.equal(wake2.params.blockerDelivery, true);

  // 3. transition -> needs-human (TICKET_QUESTION, no blockerDelivery) and then applied (TICKET_RESOLVED, blockerDelivery)
  const r3 = await h1.requests.create('acme', acmeBlocker('needs human then applied'), acmeSpoke);
  await h1.requests.transition(r3.id, 'needs-human', sonya, 'Requires human security review');
  const wake3q = h1.directives.created.find(
    (d) => d.slug === 'acme' && d.ticket === r3.id && d.params?.rule === 'TICKET_QUESTION',
  );
  assert.ok(wake3q, 'transition to needs-human must emit TICKET_QUESTION resume');
  assert.equal(
    wake3q.params.blockerDelivery,
    undefined,
    'TICKET_QUESTION does not set blockerDelivery',
  );
  await h1.requests.transition(r3.id, 'applied', { kind: 'hub' }, 'Human applied the fix');
  const wake3a = h1.directives.created.find(
    (d) => d.slug === 'acme' && d.ticket === r3.id && d.params?.rule === 'TICKET_RESOLVED',
  );
  assert.ok(wake3a, 'transition to applied must emit TICKET_RESOLVED resume');
  assert.equal(wake3a.params.blockerDelivery, true);

  // 4. reject -> TICKET_RESOLVED with blockerDelivery: true
  const r4 = await h1.requests.create('acme', acmeBlocker('rejected ask', 'ops-seat'), acmeSpoke);
  const p4 = await h1.requests.preview(r4.id);
  await h1.requests.reject(r4.id, admin, {
    channel: 'mcp',
    note: 'Out of policy for this spoke',
    payloadHash: p4.payloadHash,
    updatedAt: p4.updatedAt,
  });
  const wake4 = h1.directives.created.find(
    (d) => d.slug === 'acme' && d.ticket === r4.id && d.params?.rule === 'TICKET_RESOLVED',
  );
  assert.ok(wake4, 'reject must emit TICKET_RESOLVED resume');
  assert.equal(wake4.params.blockerDelivery, true);

  // 5. poll() on merged fleet-pr -> applied emits TICKET_RESOLVED
  let tick = Date.parse('2026-10-26T16:00:00.000Z');
  const now = () => tick++;
  const pool = new FakeReqPool({ now });
  const directives = new FakeDirectives();
  const requests = new Requests({
    pool,
    audit: new FakeAudit(),
    directives,
    github: {
      async pullRequestState() {
        return {
          merged: true,
          state: 'closed',
          mergedAt: '2026-10-26T16:05:00Z',
          mergeCommit: 'abc1234',
        };
      },
    },
    fleet: { repo: 'example-org/example-fleet', base: 'main' },
    now,
    hubSlug: 'hub',
    blockerLoop: async () => true,
  });
  const r5 = await requests.create('acme', acmeBlocker('fleet pr merged'), acmeSpoke);
  const row5 = pool.rows.find((row) => row.id === r5.id);
  row5.status = 'approved';
  row5.application = { mode: 'fleet-pr', pr: { number: 42 } };
  await requests.poll();
  const wake5 = directives.created.find(
    (d) => d.slug === 'acme' && d.ticket === r5.id && d.params?.rule === 'TICKET_RESOLVED',
  );
  assert.ok(wake5, 'poll() merging fleet-pr to applied must emit TICKET_RESOLVED resume');
  assert.equal(wake5.params.blockerDelivery, true);
});

test('issue #2407: no-channel subagent callback resumes internally without blockerDelivery, explicitly addressed callbacks keep blockerDelivery, and resolution replay is deduplicated', async () => {
  const acmeSpoke = { kind: 'tenant', slug: 'acme', persona: 'main' };
  const h = loopHarness();

  const fileWithCallback = (need, callback, agent = 'engineering') =>
    h.requests.create(
      'acme',
      validateRequestInput({
        kind: 'support',
        summary: `blocked on ${need}`,
        payload: {
          blocker: {
            class: 'data',
            agent,
            tenant: 'acme',
            need,
            verify: 'GET /api/tenants/acme/hub-repo/file succeeds',
            callback,
          },
        },
      }),
      acmeSpoke,
    );

  // 1. No-channel subagent callback (channel: 'none') -> TICKET_RESOLVED without blockerDelivery
  const subagentKey = 'agent:engineering:subagent:inv-2407';
  const rNone = await fileWithCallback('hub-repo read path', {
    sessionKey: subagentKey,
    channel: 'none',
  });
  const pNone = await h.requests.preview(rNone.id);
  await h.requests.markAppliedByHubAgent(rNone.id, sonya, {
    note: 'Enabled governed hub-repo read path for engineering.',
    payloadHash: pNone.payloadHash,
    updatedAt: pNone.updatedAt,
  });
  const noneResumes = () =>
    h.directives.created.filter(
      (d) => d.slug === 'acme' && d.ticket === rNone.id && d.params?.rule === 'TICKET_RESOLVED',
    );
  assert.equal(noneResumes().length, 1);
  assert.equal(noneResumes()[0].params.agent, 'engineering');
  assert.equal(noneResumes()[0].params.sessionKey, subagentKey);
  assert.equal(noneResumes()[0].params.blockerStatus.channel, 'none');
  assert.equal(
    noneResumes()[0].params.blockerDelivery,
    undefined,
    'no-channel subagent callback must not request outbound chat delivery',
  );

  // Replay of the same resolution (same eventKey and refreshed eventKey) must be deduplicated
  const latestNone = await h.requests.get(rNone.id);
  const replaySame = await h.requests.resumeBlocker(latestNone, {
    eventKey: String(new Date(latestNone.updatedAt).getTime()),
    rule: 'TICKET_RESOLVED',
    text: 'Enabled governed hub-repo read path for engineering.',
    actor: 'hub-agent:sonya-support',
  });
  assert.deepEqual(replaySame, { woke: false, duplicate: true });
  const replayRefreshed = await h.requests.resumeBlocker(latestNone, {
    eventKey: String(new Date(latestNone.updatedAt).getTime() + 60_000),
    rule: 'TICKET_RESOLVED',
    text: 'Enabled governed hub-repo read path for engineering.',
    actor: 'hub-agent:sonya-support',
  });
  assert.deepEqual(replayRefreshed, { woke: false, duplicate: true });
  assert.equal(
    noneResumes().length,
    1,
    'replaying TICKET_RESOLVED must produce exactly one continuation directive',
  );

  // A timed-out or deferred prior TICKET_RESOLVED must not block an explicit retry with a fresh eventKey
  const hRetry = loopHarness();
  const rRetry = await hRetry.requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'blocked on retryable timeout/deferral',
      payload: {
        blocker: {
          class: 'data',
          agent: 'engineering',
          tenant: 'acme',
          need: 'retry after timeout or deferral',
          verify: 'GET /api/tenants/acme/hub-repo/file succeeds',
          callback: {
            sessionKey: 'agent:engineering:subagent:retry-2407',
            channel: 'none',
          },
        },
      },
    }),
    acmeSpoke,
  );
  const pRetry = await hRetry.requests.preview(rRetry.id);
  await hRetry.requests.markAppliedByHubAgent(rRetry.id, sonya, {
    note: 'Enabled governed hub-repo read path for engineering.',
    payloadHash: pRetry.payloadHash,
    updatedAt: pRetry.updatedAt,
  });
  const retryRow = await hRetry.requests.get(rRetry.id);
  const retryWakes = () =>
    hRetry.directives.created.filter(
      (d) => d.slug === 'acme' && d.ticket === rRetry.id && d.params?.rule === 'TICKET_RESOLVED',
    );
  assert.equal(retryWakes().length, 1);

  // Mark the first attempt timed-out -> fresh eventKey retry is allowed
  retryWakes()[0].status = 'timed-out';
  const afterTimeout = await hRetry.requests.resumeBlocker(retryRow, {
    eventKey: String(new Date(retryRow.updatedAt).getTime() + 1000),
    rule: 'TICKET_RESOLVED',
    text: 'Enabled path.',
    actor: 'hub-agent:sonya-support',
  });
  assert.equal(afterTimeout.woke, true, 'timed-out TICKET_RESOLVED must allow retry');
  assert.equal(retryWakes().length, 2);

  // Mark the second attempt done with result.deferred: true -> fresh eventKey retry is allowed
  retryWakes()[1].status = 'done';
  retryWakes()[1].result = { deferred: true, deliver: false, reason: 'in-flight' };
  const afterDeferred = await hRetry.requests.resumeBlocker(retryRow, {
    eventKey: String(new Date(retryRow.updatedAt).getTime() + 2000),
    rule: 'TICKET_RESOLVED',
    text: 'Enabled path.',
    actor: 'hub-agent:sonya-support',
  });
  assert.equal(afterDeferred.woke, true, 'deferred TICKET_RESOLVED must allow retry');
  assert.equal(retryWakes().length, 3);

  // Mark the third attempt done (non-deferred) -> subsequent replay is deduplicated
  retryWakes()[2].status = 'done';
  retryWakes()[2].result = { deliver: false, status: 'ok' };
  const afterDone = await hRetry.requests.resumeBlocker(retryRow, {
    eventKey: String(new Date(retryRow.updatedAt).getTime() + 3000),
    rule: 'TICKET_RESOLVED',
    text: 'Enabled path.',
    actor: 'hub-agent:sonya-support',
  });
  assert.deepEqual(afterDone, { woke: false, duplicate: true });

  // 2. Omitted channel, cron, webchat, email, unaddressed mattermost, subagent, and heartbeat sessions -> no blockerDelivery
  const nonDeliverableCases = [
    ['omitted channel', 'ops-a', { sessionKey: 'agent:ops-a:subagent:omitted' }],
    ['cron channel', 'ops-a', { sessionKey: 'agent:ops-a:cron:nightly', channel: 'cron' }],
    ['webchat channel', 'ops-a', { sessionKey: 'agent:ops-a:main', channel: 'webchat' }],
    ['email channel', 'ops-b', { sessionKey: 'agent:ops-b:email:1', channel: 'email' }],
    [
      'mattermost without destination',
      'ops-b',
      { sessionKey: 'agent:ops-b:mattermost:root', channel: 'mattermost' },
    ],
    [
      'subagent session claiming mattermost thread',
      'ops-b',
      {
        sessionKey: 'agent:ops-b:subagent:mm-claim',
        channel: 'mattermost',
        threadId: 'mmthread0123456789012345',
      },
    ],
    [
      'heartbeat session claiming mattermost thread',
      'ops-c',
      {
        sessionKey: 'agent:ops-c:heartbeat:tick',
        channel: 'mattermost',
        threadId: 'mmthread0123456789012345',
      },
    ],
  ];
  for (const [label, agent, cb] of nonDeliverableCases) {
    const req = await fileWithCallback(label, cb, agent);
    const prev = await h.requests.preview(req.id);
    await h.requests.markAppliedByHubAgent(req.id, sonya, {
      note: `Resolved ${label}`,
      payloadHash: prev.payloadHash,
      updatedAt: prev.updatedAt,
    });
    const wake = h.directives.created.find(
      (d) => d.slug === 'acme' && d.ticket === req.id && d.params?.rule === 'TICKET_RESOLVED',
    );
    assert.ok(wake, `${label} still resumes internally`);
    assert.equal(wake.params.blockerDelivery, undefined, `${label} must not set blockerDelivery`);
  }

  // 3. Explicitly addressed Mattermost and Teams callbacks keep blockerDelivery: true (fresh harness for daily tenant cap)
  const hAddressed = loopHarness();
  const addressedCases = [
    [
      'mattermost with threadId',
      {
        sessionKey: 'agent:sales-seat:mattermost:root',
        channel: 'mattermost',
        threadId: 'mmthread0123456789012345',
      },
    ],
    [
      'teams with conversationId',
      {
        sessionKey: 'agent:sales-seat:msteams:channel:19:abc@thread.tacv2',
        channel: 'teams',
        conversationId: '19:abc@thread.tacv2',
      },
    ],
  ];
  for (const [label, cb] of addressedCases) {
    const req = await hAddressed.requests.create(
      'acme',
      validateRequestInput({
        kind: 'support',
        summary: `blocked on ${label}`,
        payload: {
          blocker: {
            class: 'data',
            agent: 'sales-seat',
            tenant: 'acme',
            need: label,
            verify: 'retry the blocked call',
            callback: cb,
          },
        },
      }),
      acmeSpoke,
    );
    const prev = await hAddressed.requests.preview(req.id);
    await hAddressed.requests.markAppliedByHubAgent(req.id, sonya, {
      note: `Resolved ${label}`,
      payloadHash: prev.payloadHash,
      updatedAt: prev.updatedAt,
    });
    const wake = hAddressed.directives.created.find(
      (d) => d.slug === 'acme' && d.ticket === req.id && d.params?.rule === 'TICKET_RESOLVED',
    );
    assert.ok(wake, `${label} resumes`);
    assert.equal(wake.params.blockerDelivery, true, `${label} keeps blockerDelivery: true`);
  }
});
