import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ReloadableJson, validatePolicy } from '../config.js';
import { decideGuards } from '../guards.js';
import {
  decidePersona,
  decideProtocol,
  decideToolCall,
  extractCalls,
  PERSONA_RE,
} from '../policy.js';
import type { PolicyDocument } from '../types.js';

const doc: PolicyDocument = {
  servers: {
    planka: {
      upstream: 'http://mcp-planka.platform.svc:8080',
      tools: {
        planka_list_projects: 'read',
        planka_create_card: 'write',
        planka_delete_card: 'destructive',
        planka_untiered: '',
        planka_add_board_member: 'write',
        planka_delete_list: 'destructive',
        planka_delete_label: 'destructive',
        planka_delete_board: 'destructive',
        planka_delete_project: 'destructive',
        planka_archive_board: 'destructive',
      },
    },
    books: {
      upstream: 'http://mcp-books.platform.svc:8080',
      tools: { books_pay: 'financial', books_role: 'identity', books_shell: 'exec' },
    },
  },
  policySets: {
    default: {
      defaultDecision: 'deny',
      tiers: {
        read: { decision: 'allow' },
        write: { decision: 'allow' },
        destructive: { decision: 'require-approval' },
        exec: { decision: 'deny' },
      },
      tools: { deny: ['planka_create_card'] },
    },
    strict: {
      defaultDecision: 'deny',
      tiers: { read: { decision: 'allow' } },
      tools: { allow: ['planka_list_projects'] },
    },
  },
  tenants: {
    alpha: {
      policySet: 'default',
      servers: ['planka', 'books'],
      personas: ['sophia-marketing', 'main'],
    },
    beta: { policySet: 'strict', servers: ['planka'] },
    hub: {
      policySet: 'default',
      servers: ['planka'],
      personas: ['main', 'engineering', 'reviewer'],
    },
  },
};

test('read tier is allowed, destructive requires approval, exec denied', () => {
  assert.equal(decideToolCall(doc, 'alpha', 'planka', 'planka_list_projects').kind, 'allow');
  const d = decideToolCall(doc, 'alpha', 'planka', 'planka_delete_card');
  assert.equal(d.kind, 'approval-required');
  assert.equal(d.tier, 'destructive');
  assert.equal(decideToolCall(doc, 'alpha', 'books', 'books_shell').kind, 'deny');
});

test('financial and identity default to require-approval even when the set omits them', () => {
  assert.equal(decideToolCall(doc, 'alpha', 'books', 'books_pay').kind, 'approval-required');
  assert.equal(decideToolCall(doc, 'alpha', 'books', 'books_role').kind, 'approval-required');
});

test('explicit tool deny beats tier allow; a tool without a tier is never exposed', () => {
  const d = decideToolCall(doc, 'alpha', 'planka', 'planka_create_card');
  assert.equal(d.kind, 'deny');
  assert.match((d as { reason: string }).reason, /denied by policy/);
  const u = decideToolCall(doc, 'alpha', 'planka', 'planka_untiered');
  assert.equal(u.kind, 'deny');
  assert.equal(u.tier, 'untiered');
  assert.equal(decideToolCall(doc, 'alpha', 'planka', 'does_not_exist').kind, 'deny');
});

test('allow list restricts to listed tools; servers not enabled for the tenant are denied', () => {
  assert.equal(decideToolCall(doc, 'beta', 'planka', 'planka_list_projects').kind, 'allow');
  assert.equal(decideToolCall(doc, 'beta', 'planka', 'planka_delete_card').kind, 'deny');
  assert.equal(decideToolCall(doc, 'beta', 'books', 'books_pay').kind, 'deny');
  assert.equal(decideProtocol(doc, 'beta', 'books').kind, 'deny');
  assert.equal(decideProtocol(doc, 'beta', 'planka').kind, 'allow');
});

