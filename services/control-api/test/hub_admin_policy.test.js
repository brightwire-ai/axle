// Hub admin policy (PRD hub-admin-kit F7, F9): schema copies agree, the template validates, readers, cache, refusal
// shapes, and the `Decision needed:` reply check on HubMattermost.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { requireHumanRoute } from '../src/app.js';
import { parseHubAdminPolicyCallers } from '../src/config.js';
import {
  decisionMentionRefusal,
  HUB_ADMIN_POLICY_SCHEMA,
  HubAdminPolicy,
  hubAdminPolicyReader,
  validateHubAdminPolicy,
} from '../src/hub-admin-policy.js';
import { HubMattermost } from '../src/hub-mattermost.js';
import { FakeAudit } from './fakes.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const TEMPLATE = read('../../../fleet-template/policies/hub-admin.yaml');
const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'assistant@example.test',
  subject: 'sub-assistant',
  client: 'mcp-axle',
};

function fakeGithub(text, calls = []) {
  return {
    async getFile(repo, path, ref) {
      calls.push({ repo, path, ref });
      return text == null ? null : { text, sha: 'abc123' };
    },
  };
}

test('schema copies are byte-identical: platform, control-api, fleet template', () => {
  const platform = read('../../../schemas/hub-admin-policy.v1.json');
  assert.equal(read('../src/schemas/hub-admin-policy.v1.json'), platform);
  assert.equal(read('../../../fleet-template/ci/hub-admin-policy.v1.json'), platform);
});

test('the fleet template policy validates', () => {
  assert.deepEqual(validateHubAdminPolicy(parse(TEMPLATE)), []);
});

test('validation: unknown keys, wrong enums, unsupported core mode, missing required', () => {
  const doc = parse(TEMPLATE);
  assert.match(validateHubAdminPolicy({ ...doc, surprise: 1 }).join('\n'), /unknown key surprise/);
  assert.match(
    validateHubAdminPolicy({ ...doc, merge: { core: 'always' } }).join('\n'),
    /merge\.core/,
  );
  assert.match(
    validateHubAdminPolicy({ ...doc, merge: { class_b: 'yolo' } }).join('\n'),
    /merge\.class_b: must be one of/,
  );
  const { handles, ...noHandles } = doc;
  assert.ok(handles);
  assert.match(validateHubAdminPolicy(noHandles).join('\n'), /handles is required/);
  assert.match(
    validateHubAdminPolicy({ ...doc, routines: { caps: { Bad_Name: { usd_per_run: 1 } } } }).join(
      '\n',
    ),
    /Bad_Name \(name\)/,
  );
  assert.match(
    validateHubAdminPolicy({ ...doc, hours: { ...doc.hours, day_start: 300 } }).join('\n'),
    /hours\.day_start: must be string/,
  );
});

test('core accepts both operator merge policy modes', () => {
  for (const core of ['ask', 'auto_when_green']) {
    assert.deepEqual(validateHubAdminPolicy({ ...parse(TEMPLATE), merge: { core } }), []);
  }
});

test('delegation routes accept an explicit fallback model and reject malformed values', () => {
  const doc = parse(TEMPLATE);
  const route = {
    work: 'planning_review_architecture',
    harness: 'codex_cli',
    model: 'gpt-6-astra',
    fallback: 'claude_code_cli',
    fallback_model: 'claude-opus-5-5',
  };
  assert.deepEqual(validateHubAdminPolicy({ ...doc, delegation: { routes: [route] } }), []);
  for (const fallback_model of ['', true, 'x'.repeat(81)]) {
    assert.match(
      validateHubAdminPolicy({
        ...doc,
        delegation: { routes: [{ ...route, fallback_model }] },
      }).join('\n'),
      /fallback_model/,
    );
  }
});