test('hub planka destructive tools stay approval-gated like every other tenant (Casey 2026-10-08); hub planka writes are allowed', () => {
  for (const tool of [
    'planka_delete_card',
    'planka_delete_list',
    'planka_delete_label',
    'planka_delete_board',
    'planka_delete_project',
    'planka_archive_board',
  ]) {
    const d = decideToolCall(doc, 'hub', 'planka', tool);
    assert.equal(d.kind, 'approval-required', tool);
    assert.equal(d.tier, 'destructive', tool);
  }
  assert.equal(decideToolCall(doc, 'hub', 'planka', 'planka_add_board_member').kind, 'allow');
});

test('unknown tenant or server is denied', () => {
  assert.equal(decideToolCall(doc, 'nobody', 'planka', 'planka_list_projects').kind, 'deny');
  assert.equal(decideToolCall(doc, 'alpha', 'ghost', 'x').kind, 'deny');
  assert.equal(decideProtocol(doc, 'nobody', 'planka').kind, 'deny');
});

test('extractCalls reads method and tool name from single and batch bodies; arguments only for tools/call', () => {
  const single = extractCalls({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'planka_delete_card', arguments: { cardId: 'secret' } },
  });
  assert.deepEqual(single, [
    { id: 7, method: 'tools/call', tool: 'planka_delete_card', arguments: { cardId: 'secret' } },
  ]);
  const batch = extractCalls([
    { id: 1, method: 'initialize' },
    { id: 2, method: 'tools/list' },
    'junk',
  ]);
  assert.deepEqual(
    batch.map((c) => c.method),
    ['initialize', 'tools/list', null],
  );
  const other = extractCalls({
    id: 3,
    method: 'prompts/get',
    params: { name: 'p', arguments: { x: 'secret' } },
  });
  assert.deepEqual(other, [{ id: 3, method: 'prompts/get', tool: null }]);
  assert.ok(!JSON.stringify(batch).includes('secret') && !JSON.stringify(other).includes('secret'));
  assert.ok(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    !('arguments' in extractCalls({ id: 4, method: 'tools/call', params: { name: 't' } })[0]!),
    'no arguments key when the call sent none',
  );
});

test('decidePersona: only personas listed on the tenant pass; tenants without a list refuse every persona; no persona is fine', () => {
  assert.deepEqual(decidePersona(doc, 'alpha', 'sophia-marketing'), {
    ok: true,
    persona: 'sophia-marketing',
  });
  assert.deepEqual(decidePersona(doc, 'alpha', 'Sophia-Marketing'), {
    ok: true,
    persona: 'sophia-marketing',
  });
  assert.equal(decidePersona(doc, 'alpha', 'mallory').ok, false);
  assert.equal(decidePersona(doc, 'beta', 'main').ok, false);
  assert.equal(decidePersona(doc, 'nobody', 'main').ok, false);
  assert.deepEqual(decidePersona(doc, 'beta', undefined), { ok: true, persona: null });
  assert.equal(decidePersona(doc, 'alpha', 'bad persona').ok, false);
  assert.equal(decidePersona(doc, 'alpha', ['a', 'b'] as unknown as string).ok, false);
  assert.ok(
    PERSONA_RE.test('francisco-finance') &&
      !PERSONA_RE.test('-x') &&
      !PERSONA_RE.test('a'.repeat(50)),
  );
  assert.deepEqual(decidePersona(doc, 'alpha', 'marketing', ['marketing']), {
    ok: true,
    persona: 'marketing',
  });
  assert.equal(
    decidePersona(doc, 'beta', 'marketing', ['marketing']).ok,
    true,
    'a runtime specialist is allowed on a tenant with no fleet personas',
  );
  assert.equal(decidePersona(doc, 'alpha', 'mallory', ['marketing']).ok, false);
  assert.equal(
    decidePersona(doc, 'alpha', 'not a seat', ['not a seat']).ok,
    false,
    'an extra id still has to be a persona id',
  );
});

test("one policy set with guards this gateway cannot read: the document still loads, other tenants' new restrictions apply, that set's tenants fail closed", () => {
  // Fleet pins the chart and the gateway image separately: a newer chart may render a guard type
  // this image does not know, in the same sync that adds a deny for another tenant.
  const raw = JSON.parse(JSON.stringify(doc));
  raw.servers.planka.effects = { planka_create_card: { recipients: ['assignee'] } };
  raw.policySets.newer = {
    defaultDecision: 'deny',
    tiers: { read: { decision: 'allow' }, write: { decision: 'allow' } },
    guards: { mode: 'shadow', rules: [{ id: 'r', type: 'recipients-in-tenant-regions' }] },
  };
  raw.policySets.strict.tools.allow = [];
  raw.policySets.strict.tools.deny = ['planka_list_projects'];
  raw.tenants.gamma = { policySet: 'newer', servers: ['planka'], orgDomains: ['acme.test'] };
  const problems: string[] = [];
  const v = validatePolicy(raw, (p) => problems.push(p));
  assert.equal(problems.length, 1);
  assert.match(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    problems[0]!,
    /policy set 'newer' has a guard rule without an id or with a type this gateway does not know/,
  );
  assert.equal(
    decideToolCall(v, 'beta', 'planka', 'planka_list_projects').kind,
    'deny',
    "beta's new deny took effect",
  );
  assert.equal(decideToolCall(v, 'alpha', 'planka', 'planka_list_projects').kind, 'allow');
  assert.equal(
    decideToolCall(v, 'gamma', 'planka', 'planka_create_card').kind,
    'allow',
    'tool policy still decides first',
  );
  assert.equal(
    decideGuards(v, 'gamma', 'planka', [{ id: 1, tool: 'planka_create_card', arguments: {} }], 0)
      .denial?.rule.id,
    'guard-configuration',
  );
  assert.deepEqual(
    decideGuards(v, 'gamma', 'planka', [{ id: 1, tool: 'planka_list_projects', arguments: {} }], 0)
      .facts,
    [],
    'no effects, not refused',
  );
  assert.deepEqual(
    decideGuards(v, 'alpha', 'planka', [{ id: 1, tool: 'planka_create_card', arguments: {} }], 0)
      .facts,
    [],
    "alpha's set has no guards",
  );
});

const deletes = ['invoice', 'bill', 'contact', 'account', 'category', 'transaction', 'payment'].map(
  (name) => `akaunting_delete_${name}`,
);
function overridePolicy(): PolicyDocument {
  const policy = structuredClone(doc);
  policy.servers.akaunting = {
    upstream: 'http://unused.test',
    tools: Object.fromEntries(deletes.map((tool) => [tool, 'destructive'])),
  };
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  policy.tenants.alpha!.servers!.push('akaunting');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  policy.tenants.alpha!.personas!.push('accounting');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  policy.policySets.default!.personaOverrides = {
    accounting: {
      tiers: { destructive: { decision: 'allow', audit: true, servers: ['akaunting'] } },
    },
  };
  return validatePolicy(policy);
}

test('accounting override covers all seven deletes, only its server/persona and policy set', () => {
  const policy = overridePolicy();
  for (const tool of deletes) {
    assert.deepEqual(decideToolCall(policy, 'alpha', 'akaunting', tool, 'accounting'), {
      kind: 'allow',
      tier: 'destructive',
      audit: true,
      override: { persona: 'accounting', tier: 'destructive', servers: ['akaunting'] },
    });
    for (const persona of ['main', 'sophia-marketing', null, undefined]) {
      assert.deepEqual(
        decideToolCall(policy, 'alpha', 'akaunting', tool, persona),
        decideToolCall(doc, 'alpha', 'planka', 'planka_delete_card'),
      );
    }
  }
  assert.equal(decidePersona(policy, 'alpha', 'unknown').ok, false);
  assert.equal(
    decideToolCall(policy, 'alpha', 'planka', 'planka_delete_card', 'accounting').kind,
    'approval-required',
  );
  assert.equal(decideToolCall(policy, 'alpha', 'akaunting', 'unknown', 'accounting').kind, 'deny');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(decideToolCall(policy, 'beta', 'akaunting', deletes[0]!, 'accounting').kind, 'deny');
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    decideToolCall(policy, 'missing', 'akaunting', deletes[0]!, 'accounting').kind,
    'deny',
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  policy.policySets.default!.tools = { deny: [deletes[0]!] };
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    decideToolCall(policy, 'alpha', 'akaunting', deletes[0]!, 'accounting').kind,
    'deny',
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  policy.policySets.default!.tools = { allow: ['planka_list_projects'] };
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    decideToolCall(policy, 'alpha', 'akaunting', deletes[0]!, 'accounting').kind,
    'deny',
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  delete policy.policySets.default!.personaOverrides;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  policy.policySets.default!.tools = {};
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    decideToolCall(policy, 'alpha', 'akaunting', deletes[0]!, 'accounting').kind,
    'approval-required',
  );
});