test('readers: hub token, hub-realm hub-admin, chart callers; hub agents and spoke principals refused', () => {
  const callers = [{ kind: 'service-account', clientId: 'axle-responder-claude-code' }];
  assert.equal(hubAdminPolicyReader({ kind: 'hub' }, callers), true);
  assert.equal(hubAdminPolicyReader(admin, callers), true);
  assert.equal(hubAdminPolicyReader({ ...admin, binding: 'tenant:acme' }, callers), false);
  assert.equal(
    hubAdminPolicyReader({ kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' }, callers),
    false,
  );
  assert.equal(
    hubAdminPolicyReader({ kind: 'hub-agent', persona: 'main', role: 'admin' }, callers),
    false,
  );
  assert.equal(
    hubAdminPolicyReader(
      { kind: 'service-account', client: 'axle-responder-claude-code' },
      callers,
    ),
    true,
  );
  assert.equal(hubAdminPolicyReader({ kind: 'service-account', client: 'other' }, callers), false);
  assert.equal(
    hubAdminPolicyReader({ kind: 'hub-agent', persona: 'hub-admin-assistant' }, [
      { kind: 'hub-agent', persona: 'hub-admin-assistant' },
    ]),
    true,
  );
});

test('human route gate: hub-realm hub-admin only', () => {
  assert.doesNotThrow(() => requireHumanRoute(admin, 'GET', '/api/hub/admin-policy'));
  assert.throws(
    () => requireHumanRoute({ ...admin, role: 'operator' }, 'GET', '/api/hub/admin-policy'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => requireHumanRoute({ ...admin, binding: 'tenant:acme' }, 'GET', '/api/hub/admin-policy'),
    (e) => e.status === 403,
  );
});

test('HUB_ADMIN_POLICY_CALLERS parsing', () => {
  assert.deepEqual(parseHubAdminPolicyCallers(''), []);
  assert.deepEqual(
    parseHubAdminPolicyCallers('[{"kind":"service-account","clientId":"axle-responder-cursor"}]'),
    [{ kind: 'service-account', clientId: 'axle-responder-cursor' }],
  );
  assert.throws(
    () => parseHubAdminPolicyCallers('[{"kind":"human","role":"hub-admin"}]'),
    /HUB_ADMIN_POLICY_CALLERS\[0\]/,
  );
  assert.throws(() => parseHubAdminPolicyCallers('{}'), /JSON array/);
});

test('off: 503 and no fetch; the reply check passes everything', async () => {
  const calls = [];
  const p = new HubAdminPolicy({
    github: fakeGithub(TEMPLATE, calls),
    config: { enabled: false, repo: 'org/fleet' },
  });
  await assert.rejects(p.get(admin), (e) => e.status === 503);
  assert.equal(await p.checkMessage('Decision needed: anything'), '');
  assert.equal(calls.length, 0);
});

test('on: returns the policy with sha, caches 60 s, audits the read', async () => {
  const calls = [];
  let now = 1_000_000;
  const audit = new FakeAudit();
  const p = new HubAdminPolicy({
    github: fakeGithub(TEMPLATE, calls),
    config: { enabled: true, repo: 'org/fleet' },
    audit,
    now: () => now,
  });
  const out = await p.get(admin);
  assert.equal(out.schema, 'hub-admin-policy.v1');
  assert.equal(out.sha, 'abc123');
  assert.equal(out.path, 'policies/hub-admin.yaml');
  assert.equal(out.policy.hub.slug, 'hub');
  await p.get(admin);
  assert.equal(calls.length, 1, 'cached');
  now += 61_000;
  await p.get(admin);
  assert.equal(calls.length, 2, 'refetched after 60 s');
  assert.deepEqual(calls[0], { repo: 'org/fleet', path: 'policies/hub-admin.yaml', ref: 'main' });
  assert.ok(audit.events.some((e) => e.event === 'hub-admin-policy.read'));
  await assert.rejects(p.get({ kind: 'hub-agent', persona: 'main' }), (e) => e.status === 403);
});

test('missing or invalid file: 422 with the errors; the reply check fails open', async () => {
  const missing = new HubAdminPolicy({
    github: fakeGithub(null),
    config: { enabled: true, repo: 'org/fleet' },
  });
  await assert.rejects(
    missing.get(admin),
    (e) => e.status === 422 && /not on main/.test(e.details.errors[0]),
  );
  assert.equal(await missing.checkMessage('Decision needed: x'), '');
  const invalid = new HubAdminPolicy({
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    github: fakeGithub(TEMPLATE + 'surprise: 1\n'),
    config: { enabled: true, repo: 'org/fleet' },
  });
  await assert.rejects(
    invalid.get(admin),
    (e) => e.status === 422 && e.details.errors.some((m) => /surprise/.test(m)),
  );
  const broken = new HubAdminPolicy({
    github: {
      async getFile() {
        throw new Error('boom');
      },
    },
    config: { enabled: true, repo: 'org/fleet' },
  });
  await assert.rejects(broken.get(admin), (e) => e.status === 502);
  assert.equal(await broken.checkMessage('Decision needed: x'), '');
});

test('decision mention: prefix without the handle is refused with the handle in the text', () => {
  const policy = parse(TEMPLATE);
  assert.match(decisionMentionRefusal('Decision needed: merge #12?', policy), /add @hub-admin/);
  assert.equal(decisionMentionRefusal('Decision needed: merge #12? @hub-admin', policy), '');
  assert.equal(decisionMentionRefusal('Decision needed: (@Hub-Admin) merge?', policy), '');
  assert.match(
    decisionMentionRefusal('Decision needed: @hub-admins merge?', policy),
    /add @hub-admin/,
    'a longer handle is not the handle',
  );
  assert.equal(decisionMentionRefusal('Not a decision. Decision needed: later', policy), '');
  assert.equal(decisionMentionRefusal('anything', null), '');
  assert.match(
    decisionMentionRefusal('Ask: x', { ...policy, decision_mention: { prefix: 'Ask:' } }),
    /starts with "Ask:"/,
  );
});

test('HubMattermost refuses a Decision needed: reply without the handle before any Mattermost call', async () => {
  let fetched = 0;
  const audit = new FakeAudit();
  const guard = {
    async checkMessage(m) {
      return decisionMentionRefusal(m, parse(TEMPLATE));
    },
  };
  const mm = new HubMattermost({
    config: {
      enabled: true,
      allowWrites: true,
      humanWrites: true,
      url: 'https://chat.example.test',
      team: 'hub',
      assistantToken: 'pat-x',
    },
    audit,
    fetchImpl: async () => {
      fetched += 1;
      throw new Error('no network in this test');
    },
    decisionGuard: guard,
  });
  await assert.rejects(
    mm.call(admin, {
      name: 'mattermost_reply',
      arguments: { postId: 'abcdefghijklmnopqrstuvwxyz', message: 'Decision needed: ship it?' },
    }),
    (e) => e.status === 400 && /@hub-admin/.test(e.message),
  );
  assert.equal(fetched, 0);
  assert.ok(
    audit.events.some(
      (e) =>
        e.data?.outcome === 'denied' ||
        e.outcome === 'denied' ||
        JSON.stringify(e).includes('denied'),
    ),
  );
});

test('DISPATCH deadline policy validates a positive integer bounded to one year', () => {
  const doc = parse(TEMPLATE);
  for (const report_by_minutes of [1, 90, 525600])
    assert.deepEqual(
      validateHubAdminPolicy({ ...doc, delegation: { ...doc.delegation, report_by_minutes } }),
      [],
    );
  for (const report_by_minutes of [0, -1, 1.5, 525601, '90'])
    assert.ok(
      validateHubAdminPolicy({ ...doc, delegation: { ...doc.delegation, report_by_minutes } })
        .length,
    );
});

test('driver excluded scope terms are optional, literal nonempty unique policy strings', () => {
  const doc = parse(TEMPLATE);
  const withTerms = (terms) => ({
    ...doc,
    routines: {
      overrides: { 'project-driver': { schedule: '*/15 * * * *', excluded_scope_terms: terms } },
    },
  });
  assert.deepEqual(validateHubAdminPolicy(withTerms(['EC', 'Other external scope'])), []);
  for (const terms of [[''], ['EC', 'EC'], [42], 'EC'])
    assert.ok(validateHubAdminPolicy(withTerms(terms)).length);
});

test('project-driver assistant wake cap is an optional integer from 0 through 96', () => {
  const doc = parse(TEMPLATE);
  const withCap = (assistant_wakes_per_day) => ({
    ...doc,
    routines: {
      overrides: { 'project-driver': { schedule: '*/15 * * * *', assistant_wakes_per_day } },
    },
  });
  for (const cap of [0, 12, 96]) assert.deepEqual(validateHubAdminPolicy(withCap(cap)), []);
  for (const cap of [-1, 97, 1.5, '12']) assert.ok(validateHubAdminPolicy(withCap(cap)).length);
});

// Shape of a fleet policies/hub-admin.yaml rice: block, plus optional scope for hub Planka tickets.
const FLEET_RICE = `
rice:
  enabled: true
  scope:
    pull_requests:
      repos: [your-org/fleet-repo, brightwire-ai/axle]
    issues: false
    planka_tickets:
      board_id: "1871240827385152638"
  alters_merge_policy: false
  note: >-
    Sets review order only. Does not change merge classes, auto_when_green,
    required checks, human gates (needs-human, Needs Casey), or production publish.
  gates:
    - p0
    - sec
    - ci
    - commitment
  reach:
    unit: hubs_spokes_agents_touched
    period_days: 30
  impact:
    scale: [3, 2, 1, 0.5, 0.25]
  confidence:
    scale: [100, 80, 50]
    below_scale:
      label: "rice:needs-discovery"
      action: send_back_for_discovery
  effort:
    unit: person_days
    basis: remaining_to_land
  strategic:
    gcp-cost: 1.5
    tenant-a-azure: 1.3
    tenant-d-azure: 1.2
    hub-pm: 1.1
    haa-workflow: 1.0
  aging:
    weekly_bump: 0.10
    cap: 0.50
    stale_days: 30
    stale_label: "rice:stale"
  tie_band: 0.20
  human_override: keep_and_note
  rescore:
    weekly: monday
    on_change: true
  planka:
    custom_fields: [Reach, Impact, Confidence, Effort, RICE, Gate, "Scored at"]
    labels: ["rice:gated", "rice:scored", "rice:needs-discovery", "rice:stale"]
    factor_comment: one_line_reason
  github_label_sync: false
`;

function withRice(extra = '') {
  return parse(`${TEMPLATE.trimEnd()}\n${FLEET_RICE}${extra}`);
}

test('rice is optional: a policy without it validates, and rice is not part of merge', () => {
  assert.equal(HUB_ADMIN_POLICY_SCHEMA.required.includes('rice'), false);
  assert.deepEqual(validateHubAdminPolicy(parse(TEMPLATE)), []);
  assert.deepEqual(Object.keys(HUB_ADMIN_POLICY_SCHEMA.properties.merge.properties).sort(), [
    'class_a',
    'class_b',
    'core',
    'superseded_prs',
  ]);
  const doc = parse(TEMPLATE);
  assert.equal(doc.rice, undefined);
  assert.deepEqual(
    validateHubAdminPolicy({
      ...doc,
      merge: {
        class_a: 'auto_when_green',
        class_b: 'auto_when_green',
        core: 'auto_when_green',
        superseded_prs: 'close',
      },
    }),
    [],
  );
});

test('the fleet rice block validates and does not change merge modes', () => {
  const doc = withRice();
  assert.deepEqual(validateHubAdminPolicy(doc), []);
  assert.equal(doc.rice.alters_merge_policy, false);
  assert.deepEqual(doc.rice.scope.pull_requests.repos, [
    'your-org/fleet-repo',
    'brightwire-ai/axle',
  ]);
  assert.equal(doc.rice.scope.issues, false);
  assert.deepEqual(doc.rice.scope.planka_tickets, { board_id: '1871240827385152638' });
  assert.deepEqual(doc.rice.gates, ['p0', 'sec', 'ci', 'commitment']);
  assert.deepEqual(doc.rice.impact.scale, [3, 2, 1, 0.5, 0.25]);
  assert.deepEqual(doc.rice.confidence.scale, [100, 80, 50]);
  assert.equal(doc.rice.aging.stale_days, 30);
  assert.equal(doc.rice.tie_band, 0.2);
  assert.deepEqual(doc.rice.strategic, {
    'gcp-cost': 1.5,
    'tenant-a-azure': 1.3,
    'tenant-d-azure': 1.2,
    'hub-pm': 1.1,
    'haa-workflow': 1,
  });
  assert.deepEqual(doc.rice.planka.custom_fields, [
    'Reach',
    'Impact',
    'Confidence',
    'Effort',
    'RICE',
    'Gate',
    'Scored at',
  ]);
  assert.deepEqual(doc.rice.planka.labels, [
    'rice:gated',
    'rice:scored',
    'rice:needs-discovery',
    'rice:stale',
  ]);
  assert.equal(doc.rice.github_label_sync, false);
  assert.deepEqual(doc.merge, parse(TEMPLATE).merge);
  const ordered = {
    ...doc,
    merge: {
      class_a: 'auto_when_green',
      class_b: 'auto_when_green',
      core: 'auto_when_green',
      superseded_prs: 'close',
    },
  };
  assert.deepEqual(validateHubAdminPolicy(ordered), []);
  assert.match(
    validateHubAdminPolicy({ ...ordered, merge: { ...ordered.merge, core: 'always' } }).join('\n'),
    /merge\.core/,
  );
});

test('rice scope covers fleet and axle pull requests and hub Planka tickets', () => {
  const base = withRice();
  const pull_requests = { repos: ['your-org/fleet-repo', 'brightwire-ai/axle'] };
  for (const planka_tickets of [
    true,
    false,
    ['Review', 'Human Review', 'Triage'],
    { board_id: '1871240827385152638' },
  ]) {
    const doc = {
      ...base,
      rice: { ...base.rice, scope: { pull_requests, issues: false, planka_tickets } },
    };
    assert.deepEqual(validateHubAdminPolicy(doc), [], JSON.stringify(planka_tickets));
  }
});

test('rice rejects a block that would change merge policy or carries a bad score', () => {
  const doc = withRice();
  const errors = (rice) => validateHubAdminPolicy({ ...doc, rice }).join('\n');
  assert.match(errors({ ...doc.rice, alters_merge_policy: true }), /alters_merge_policy/);
  assert.match(
    errors({ ...doc.rice, changes_merge_class: true }),
    /unknown key changes_merge_class/,
  );
  assert.match(errors({}), /enabled is required/);
  assert.match(errors({ ...doc.rice, gates: ['p0', 'merge'] }), /gates/);
  assert.match(errors({ ...doc.rice, impact: { scale: [3, 2, 1, 0.5, 4] } }), /impact\.scale/);
  assert.match(
    errors({ ...doc.rice, confidence: { ...doc.rice.confidence, scale: [100, 80, 20] } }),
    /confidence\.scale/,
  );
  assert.match(errors({ ...doc.rice, strategic: { ...doc.rice.strategic, GCP: 1.5 } }), /GCP/);
  assert.match(
    errors({ ...doc.rice, strategic: { ...doc.rice.strategic, 'gcp-cost': -1 } }),
    /gcp-cost/,
  );
  assert.match(errors({ ...doc.rice, aging: { ...doc.rice.aging, stale_days: 0 } }), /stale_days/);
  assert.match(errors({ ...doc.rice, aging: { ...doc.rice.aging, cap: 1.5 } }), /aging\.cap/);
  assert.match(errors({ ...doc.rice, tie_band: 1.5 }), /tie_band/);
  assert.match(errors({ ...doc.rice, github_label_sync: 'false' }), /github_label_sync/);
  assert.match(
    errors({ ...doc.rice, scope: { ...doc.rice.scope, surprise: true } }),
    /unknown key surprise/,
  );
  assert.match(
    errors({ ...doc.rice, pilot: { repos: [], pull_requests: true, issues: false } }),
    /unknown key pilot/,
  );
  const scope = (planka_tickets) => ({ ...doc.rice, scope: { ...doc.rice.scope, planka_tickets } });
  for (const planka_tickets of [
    'Review',
    1,
    { boards: ['Review'] },
    { board_id: 'hub' },
    [],
    [''],
    ['Review', 'Review'],
  ]) {
    assert.match(errors(scope(planka_tickets)), /planka_tickets/, JSON.stringify(planka_tickets));
  }
});

test('operator_policy load returns rice and the merge block that was in the file', async () => {
  const text = `${TEMPLATE.trimEnd()}\n${FLEET_RICE}`;
  const p = new HubAdminPolicy({
    github: fakeGithub(text),
    config: { enabled: true, repo: 'org/fleet' },
  });
  const out = await p.get(admin);
  assert.deepEqual(out.policy.rice.scope.pull_requests.repos, [
    'your-org/fleet-repo',
    'brightwire-ai/axle',
  ]);
  assert.equal(out.policy.rice.alters_merge_policy, false);
  assert.deepEqual(out.policy.merge, parse(TEMPLATE).merge);
});

test('AX1: kit-action.v1 schema copies are byte-identical and all kit actions validate without protected server/workflow executors', async () => {
  const { loadKitAssets, validateKitAction } = await import('../src/hub-admin-policy.js');
  const { ASSISTANT_PROTECTED_PATHS, KIT_ACTIONS } = await import('../src/plans-contract.js');

  const platformActionSchema = read('../../../schemas/kit-action.v1.json');
  assert.equal(read('../src/schemas/kit-action.v1.json'), platformActionSchema);

  const kit = loadKitAssets();
  assert.equal(kit.securityFloorVersion, 'v1');
  assert.match(kit.sha, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(kit.securityFloor.assistant_merge.protected_paths, [
    ...ASSISTANT_PROTECTED_PATHS,
  ]);
  for (const id of Object.keys(KIT_ACTIONS)) {
    assert.ok(kit.actions[id], `kit/hub-admin-assistant/actions/${id}/action.yaml must exist`);
    assert.deepEqual(validateKitAction(kit.actions[id]), [], id);
  }
  const badProtected = {
    schema: 'kit-action.v1',
    id: 'bad-iam',
    version: '1.0.0',
    executor: 'server',
    effect: 'Changes IAM role',
    risk: 'high',
    idempotency: 'none',
    params: {},
    rollback: 'Revert IAM',
    protected_effect: true,
  };
  assert.ok(
    validateKitAction(badProtected).some((e) => /protected_effect.*attended/i.test(e)),
    'protected_effect: true must refuse server executor',
  );
});

test('AX1: resolved policy merges kit defaults with overlay, preserves legacy fields, and includes resolvedSha/kit/overlay/stale', async () => {
  const overlayText = `${TEMPLATE.replace(
    '  hub_admin_principal: admin@example.com\n',
    '  hub_admin_principal: admin@example.com\n  hub_admins_group: hub-admins\n',
  ).trimEnd()}
assistant:
  principal_client: axle-admin-example
  harness: claude_code_cli
  runtime_user: _axle-example
actions:
  allow: [aks-rollout-restart, argocd-hard-refresh]
  auto_run: [argocd-hard-refresh]
  cooldown_seconds: 900
  targets:
    aks-rollout-restart:
      namespaces: [axle-hub]
      exclude: [kube-system]
    argocd-hard-refresh:
      apps: [hub]
plans:
  ttl_seconds: 43200
wake:
  per_thread_per_hour: 8
assistant_merge:
  class_a: plan
  class_b: plan_own
  core: never
  protected_paths:
    - "custom-sensitive/**"
release:
  signer: "https://github.com/brightwire-ai/axle/.github/workflows/build-images.yml@refs/heads/main"
  issuer: "https://token.actions.githubusercontent.com"
`;
  const p = new HubAdminPolicy({
    github: fakeGithub(overlayText),
    config: { enabled: true, repo: 'org/fleet' },
  });
  const out = await p.get(admin);
  // Legacy fields unchanged
  assert.equal(out.schema, 'hub-admin-policy.v1');
  assert.equal(out.repo, 'org/fleet');
  assert.equal(out.path, 'policies/hub-admin.yaml');
  assert.equal(out.sha, 'abc123');
  assert.equal(out.policy.hub.slug, 'hub');
  assert.equal(out.policy.identity.hub_admins_group, 'hub-admins');
  // AX1 additive fields
  assert.equal(out.stale, false);
  assert.equal(out.securityFloorVersion, 'v1');
  assert.match(out.resolvedSha, /^sha256:[0-9a-f]{64}$/);
  assert.match(out.kit.sha, /^sha256:[0-9a-f]{64}$/);
  assert.equal(out.overlay.commitSha, 'abc123');
  // Defaults merged with overlay: scalar override, map key-by-key merge, list replace, floor protected_paths unioned
  assert.equal(out.resolved.plans.ttl_seconds, 43200);
  assert.equal(out.resolved.plans.max_open_per_thread, 10);
  assert.equal(out.resolved.wake.per_thread_per_hour, 8);
  assert.equal(out.resolved.wake.per_author_per_hour, 30);
  assert.deepEqual(out.resolved.actions.allow, ['aks-rollout-restart', 'argocd-hard-refresh']);
  assert.ok(out.resolved.assistant_merge.protected_paths.includes('policies/**'));
  assert.ok(out.resolved.assistant_merge.protected_paths.includes('custom-sensitive/**'));
  assert.equal(out.resolved.issues.create, 'auto');
});

test('AX1: security floor refuses TTL > 72h, non-low/non-natural auto_run, protected effects, core merge loosening, and path removal', async () => {
  const { resolveHubAdminPolicy } = await import('../src/hub-admin-policy.js');
  const base = parse(TEMPLATE);

  const overTtl = resolveHubAdminPolicy({ ...base, plans: { ttl: '96h' } });
  assert.ok(
    overTtl.errors.some((e) => /72h|259200|ttl/i.test(e)),
    overTtl.errors.join('\n'),
  );

  const cloudAuto = resolveHubAdminPolicy({
    ...base,
    actions: { allow: ['cloud-power-pause'], auto_run: ['cloud-power-pause'] },
  });
  assert.ok(
    cloudAuto.errors.some((e) => /restricted action class/.test(e)),
    cloudAuto.errors.join('\n'),
  );
  const cloudRoutine = resolveHubAdminPolicy({
    ...base,
    routines: { authority: { 'pr-cleanup': ['cloud-power-resume'] } },
  });
  assert.ok(
    cloudRoutine.errors.some((e) => /restricted action class/.test(e)),
    cloudRoutine.errors.join('\n'),
  );
  const cloudAllow = resolveHubAdminPolicy({
    ...base,
    actions: { allow: ['cloud-power-pause', 'cloud-power-resume'] },
  });
  assert.equal(cloudAllow.errors.length, 0, cloudAllow.errors.join('\n'));

  const mediumAutoRun = resolveHubAdminPolicy({
    ...base,
    actions: {
      allow: ['aks-rollout-restart'],
      auto_run: ['aks-rollout-restart'],
      targets: { 'aks-rollout-restart': { namespaces: ['axle-hub'] } },
    },
  });
  assert.ok(
    mediumAutoRun.errors.some((e) => /auto_run.*aks-rollout-restart.*low|idempotency/i.test(e)),
    mediumAutoRun.errors.join('\n'),
  );

  const noTargetsAutoRun = resolveHubAdminPolicy({
    ...base,
    actions: {
      allow: ['argocd-hard-refresh'],
      auto_run: ['argocd-hard-refresh'],
    },
  });
  assert.ok(
    noTargetsAutoRun.errors.some((e) => /targets/i.test(e)),
    noTargetsAutoRun.errors.join('\n'),
  );

  const protectedAllow = resolveHubAdminPolicy({
    ...base,
    actions: { allow: ['terraform-apply'] },
  });
  assert.ok(
    protectedAllow.errors.some((e) => /protected_effect|terraform-apply/i.test(e)),
    protectedAllow.errors.join('\n'),
  );

  const routineMedAuth = resolveHubAdminPolicy({
    ...base,
    routines: {
      ...base.routines,
      authority: { 'pr-cleanup': ['merge-pr'] },
    },
  });
  assert.ok(
    routineMedAuth.errors.some((e) => /routines\.authority.*merge-pr/i.test(e)),
    routineMedAuth.errors.join('\n'),
  );

  const negatePath = resolveHubAdminPolicy({
    ...base,
    assistant_merge: { protected_paths: ['!policies/**'] },
  });
  assert.ok(
    negatePath.errors.some((e) => /negat|remove|protected_paths/i.test(e)),
    negatePath.errors.join('\n'),
  );
});

test('AX1: invalid policy after good load marks diagnostic read stale:true and blocks plan_record', async () => {
  const { MemoryPlansStore, PlansService } = await import('../src/plans.js');
  let now = 1_000_000;
  let currentYaml = `${TEMPLATE.trimEnd()}
actions:
  allow: [argocd-hard-refresh]
  targets:
    argocd-hard-refresh:
      apps: [hub]
`;
  const github = {
    async getFile() {
      return { text: currentYaml, sha: currentYaml.includes('surprise') ? 'bad999' : 'good111' };
    },
  };
  const policySvc = new HubAdminPolicy({
    github,
    config: { enabled: true, repo: 'org/fleet' },
    now: () => now,
  });

  const good = await policySvc.get(admin);
  assert.equal(good.stale, false);

  // Overlay becomes invalid; cache expires.
  currentYaml = `${TEMPLATE.trimEnd()}\nsurprise: 1\n`;
  now += 61_000;

  // Diagnostic read returns last good copy marked stale: true (grants nothing).
  const diag = await policySvc.get(admin);
  assert.equal(diag.stale, true);
  assert.equal(diag.resolvedSha, good.resolvedSha);
  assert.ok(diag.staleErrors.some((e) => /surprise/.test(e)));
  assert.equal(await policySvc.current(), null);

  // PlansService refuses plan_record while policy is stale/invalid.
  const plansSvc = new PlansService({
    store: new MemoryPlansStore(),
    executors: {
      'argocd-hard-refresh': {
        resolveTarget: async (params) => ({ targets: { app: params.app }, preconditions: {} }),
        execute: async () => ({ ok: true }),
      },
    },
    resolvePolicy: () => policySvc.resolveForPlans(),
    hub: 'example-hub',
    now: () => now,
  });
  await assert.rejects(
    plansSvc.record(admin, {
      actionId: 'argocd-hard-refresh',
      params: { app: 'hub' },
      why: 'Refresh Argo app',
      threadRef: 'thread:mattermost:root1',
    }),
    (e) => e.status === 403 && /stale|invalid|surprise/i.test(e.message),
  );
});

test('global issue and issue-comment rule is reflected accurately across schema, trust model, hub skills, and hub packs (#2354)', () => {
  const canonicalSchema = read('../../../schemas/hub-admin-policy.v1.json');
  assert.equal(
    read('../../../fleet-template/ci/hub-admin-policy.v1.json'),
    canonicalSchema,
    'fleet-template schema copy must match canonical schema',
  );
  assert.equal(
    read('../src/schemas/hub-admin-policy.v1.json'),
    canonicalSchema,
    'control-api schema copy must match canonical schema',
  );

  const schema = JSON.parse(canonicalSchema);
  const issuesDesc = schema.properties?.issues?.description || '';
  assert.match(issuesDesc, /repos_issue_create/);
  assert.match(issuesDesc, /repos_issue_comment/);
  assert.match(issuesDesc, /encouraged/i);
  assert.match(issuesDesc, /without asking human approval/i);
  assert.match(issuesDesc, /repos_comment.*governed separately/i);

  const trustModel = read('../../../kit/hub-admin-assistant/skills/trust-model/SKILL.md');
  assert.match(trustModel, /repos_issue_create/);
  assert.match(trustModel, /repos_issue_comment/);
  assert.match(trustModel, /encouraged/i);
  assert.match(trustModel, /repos_comment.*not governed by `policy\.issues\.create`/i);

  const issueCollab = read('../../../docs/skills/hub-admin/issue-collaboration/SKILL.md');
  assert.match(issueCollab, /without asking human permission/i);
  assert.match(issueCollab, /encouraged/i);
  assert.match(issueCollab, /repos_issue_create/);
  assert.match(issueCollab, /repos_issue_comment/);

  const repoEdits = read('../../../docs/skills/hub-admin/repo-edits/SKILL.md');
  assert.match(repoEdits, /repos_issue_create.*encouraged|encouraged.*repos_issue_create/is);

  for (const rel of [
    '../../../packs/hub/skills/platform-issue/SKILL.md',
    '../../../packs/hub-customer/skills/platform-issue/SKILL.md',
  ]) {
    const skill = read(rel);
    assert.match(skill, /without asking(?: human)? permission/i, rel);
    assert.match(skill, /encouraged/i, rel);
  }

  for (const rel of [
    '../../../packs/hub/defaults/personas/main/AGENTS.md',
    '../../../packs/hub-customer/defaults/personas/main/AGENTS.md',
  ]) {
    const agents = read(rel);
    assert.match(agents, /GitHub issues and issue comments are pre-approved and encouraged/i, rel);
  }

  // Ensure pack manifests preserve gitignored plugin dist sha256 entries.
  const hubPackYaml = read('../../../packs/hub/pack.yaml');
  assert.match(hubPackYaml, /path: plugins\/control-api\/dist\/index\.js/);
  assert.match(hubPackYaml, /path: plugins\/control-api\/dist\/render\.js/);
  const hubCustomerPackYaml = read('../../../packs/hub-customer/pack.yaml');
  assert.match(hubCustomerPackYaml, /path: plugins\/control-api\/dist\/index\.js/);
});