test('malformed persona overrides reject the document without widening scope', () => {
  const rule = { decision: 'allow', audit: true, servers: ['akaunting'] };
  const overrides: unknown[] = [
    null,
    [],
    { 'Bad ID': { tiers: {} } },
    { accounting: {} },
    { accounting: { tiers: null } },
    { accounting: { tiers: {}, unknown: true } },
    { accounting: { tiers: { unknown: rule } } },
    ...[
      { servers: [] },
      { servers: ['unknown'] },
      { servers: ['toString'] },
      { servers: 'akaunting' },
      { decision: 'yes' },
      { decision: undefined },
      { audit: 'true' },
      { audit: null },
      { unknown: true },
      { servers: undefined },
    ].map((patch) => ({ accounting: { tiers: { destructive: { ...rule, ...patch } } } })),
  ];
  for (const override of overrides) {
    const policy = overridePolicy();
    (policy.policySets.default as Record<string, unknown>).personaOverrides = override;
    assert.throws(() => validatePolicy(policy), /invalid personaOverrides/);
  }
});

test('malformed override reload retains the previous good document; cold load refuses it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-policy-'));
  const file = join(dir, 'policy.json');
  try {
    writeFileSync(file, JSON.stringify(overridePolicy()));
    const loader = new ReloadableJson(file, validatePolicy, 0);
    const closed = new ReloadableJson(file, validatePolicy, 0, Date.now, true);
    assert.ok(closed.get());
    const good = loader.get();
    assert.ok(good);
    const bad = overridePolicy();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    bad.policySets.default!.personaOverrides!.accounting!.tiers!.destructive!.servers = [];
    writeFileSync(file, JSON.stringify(bad));
    assert.equal(loader.get(), good);
    assert.equal(closed.get(), null, 'production failClosed mode refuses a malformed reload');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(loader.error!, /invalid personaOverrides/);
    assert.equal(new ReloadableJson(file, validatePolicy).get(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reload sees a rewrite that keeps the same mtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-policy-mtime-'));
  const file = join(dir, 'policy.json');
  const stamp = new Date('2026-01-01T00:00:00.000Z');
  const writeSameMtime = (body: string) => {
    writeFileSync(file, body);
    utimesSync(file, stamp, stamp);
  };
  try {
    writeSameMtime(JSON.stringify(overridePolicy()));
    const loader = new ReloadableJson(file, validatePolicy, 0);
    const closed = new ReloadableJson(file, validatePolicy, 0, Date.now, true);
    const first = loader.get();
    assert.ok(first);
    assert.ok(closed.get());
    const firstMtime = statSync(file).mtimeMs;

    const next = overridePolicy();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    next.policySets.default!.personaOverrides!.accounting!.tiers!.destructive!.decision = 'deny';
    writeSameMtime(JSON.stringify(next));
    assert.equal(statSync(file).mtimeMs, firstMtime);
    const reloaded = loader.get();
    assert.ok(reloaded);
    assert.notEqual(reloaded, first);
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      reloaded.policySets.default!.personaOverrides!.accounting!.tiers!.destructive!.decision,
      'deny',
    );

    writeSameMtime('{');
    assert.equal(statSync(file).mtimeMs, firstMtime);
    assert.equal(
      closed.get(),
      null,
      'failClosed mode refuses invalid JSON that shares the previous mtime',
    );

    writeSameMtime(JSON.stringify(overridePolicy()));
    assert.equal(statSync(file).mtimeMs, firstMtime);
    assert.ok(closed.get(), 'failClosed mode recovers after a same-mtime repair');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('override decisions are tier replacements, never unscoped grants', () => {
  const policy = overridePolicy();
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const rule = policy.policySets.default!.personaOverrides!.accounting!.tiers!.destructive!;
  for (const [decision, kind] of [
    ['deny', 'deny'],
    ['require-approval', 'approval-required'],
  ] as const) {
    rule.decision = decision;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const result = decideToolCall(policy, 'alpha', 'akaunting', deletes[0]!, 'accounting');
    assert.equal(result.kind, kind);
    assert.equal(result.override?.persona, 'accounting');
  }
  rule.decision = 'allow';
  rule.audit = false;
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    decideToolCall(policy, 'alpha', 'akaunting', deletes[0]!, 'accounting').audit,
    undefined,
  );
  for (const servers of [[], undefined]) {
    // Defense in depth even for an in-memory caller that bypasses validatePolicy.
    Object.assign(rule, { servers });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const result = decideToolCall(policy, 'alpha', 'akaunting', deletes[0]!, 'accounting');
    assert.equal(result.kind, 'approval-required');
    assert.equal(result.override, undefined);
  }
});

test('extended personaOverrides: servers, tools.deny, tools.allow, wildcards, and combined tiers', () => {
  const policy = structuredClone(doc);
  policy.servers.github = {
    upstream: 'http://mcp-github.platform.svc:8080',
    tools: {
      github_status: 'read',
      github_list_issues: 'read',
      github_create_comment: 'write',
      github_delete_comment: 'destructive',
    },
  };
  policy.tenants.alpha = {
    policySet: 'default',
    servers: ['planka', 'books', 'github'],
    personas: ['main', 'reader', 'triager', 'focused', 'wildcard-denied'],
  };
  policy.policySets.default = {
    defaultDecision: 'deny',
    tiers: {
      read: { decision: 'allow' },
      write: { decision: 'allow' },
      destructive: { decision: 'require-approval' },
      exec: { decision: 'deny' },
    },
    personaOverrides: {
      reader: {
        servers: ['github'],
        tools: { allow: ['github_status', 'github_list_issues'] },
      },
      triager: {
        tools: { deny: ['github_delete_comment', 'books/*'] },
        tiers: { destructive: { decision: 'allow', audit: true, servers: ['planka'] } },
      },
      focused: {
        tools: { allow: ['github/*'] },
      },
      'wildcard-denied': {
        tools: { deny: ['github/*'] },
      },
    },
  };
  const valid = validatePolicy(policy);

  // reader: servers=['github'] denies planka/books; tools.allow admits only listed github reads.
  assert.equal(decideToolCall(valid, 'alpha', 'github', 'github_status', 'reader').kind, 'allow');
  assert.equal(
    decideToolCall(valid, 'alpha', 'github', 'github_list_issues', 'reader').kind,
    'allow',
  );
  assert.equal(
    decideToolCall(valid, 'alpha', 'github', 'github_create_comment', 'reader').kind,
    'deny',
  );
  assert.equal(
    decideToolCall(valid, 'alpha', 'planka', 'planka_list_projects', 'reader').kind,
    'deny',
  );

  // triager: tools.deny blocks exact tool and server wildcard, while tier override works on planka.
  assert.equal(
    decideToolCall(valid, 'alpha', 'github', 'github_create_comment', 'triager').kind,
    'allow',
  );
  assert.equal(
    decideToolCall(valid, 'alpha', 'github', 'github_delete_comment', 'triager').kind,
    'deny',
  );
  assert.equal(decideToolCall(valid, 'alpha', 'books', 'books_pay', 'triager').kind, 'deny');
  const plankaDel = decideToolCall(valid, 'alpha', 'planka', 'planka_delete_card', 'triager');
  assert.equal(plankaDel.kind, 'allow');
  assert.equal(plankaDel.audit, true);

  // focused: wildcard allow admits all github tools (still tier-gated) and denies planka.
  assert.equal(
    decideToolCall(valid, 'alpha', 'github', 'github_create_comment', 'focused').kind,
    'allow',
  );
  assert.equal(
    decideToolCall(valid, 'alpha', 'github', 'github_delete_comment', 'focused').kind,
    'approval-required',
  );
  assert.equal(
    decideToolCall(valid, 'alpha', 'planka', 'planka_list_projects', 'focused').kind,
    'deny',
  );

  // wildcard-denied: denies every github tool while leaving planka untouched.
  assert.equal(
    decideToolCall(valid, 'alpha', 'github', 'github_status', 'wildcard-denied').kind,
    'deny',
  );
  assert.equal(
    decideToolCall(valid, 'alpha', 'planka', 'planka_list_projects', 'wildcard-denied').kind,
    'allow',
  );

  // main (no override) is unaffected.
  assert.equal(
    decideToolCall(valid, 'alpha', 'github', 'github_create_comment', 'main').kind,
    'allow',
  );
});

test('validatePolicy validates extended personaOverrides fail-closed', () => {
  const validShapes: unknown[] = [
    { accounting: { servers: ['akaunting'] } },
    { accounting: { tools: { allow: ['akaunting_delete_invoice', 'akaunting/*'] } } },
    { accounting: { tools: { deny: ['akaunting_delete_bill'] } } },
    { accounting: { repoAllowlist: ['example-org/app-one', 'Example-Org/App_2.0'] } },
    { accounting: { repoAllowlist: [] } },
    {
      accounting: {
        servers: ['akaunting'],
        tools: { allow: ['akaunting/*'], deny: ['akaunting_delete_bill'] },
        repoAllowlist: ['example-org/app-one'],
        tiers: { destructive: { decision: 'allow', audit: true, servers: ['akaunting'] } },
      },
    },
  ];
  for (const override of validShapes) {
    const policy = overridePolicy();
    (policy.policySets.default as Record<string, unknown>).personaOverrides = override;
    assert.doesNotThrow(() => validatePolicy(policy), JSON.stringify(override));
  }

  const invalidShapes: unknown[] = [
    { accounting: {} },
    { accounting: { servers: [] } },
    { accounting: { servers: ['unknown-server'] } },
    { accounting: { servers: 'akaunting' } },
    { accounting: { tools: null } },
    { accounting: { tools: { unknown: ['a'] } } },
    { accounting: { tools: { allow: 'akaunting_delete_invoice' } } },
    { accounting: { tools: { allow: ['BAD TOOL NAME'] } } },
    { accounting: { tools: { deny: ['bad:tool'] } } },
    { accounting: { repoAllowlist: 'example-org/app' } },
    { accounting: { repoAllowlist: ['not-a-repo'] } },
    { accounting: { repoAllowlist: ['https://github.com/example-org/app'] } },
    { accounting: { repoAllowlist: ['../secret/repo'] } },
    { accounting: { repoAllowlist: ['example-org/app/extra'] } },
    { accounting: { repoAllowlist: [' example-org/app '] } },
  ];
  for (const override of invalidShapes) {
    const policy = overridePolicy();
    (policy.policySets.default as Record<string, unknown>).personaOverrides = override;
    assert.throws(
      () => validatePolicy(policy),
      /invalid personaOverrides/,
      JSON.stringify(override),
    );
  }
});

test('isToolVisible hides denied/untiered/specialist-blocked tools and keeps allow + approval-required', async () => {
  const { isToolVisible } = await import('../policy.js');
  const policy = overridePolicy();
  assert.equal(isToolVisible(policy, 'alpha', 'planka', 'planka_list_projects', 'main'), true);
  assert.equal(
    isToolVisible(policy, 'alpha', 'planka', 'planka_delete_card', 'main'),
    true,
    'approval-required remains visible unless denied',
  );
  assert.equal(
    isToolVisible(policy, 'alpha', 'planka', 'planka_create_card', 'main'),
    false,
    'explicitly denied tool is hidden',
  );
  assert.equal(
    isToolVisible(policy, 'alpha', 'planka', 'planka_untiered', 'main'),
    false,
    'untiered tool is hidden',
  );
  assert.equal(
    isToolVisible(policy, 'alpha', 'books', 'books_shell', 'main'),
    false,
    'exec-denied tier tool is hidden',
  );

  // Specialist ownership filtering
  const claims = [
    {
      specialistId: 'board-owner',
      domain: 'planka',
      server: 'planka',
      exclusivity: 'exclusive-write' as const,
    },
  ];
  assert.equal(
    isToolVisible(policy, 'alpha', 'planka', 'planka_list_projects', 'main', claims, {
      enforceSpecialists: true,
    }),
    true,
    'read tool stays visible under exclusive-write',
  );
  assert.equal(
    isToolVisible(policy, 'alpha', 'planka', 'planka_delete_card', 'main', claims, {
      enforceSpecialists: true,
    }),
    false,
    'non-read tool hidden from non-owner under exclusive-write',
  );
  assert.equal(
    isToolVisible(policy, 'alpha', 'planka', 'planka_delete_card', 'board-owner', claims, {
      enforceSpecialists: true,
    }),
    true,
    'owner sees non-read tool under exclusive-write',
  );
  assert.equal(
    isToolVisible(policy, 'alpha', 'planka', 'planka_list_projects', 'main', [], {
      enforceSpecialists: true,
      rosterUnavailable: true,
    }),
    false,
    'fails closed when specialist enforcement is active and roster is unavailable',
  );
});

test('engineering and reviewer may close and merge on github and are denied delete; main stays ask', () => {
  const github: PolicyDocument = {
    servers: {
      github: {
        upstream: 'http://mcp-github.platform.svc:8080',
        tools: {
          github_list_repos: 'read',
          github_create_comment: 'write',
          github_delete_comment: 'destructive',
          github_delete_future_tool: 'destructive',
          github_close_issue: 'destructive',
          github_close_pull: 'destructive',
          github_pull_merge: 'destructive',
        },
      },
      planka: {
        upstream: 'http://mcp-planka.platform.svc:8080',
        tools: {
          planka_delete_card: 'destructive',
          planka_archive_board: 'destructive',
        },
      },
      sign: {
        upstream: 'http://mcp-sign.platform.svc:8080',
        tools: { sign_void_envelope: 'destructive' },
      },
    },
    policySets: {
      default: {
        defaultDecision: 'deny',
        tiers: {
          read: { decision: 'allow' },
          write: { decision: 'allow' },
          destructive: { decision: 'require-approval' },
        },
      },
    },
    tenants: {
      example: {
        policySet: 'default',
        servers: ['github', 'planka', 'sign'],
        personas: ['main', 'engineering', 'reviewer'],
      },
    },
  };
  for (const persona of ['engineering', 'reviewer'] as const) {
    assert.equal(
      decideToolCall(github, 'example', 'github', 'github_delete_comment', persona).kind,
      'deny',
      persona,
    );
    assert.equal(
      decideToolCall(github, 'example', 'github', 'github_delete_future_tool', persona).kind,
      'deny',
      persona,
    );
    for (const tool of ['github_close_issue', 'github_close_pull', 'github_pull_merge']) {
      assert.equal(decideToolCall(github, 'example', 'github', tool, persona).kind, 'allow', tool);
    }
    for (const [server, tool] of [
      ['planka', 'planka_delete_card'],
      ['planka', 'planka_archive_board'],
      ['sign', 'sign_void_envelope'],
    ] as const) {
      assert.equal(
        decideToolCall(github, 'example', server, tool, persona).kind,
        'approval-required',
        `${persona} ${tool}`,
      );
    }
    assert.equal(
      decideToolCall(github, 'example', 'github', 'github_list_repos', persona).kind,
      'allow',
    );
  }
  for (const tool of [
    'github_delete_comment',
    'github_close_issue',
    'github_close_pull',
    'github_pull_merge',
  ]) {
    assert.equal(
      decideToolCall(github, 'example', 'github', tool, 'main').kind,
      'approval-required',
      tool,
    );
  }
  const denied = structuredClone(github);
  denied.policySets.default = {
    ...denied.policySets.default,
    personaOverrides: {
      engineering: { tools: { deny: ['github_close_issue', 'github/*'] } },
    },
  };
  assert.equal(
    decideToolCall(denied, 'example', 'github', 'github_close_issue', 'engineering').kind,
    'deny',
  );
  assert.equal(
    decideToolCall(denied, 'example', 'github', 'github_pull_merge', 'engineering').kind,
    'deny',
  );

  const tenantDeny = structuredClone(github);
  tenantDeny.policySets.default = {
    ...tenantDeny.policySets.default,
    tiers: {
      read: { decision: 'allow' },
      write: { decision: 'allow' },
      destructive: { decision: 'deny' },
    },
  };
  for (const tool of ['github_close_issue', 'github_close_pull', 'github_pull_merge']) {
    assert.equal(
      decideToolCall(tenantDeny, 'example', 'github', tool, 'engineering').kind,
      'deny',
      `tenant tier ${tool}`,
    );
  }

  const personaTier = structuredClone(github);
  personaTier.policySets.default = {
    ...personaTier.policySets.default,
    personaOverrides: {
      reviewer: {
        tiers: { destructive: { decision: 'deny', servers: ['github'] } },
      },
    },
  };
  assert.equal(
    decideToolCall(personaTier, 'example', 'github', 'github_pull_merge', 'reviewer').kind,
    'deny',
  );
  assert.equal(
    decideToolCall(personaTier, 'example', 'github', 'github_close_issue', 'engineering').kind,
    'allow',
  );

  const other = structuredClone(github);
  other.policySets.closed = {
    defaultDecision: 'deny',
    tiers: {
      read: { decision: 'allow' },
      write: { decision: 'allow' },
      destructive: { decision: 'deny' },
    },
  };
  other.tenants.other = {
    policySet: 'closed',
    servers: ['github'],
    personas: ['main', 'engineering', 'reviewer'],
  };
  assert.equal(
    decideToolCall(other, 'other', 'github', 'github_pull_merge', 'engineering').kind,
    'deny',
  );
  assert.equal(
    decideToolCall(other, 'example', 'github', 'github_pull_merge', 'engineering').kind,
    'allow',
  );

  const named = structuredClone(github);
  const namedTools = named.servers.github?.tools;
  assert.ok(namedTools);
  namedTools.github_admin_merge = 'destructive';
  namedTools.github_delete_unclassified = 'write';
  assert.equal(
    decideToolCall(named, 'example', 'github', 'github_admin_merge', 'engineering').kind,
    'approval-required',
  );
  assert.equal(
    decideToolCall(named, 'example', 'github', 'github_admin_merge', 'reviewer').kind,
    'approval-required',
  );
  assert.equal(
    decideToolCall(named, 'example', 'github', 'github_delete_unclassified', 'engineering').kind,
    'deny',
  );
  assert.equal(
    decideToolCall(named, 'example', 'github', 'github_delete_unclassified', 'reviewer').kind,
    'deny',
  );
  assert.equal(
    decideToolCall(named, 'example', 'github', 'github_delete_unclassified', 'main').kind,
    'allow',
  );
  assert.equal(
    decideToolCall(named, 'example', 'github', 'github_delete_future_tool', 'engineering').kind,
    'deny',
  );
});

test('prototype keys (constructor, toString, valueOf) are denied as untiered and hidden from isToolVisible even when defaultDecision is allow', async () => {
  const { isToolVisible } = await import('../policy.js');
  const permissive = structuredClone(doc);
  permissive.policySets.default = {
    defaultDecision: 'allow',
    tiers: { read: { decision: 'allow' } },
  };
  for (const protoKey of ['toString', 'constructor', 'valueOf', '__proto__']) {
    const d = decideToolCall(permissive, 'alpha', 'planka', protoKey, 'main');
    assert.equal(d.kind, 'deny', protoKey);
    assert.equal(d.tier, 'untiered', protoKey);
    assert.equal(isToolVisible(permissive, 'alpha', 'planka', protoKey, 'main'), false, protoKey);
  }
});
