import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { FIRECRAWL_TOOLS as CONTRACT_TOOLS } from '../src/firecrawl-contract.js';
import { parseYaml } from '../src/miniyaml.js';
import {
  assertSpecialistDecider,
  assertSpecialistReader,
  assertSpecialistWriter,
  classifySpecialist,
  DEPENDENCY_STEWARD_PLANKA_READ_TOOLS,
  DEPENDENCY_STEWARD_RAG_TOOLS,
  DEPENDENCY_STEWARD_REPO_READ_TOOLS,
  FIRECRAWL_TOOLS,
  MemorySpecialistRepo,
  normalizeSpecialist,
  projectEntry,
  readSpokeEntitlement,
  renderIdentity,
  Specialists,
  toolsFor,
  WEBSITE_MODULE_TOOLS,
} from '../src/specialists.js';
import { FakeAudit } from './fakes.js';

const ENT = {
  packSeats: ['main', 'engineering', 'reviewer'],
  backplane: ['engineering', 'reviewer'],
  dataAccess: ['workspace', 'sharepoint'],
  maxPersonas: 8,
  spendCeilingUsd: 50,
  selfServiceSpendUsd: 50,
  documentsProvider: 'sharepoint',
  spokeAdminGroup: true,
  bootstrapMaxChars: 0,
};

const MAIN = { kind: 'tenant', slug: 'acme', persona: 'main' };
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  email: 'ada@acme.test',
  client: 'pulse',
};

function marketing(over = {}) {
  return {
    id: 'marketing',
    name: 'Marketing',
    description: 'Send website and campaign drafts. Do not send legal work.',
    delegate: 'Send campaign drafts and site copy. Do not send contracts.',
    requestedBy: 'Casey',
    instructions:
      'You write and review this spoke website and campaigns. Read the files before you draft.',
    skills: ['site-copy'],
    dataAccess: ['sharepoint'],
    modelTier: 'subscription',
    canSpawn: [],
    ...over,
  };
}

function harness(entitlement = async () => ENT) {
  const repo = new MemorySpecialistRepo();
  const audit = new FakeAudit();
  const directives = {
    created: [],
    async create(slug, body) {
      this.created.push({ slug, body });
      return { id: 'd1' };
    },
  };
  const api = new Specialists({
    repo,
    audit,
    directives,
    entitlement,
    now: () => new Date('2026-10-24T00:00:00.000Z'),
  });
  return { repo, audit, directives, api };
}

test('identity includes the stable carry target marker', () => {
  assert.equal(
    renderIdentity({ id: 'accounting', name: 'Accounting' }),
    '# IDENTITY\n\n- Name: Accounting\n- agentId: `accounting`\n',
  );
});

test('entitlement reads the spoke values: provider, peer-send floor, budgets', () => {
  const text = `
documents:
  provider: sharepoint
gateway:
  agents:
    agentToAgent:
      allow:
        - main
        - engineering
        - reviewer
budgets:
  monthlyUsd: 80
  maxPersonas: 6
`;
  const ent = readSpokeEntitlement(text, {});
  assert.deepEqual(ent.dataAccess, ['workspace', 'sharepoint']);
  assert.deepEqual(ent.packSeats, ['main', 'engineering', 'reviewer']);
  assert.deepEqual(ent.backplane, ['engineering', 'reviewer']);
  assert.equal(ent.spendCeilingUsd, 80);
  assert.equal(ent.maxPersonas, 6);
  const fallback = readSpokeEntitlement('documents:\n  provider: none\n', {});
  assert.deepEqual(fallback.packSeats, []);
  assert.equal(fallback.rosterSource, 'unlisted');
  assert.equal(fallback.spendCeilingUsd, 50);
  assert.equal(fallback.maxPersonas, 8);
  assert.deepEqual(fallback.dataAccess, ['workspace']);
  assert.equal(fallback.spendEnforcement, 'warn');
});

test('main creates a marketing specialist on the subscription tier with SharePoint, and boot is told to reconcile', async () => {
  const { api, audit, directives } = harness();
  const created = await api.create('acme', marketing(), MAIN);
  assert.equal(created.status, 'active');
  assert.equal(created.approval, 'applied');
  assert.equal(created.spendCapUsd, 25);
  assert.equal(created.spec.modelTier, 'plan');
  assert.equal(created.spec.modelTail, 'litellm/default');
  assert.deepEqual(created.spec.dataAccess, ['workspace', 'sharepoint']);
  const allow = toolsFor(created.spec);
  assert.ok(allow.includes('read') && allow.includes('write'));
  assert.ok(allow.includes('artifact_publish') && allow.includes('artifact_office_package'));
  assert.ok(allow.includes('sharepoint-marketing/*') && allow.includes('sharepoint-marketing__*'));
  assert.ok(allow.includes('memory_search') && allow.includes('planka__planka_list_cards'));
  const entry = projectEntry(created.spec);
  assert.deepEqual(entry.tools.deny, ['message', 'exec', 'process', 'gateway']);
  assert.equal(entry.tools.fs.workspaceOnly, true);
  assert.equal(entry.subagents.model, 'litellm/default');
  assert.equal(created.projection.usableAfter, 'restart');
  assert.equal(created.approvalSurface.approver, 'spoke-admin');
  assert.equal(audit.events[0].data.requestedBy, 'Casey');
  assert.equal(directives.created.length, 1);
  assert.equal(directives.created[0].body.type, 'reconcile-specialists');
  assert.equal(Object.keys(directives.created[0].body.params).join(','), 'revision');
  assert.equal(audit.events[0].event, 'specialist.created');
  assert.equal(audit.events[0].actor, 'tenant:acme/main');
});

test('website-module skills project preview tools and not a publish tool', () => {
  assert.deepEqual(
    [...WEBSITE_MODULE_TOOLS],
    [
      'edit',
      'ls',
      'browser',
      'view_image',
      'web_fetch',
      'brand_profile_get',
      'control_api_request',
      'site_preview_push',
      'pageforge_fetch_image',
    ],
  );
  const plain = toolsFor(normalizeSpecialist(marketing()));
  for (const tool of WEBSITE_MODULE_TOOLS) assert.equal(plain.includes(tool), false, tool);
  assert.ok(plain.includes('artifact_publish') && plain.includes('artifact_office_package'));
  const site = toolsFor(
    normalizeSpecialist(marketing({ skills: ['site-copy', 'website-module'] })),
  );
  for (const tool of WEBSITE_MODULE_TOOLS) assert.ok(site.includes(tool), tool);
  assert.equal(
    site.some((tool) => !tool.startsWith('artifact_') && /publish|rollback/i.test(tool)),
    false,
  );
  assert.deepEqual(
    projectEntry(normalizeSpecialist(marketing({ skills: ['website-module'] })))
      .tools.allow.filter((tool) => WEBSITE_MODULE_TOOLS.includes(tool))
      .sort(),
    [...WEBSITE_MODULE_TOOLS].sort(),
  );
  for (const tool of FIRECRAWL_TOOLS) assert.equal(plain.includes(tool), false, tool);
  const flagged = toolsFor(normalizeSpecialist(marketing()), { firecrawl: true });
  for (const tool of FIRECRAWL_TOOLS) assert.ok(flagged.includes(tool), tool);
  for (const tool of WEBSITE_MODULE_TOOLS) assert.equal(flagged.includes(tool), false, tool);
  assert.deepEqual([...FIRECRAWL_TOOLS], [...CONTRACT_TOOLS]);
});

test('extra tools wait for the spoke admin; a hard refuse never becomes a proposal', async () => {
  const { api, directives } = harness();
  const pending = await api.create(
    'acme',
    marketing({ extraTools: ['planka/planka_list_projects'] }),
    MAIN,
  );
  assert.equal(pending.status, 'pending');
  assert.equal(pending.approval, 'spoke-admin');
  assert.equal(directives.created.length, 0, 'a proposal is not projected');
  await assert.rejects(
    () => api.create('acme', marketing({ id: 'sales', dataAccess: ['gdrive'] }), MAIN),
    (e) => e.status === 400 && /gdrive/.test(e.message),
  );
  await assert.rejects(
    () => api.create('acme', marketing({ id: 'campaigns', modelTier: 'grok-4.7' }), MAIN),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => api.create('acme', marketing({ id: 'engineering' }), MAIN),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => api.create('acme', marketing({ id: 'reviewer' }), MAIN),
    (e) => e.status === 400 && /pack seat/.test(e.message),
  );
  await assert.rejects(
    () => api.create('acme', marketing({ id: 'sales', canSpawn: ['accounting'] }), MAIN),
    (e) => e.status === 400 && /accounting/.test(e.message),
  );
  await assert.rejects(
    () => api.create('acme', marketing({ id: 'finance', spendCapUsd: 80 }), MAIN),
    (e) => e.status === 400 && /monthly budget/.test(e.message),
  );
});

test('spoke admin approves the tool grant; reject of a pending create retires it', async () => {
  const { api, audit } = harness();
  await api.create('acme', marketing({ extraTools: ['planka/planka_list_projects'] }), MAIN);
  const approved = await api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(approved.status, 'active');
  assert.equal(approved.proposal, null);
  assert.deepEqual(approved.spec.extraTools, ['planka/planka_list_projects']);
  assert.equal(audit.events.at(-1).event, 'specialist.approved');

  await api.create('acme', marketing({ id: 'sales', extraTools: ['planka/*'] }), MAIN);
  const rejected = await api.decide('acme', 'sales', { decision: 'reject' }, SPOKE_ADMIN);
  assert.equal(rejected.status, 'retired');
  assert.equal(audit.events.at(-1).event, 'specialist.rejected');
});

test('update and retire of an active seat reconcile; an approval-needed update keeps the live spec', async () => {
  const { api, directives } = harness();
  await api.create('acme', marketing({ canSpawn: ['engineering'] }), MAIN);
  const updated = await api.update('acme', 'marketing', { name: 'Campaigns' }, MAIN);
  assert.equal(updated.spec.name, 'Campaigns');
  assert.deepEqual(updated.spec.canSpawn, ['engineering']);
  assert.equal(updated.spec.instructions, marketing().instructions);
  const held = await api.update('acme', 'marketing', { extraTools: ['planka/*'] }, MAIN);
  assert.equal(held.status, 'active');
  assert.equal(
    held.spec.extraTools.length,
    0,
    'the live seat does not gain the tool before approval',
  );
  assert.deepEqual(held.proposal.extraTools, ['planka/*']);
  const retired = await api.retire('acme', 'marketing', MAIN);
  assert.equal(retired.status, 'retired');
  assert.ok(directives.created.length >= 3);
  await assert.rejects(
    () => api.update('acme', 'marketing', { name: 'Again' }, MAIN),
    (e) => e.status === 404,
  );
});

test('maxPersonas counts pack seats plus specialists and is a hard refuse', async () => {
  const tight = { ...ENT, maxPersonas: 4 };
  const { api } = harness(async () => tight);
  await api.create('acme', marketing(), MAIN);
  await assert.rejects(
    () =>
      api.create(
        'acme',
        marketing({ id: 'sales', description: 'Send pipeline work. Do not send website drafts.' }),
        MAIN,
      ),
    (e) => e.status === 400 && /maxPersonas/.test(e.message),
  );
});

test('only main writes, any tenant persona reads, and only the spoke admin decides', () => {
  assert.doesNotThrow(() => assertSpecialistWriter(MAIN, 'acme'));
  assert.doesNotThrow(() => assertSpecialistWriter({ kind: 'hub' }, 'acme'));
  assert.throws(
    () => assertSpecialistWriter({ kind: 'tenant', slug: 'acme', persona: 'engineering' }, 'acme'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => assertSpecialistWriter(SPOKE_ADMIN, 'acme'),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() =>
    assertSpecialistReader({ kind: 'tenant', slug: 'acme', persona: 'engineering' }, 'acme'),
  );
  assert.doesNotThrow(() =>
    assertSpecialistReader({ kind: 'human', role: 'hub-admin', binding: 'hub' }, 'acme'),
  );
  assert.throws(
    () =>
      assertSpecialistReader(
        { kind: 'human', role: 'spoke-admin', binding: 'tenant:other' },
        'acme',
      ),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() => assertSpecialistDecider(SPOKE_ADMIN, 'acme'));
  assert.throws(
    () => assertSpecialistDecider({ kind: 'hub' }, 'acme'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => assertSpecialistDecider(MAIN, 'acme'),
    (e) => e.status === 403,
  );
  assert.throws(
    () => normalizeSpecialist(marketing({ instructions: 'too short' })),
    (e) => e.status === 400,
  );
});

test('classify: spend above the spoke budget is a refuse, and extra tools are the approval', () => {
  const spec = normalizeSpecialist(marketing({ spendCapUsd: 40 }));
  assert.equal(classifySpecialist(spec, ENT).decision, 'apply');
  const high = normalizeSpecialist(marketing({ spendCapUsd: 80 }));
  assert.equal(classifySpecialist(high, ENT).decision, 'refuse');
  const tools = normalizeSpecialist(marketing({ extraTools: ['planka/*'] }));
  assert.equal(classifySpecialist(tools, ENT).decision, 'spoke-admin');
});

test('SharePoint under gateway MCP servers is data access, and the governed-gateway persona list is the roster', () => {
  const spoke = `
gateway:
  baseConfigOverrides:
    mcp:
      servers:
        sharepoint:
          url: http://sharepoint
`;
  const hub = `
governedGateway:
  tenants:
    acme:
      personas:
        - main
        - engineering
        - reviewer
        - marketing
        - accounting
      servers:
        - sharepoint
keycloak:
  tenantRealms:
    - slug: acme
      name: client-acme
      groupMembers:
        spoke-admins:
          - ada
`;
  const ent = readSpokeEntitlement(spoke, { maxPersonas: 6 }, { hubText: hub, slug: 'acme' });
  assert.deepEqual(ent.dataAccess, ['workspace', 'sharepoint']);
  assert.equal(ent.rosterSource, 'governed-gateway');
  assert.equal(ent.packSeats.length, 5);
  assert.equal(ent.spokeAdminGroup, true);
  assert.equal(
    classifySpecialist(normalizeSpecialist(marketing({ id: 'campaigns' })), ent).decision,
    'apply',
  );
  const second = classifySpecialist(normalizeSpecialist(marketing({ id: 'sales' })), ent, {
    activeOtherIds: ['campaigns'],
  });
  assert.equal(second.decision, 'refuse');
  const noGroup = readSpokeEntitlement(
    spoke,
    {},
    { hubText: 'keycloak:\n  tenantRealms: []\n', slug: 'acme' },
  );
  assert.equal(noGroup.spokeAdminGroup, false);
  assert.equal(noGroup.rosterSource, 'unlisted');
});

test('readSpokeEntitlement includes enabled agentToAgent.allow seats in backplane when governed-gateway or mcpPersonaClients is narrower', () => {
  const spoke = `
gateway:
  agents:
    agentToAgent:
      enabled: true
      allow:
        - main
        - engineering
        - reviewer
        - marketing
  mcpPersonaClients:
    enabled: true
    servers:
      - planka
    personas:
      - main
`;
  const hub = `
governedGateway:
  tenants:
    acme:
      personas:
        - main
        - coding-agent
      servers:
        - planka
`;
  const withHub = readSpokeEntitlement(spoke, {}, { hubText: hub, slug: 'acme' });
  assert.equal(withHub.rosterSource, 'governed-gateway');
  assert.deepEqual(withHub.packSeats, ['main', 'coding-agent']);
  assert.deepEqual(withHub.backplane, ['coding-agent', 'engineering', 'reviewer', 'marketing']);
  const verdict = classifySpecialist(
    normalizeSpecialist(
      marketing({
        id: 'website',
        dataAccess: ['workspace'],
        canSpawn: ['engineering', 'reviewer'],
      }),
    ),
    withHub,
  );
  assert.equal(verdict.decision, 'apply');

  const withoutHub = readSpokeEntitlement(spoke, {});
  assert.equal(withoutHub.rosterSource, 'mcp-persona-clients');
  assert.deepEqual(withoutHub.packSeats, ['main']);
  assert.deepEqual(withoutHub.backplane, ['engineering', 'reviewer', 'marketing']);

  const disabled = spoke.replace('enabled: true', 'enabled: false');
  const withDisabled = readSpokeEntitlement(disabled, {}, { hubText: hub, slug: 'acme' });
  assert.deepEqual(withDisabled.backplane, ['coding-agent']);
  const refused = classifySpecialist(
    normalizeSpecialist(
      marketing({
        id: 'website',
        dataAccess: ['workspace'],
        canSpawn: ['engineering', 'reviewer'],
      }),
    ),
    withDisabled,
  );
  assert.equal(refused.decision, 'refuse');
  assert.match(refused.reasons.join('; '), /canSpawn engineering is not a seat on this spoke/);
  const noOtherRoster = readSpokeEntitlement(
    `
gateway:
  agents:
    agentToAgent:
      enabled: false
      allow:
        - main
        - engineering
`,
    {},
  );
  assert.equal(noOtherRoster.rosterSource, 'unlisted');
  assert.deepEqual(noOtherRoster.packSeats, []);
  assert.deepEqual(noOtherRoster.backplane, []);
});

test('description, delegate and requestedBy are required, and lanes store plan', () => {
  assert.throws(
    () => normalizeSpecialist(marketing({ description: 'Website and campaigns' })),
    (e) => e.status === 400 && /routing/.test(e.message),
  );
  assert.throws(
    () => normalizeSpecialist(marketing({ delegate: '' })),
    (e) => e.status === 400,
  );
  assert.throws(
    () => normalizeSpecialist(marketing({ requestedBy: '' })),
    (e) => e.status === 400,
  );
  assert.equal(normalizeSpecialist(marketing({ modelTier: 'subscription' })).modelTier, 'plan');
  assert.equal(
    normalizeSpecialist(marketing({ modelTier: 'review' })).laneModel,
    'litellm/reviewer',
  );
  assert.equal(normalizeSpecialist(marketing({ modelTier: 'coding' })).modelTier, 'coding');
  const maxSeat = normalizeSpecialist(marketing({ modelTier: 'max' }));
  assert.equal(maxSeat.modelTier, 'max');
  assert.equal(maxSeat.laneModel, 'litellm/max');
  const projected = projectEntry(maxSeat);
  assert.equal(projected.model, 'litellm/max');
  assert.equal(projected.subagents.model, 'litellm/max');
  assert.throws(
    () => normalizeSpecialist(marketing({ modelTier: 'banana' })),
    (e) => e.status === 400 && /max/.test(e.message),
  );
  const job = normalizeSpecialist(
    marketing({
      crons: [{ name: 'digest', every: '1d', message: 'Summarise yesterday and write it down.' }],
    }),
  );
  assert.equal(job.crons[0].declarationKey, 'axle.specialist.marketing.digest');
  assert.equal(job.crons[0].deliver, false);
});

test('bootstrap over the seat budget is refused at create time', async () => {
  const { api } = harness();
  await assert.rejects(
    () => api.create('acme', marketing({ instructions: 'x'.repeat(16_000) }), MAIN),
    (e) => e.status === 400 && /bootstrap budget/.test(e.message),
  );
});

test('hub admin approves only when the spoke has no spoke-admins group; a roster token may read', async () => {
  const hubAdmin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'casey@brightwire.ai',
  };
  const open = { ...ENT, spokeAdminGroup: false };
  const { api } = harness(async () => open);
  await api.create('acme', marketing({ extraTools: ['planka/*'] }), MAIN);
  const approved = await api.decide('acme', 'marketing', { decision: 'approve' }, hubAdmin);
  assert.equal(approved.status, 'active');
  const grouped = harness();
  await grouped.api.create('acme', marketing({ extraTools: ['planka/*'] }), MAIN);
  await assert.rejects(
    () => grouped.api.decide('acme', 'marketing', { decision: 'approve' }, hubAdmin),
    (e) => e.status === 403,
  );
  assert.throws(
    () => assertSpecialistDecider(hubAdmin, 'acme'),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() =>
    assertSpecialistReader({ kind: 'hub-agent', scopes: ['tenants:read'] }, 'acme'),
  );
  assert.throws(
    () => assertSpecialistReader({ kind: 'hub-agent', scopes: ['fleet:read'] }, 'acme'),
    (e) => e.status === 403,
  );
  const listed = await api.list('acme');
  assert.equal(listed.approvalSurface.approver, 'hub-admin');
  assert.equal(listed.specialists[0].idle, false);
  assert.equal(listed.specialists[0].spendEnforcement, 'warn');
});

test('dependency-steward projects read-only repo, RAG, memory, and scoped Planka reads only when explicitly opted in and approved (#2412)', async () => {
  const {
    DEPENDENCY_STEWARD_PLANKA_READ_TOOLS: sidecarPlankaReads,
    DEPENDENCY_STEWARD_RAG_TOOLS: sidecarRagReads,
    DEPENDENCY_STEWARD_REPO_READ_TOOLS: sidecarRepoReads,
    toolsFor: sidecarToolsFor,
  } = await import('../../sidecar/src/specialists.js');

  // Control API and sidecar frozen catalogs stay identical and strictly read-only against manifests.
  assert.deepEqual(DEPENDENCY_STEWARD_REPO_READ_TOOLS, sidecarRepoReads);
  assert.deepEqual(DEPENDENCY_STEWARD_RAG_TOOLS, sidecarRagReads);
  assert.deepEqual(DEPENDENCY_STEWARD_PLANKA_READ_TOOLS, sidecarPlankaReads);
  const githubManifest = parseYaml(
    await readFile(new URL('../../mcp/github/tools.yaml', import.meta.url), 'utf8'),
  );
  const githubTierByName = new Map(githubManifest.spec.tools.map((t) => [t.name, t.tier]));
  for (const tool of DEPENDENCY_STEWARD_REPO_READ_TOOLS) {
    if (tool.startsWith('github__')) {
      const name = tool.slice('github__'.length);
      assert.equal(
        githubTierByName.get(name),
        'read',
        `${tool} must be tier: read in github/tools.yaml`,
      );
    }
  }
  const plankaManifest = parseYaml(
    await readFile(new URL('../../mcp/planka/tools.yaml', import.meta.url), 'utf8'),
  );
  const plankaTierByName = new Map(plankaManifest.spec.tools.map((t) => [t.name, t.tier]));
  for (const tool of DEPENDENCY_STEWARD_PLANKA_READ_TOOLS) {
    assert.equal(
      plankaTierByName.get(tool),
      'read',
      `${tool} must be tier: read in planka/tools.yaml`,
    );
  }

  // Opt-in defaults false and validates strictly as boolean.
  const defaultSteward = normalizeSpecialist(
    marketing({
      id: 'dependency-steward',
      name: 'Dependency Steward',
      dataAccess: ['workspace'],
      plankaSeat: { boards: ['101'] },
      plankaSeatRequestedBy: 'Casey: bind board 101',
    }),
  );
  assert.equal(defaultSteward.dependencyStewardReads, false);
  for (const bad of [null, 0, 1, 'true', {}, []]) {
    assert.throws(
      () =>
        normalizeSpecialist(marketing({ id: 'dependency-steward', dependencyStewardReads: bad })),
      (e) => e.status === 400 && /dependencyStewardReads/.test(e.message),
    );
  }

  // Without opt-in, even a seat named dependency-steward gets NO repo/RAG/extra Planka reads.
  const unapprovedPlain = toolsFor(defaultSteward, { plankaSeat: false });
  const unapprovedSeated = toolsFor(defaultSteward, { plankaSeat: true });
  assert.deepEqual(unapprovedPlain, sidecarToolsFor(defaultSteward, { plankaSeat: false }));
  assert.deepEqual(unapprovedSeated, sidecarToolsFor(defaultSteward, { plankaSeat: true }));
  for (const gated of [
    'rag_search',
    'hub_repo_file',
    'github__github_get_file',
    'planka-dependency-steward__planka_list_boards',
    'planka-dependency-steward__planka_list_cards',
  ]) {
    assert.equal(unapprovedPlain.includes(gated), false, `must not grant ${gated} without opt-in`);
    assert.equal(unapprovedSeated.includes(gated), false, `must not grant ${gated} without opt-in`);
  }

  // With approved opt-in, dependency-steward gets read-only repo, RAG, memory, and scoped Planka reads.
  const steward = normalizeSpecialist(
    marketing({
      id: 'dependency-steward',
      name: 'Dependency Steward',
      dataAccess: ['workspace'],
      dependencyStewardReads: true,
      plankaSeat: { boards: ['101'] },
      plankaSeatRequestedBy: 'Casey: bind board 101',
    }),
  );
  const plainSteward = toolsFor(steward, { plankaSeat: false });
  const seatedSteward = toolsFor(steward, { plankaSeat: true });
  assert.deepEqual(plainSteward, sidecarToolsFor(steward, { plankaSeat: false }));
  assert.deepEqual(seatedSteward, sidecarToolsFor(steward, { plankaSeat: true }));

  for (const tool of [
    'memory_search',
    'memory_get',
    'rag_search',
    'hub_repo_tree',
    'hub_repo_file',
    'hub_repo_search',
    'hub_issues',
    'hub_issue',
    'hub_issue_status',
    'hub_repo_pull',
    'hub_repo_pull_diff',
    'hub_repo_comments',
    'hub_repo_comment',
    'github__github_status',
    'github__github_list_repos',
    'github__github_get_tree',
    'github__github_get_file',
    'github__github_search_code',
    'github__github_list_issues',
    'github__github_get_issue',
    'github__github_list_comments',
    'github__github_get_comment',
    'github__github_list_pulls',
    'github__github_get_pull',
    'github__github_get_pull_diff',
    'github__github_issue_status',
  ]) {
    assert.ok(plainSteward.includes(tool), `expected ${tool} in dependency-steward tools`);
    assert.ok(seatedSteward.includes(tool), `expected ${tool} in seated dependency-steward tools`);
  }

  for (const plankaRead of [
    'planka-dependency-steward__planka_status',
    'planka-dependency-steward__planka_get_card',
    'planka-dependency-steward__planka_list_lists',
    'planka-dependency-steward__planka_list_boards',
    'planka-dependency-steward__planka_list_cards',
    'planka-dependency-steward__planka_board_summary',
    'planka-dependency-steward__planka_search_cards',
    'planka-dependency-steward__planka_list_comments',
  ]) {
    assert.ok(seatedSteward.includes(plankaRead), `expected ${plankaRead} when seated`);
  }

  for (const forbidden of [
    'exec',
    'process',
    'gateway',
    'message',
    'control_api_request',
    'hub_issue_file',
    'hub_repo_comment_create',
    'hub_repo_comment_update',
    'hub_repo_comment_delete',
    'hub_repo_labels',
    'github__github_file_issue',
    'github__github_create_comment',
    'github__github_update_comment',
    'github__github_delete_comment',
    'github__github_manage_labels',
    'github__github_pull_draft_ready',
    'github__github_pull_review',
    'github__github_pull_merge',
    'github__github_close_issue',
    'github__github_close_pull',
    'planka-dependency-steward__planka_delete_card',
    'planka-dependency-steward__planka_archive_board',
    'site_preview_push',
  ]) {
    assert.equal(plainSteward.includes(forbidden), false, `must not include ${forbidden}`);
    assert.equal(seatedSteward.includes(forbidden), false, `must not include ${forbidden}`);
  }

  // Other roles never receive dependency-steward tools even if the flag is forged on the spec.
  const other = toolsFor(
    normalizeSpecialist(marketing({ dataAccess: ['workspace'], dependencyStewardReads: true })),
    { plankaSeat: true },
  );
  assert.deepEqual(
    other,
    sidecarToolsFor(
      normalizeSpecialist(marketing({ dataAccess: ['workspace'], dependencyStewardReads: true })),
      { plankaSeat: true },
    ),
  );
  assert.equal(other.includes('rag_search'), false);
  assert.equal(other.includes('hub_repo_file'), false);
  assert.equal(other.includes('github__github_get_file'), false);
  assert.equal(other.includes('planka-marketing__planka_list_boards'), false);
});

test('dependencyStewardReads requires human admin approval on dependency-steward and is refused on other roles (#2412)', async () => {
  const { api, repo, audit } = harness();

  // Refused on any role other than dependency-steward.
  await assert.rejects(
    () =>
      api.create(
        'acme',
        marketing({ id: 'marketing', dataAccess: ['workspace'], dependencyStewardReads: true }),
        MAIN,
      ),
    (e) =>
      e.status === 400 &&
      /dependencyStewardReads is only supported for dependency-steward/.test(e.message),
  );

  // Main cannot self-enable dependencyStewardReads on create: it waits for spoke-admin approval.
  const pending = await api.create(
    'acme',
    marketing({
      id: 'dependency-steward',
      name: 'Dependency Steward',
      dataAccess: ['workspace'],
      dependencyStewardReads: true,
    }),
    MAIN,
  );
  assert.equal(pending.status, 'pending');
  assert.equal(pending.approval, 'spoke-admin');
  assert.ok(pending.reasons.some((r) => /dependency-steward/.test(r)));

  // Main cannot approve its own proposal.
  await assert.rejects(
    () => api.decide('acme', 'dependency-steward', { decision: 'approve' }, MAIN),
    (e) => e.status === 403,
  );

  // Spoke admin approval activates the seat and records the audit trail.
  const approved = await api.decide(
    'acme',
    'dependency-steward',
    { decision: 'approve' },
    SPOKE_ADMIN,
  );
  assert.equal(approved.status, 'active');
  assert.equal(approved.spec.dependencyStewardReads, true);
  assert.ok(
    audit.events.some(
      (e) => e.event === 'specialist.approved' && e.data.dependencyStewardReads === true,
    ),
  );

  // Unrelated updates on an already-approved seat do not re-trigger approval and preserve the flag.
  const updated = await api.update(
    'acme',
    'dependency-steward',
    { name: 'Dependency Steward (Active)' },
    MAIN,
  );
  assert.equal(updated.status, 'active');
  assert.equal(updated.approval, 'applied');
  assert.equal((await repo.get('acme', 'dependency-steward')).spec.dependencyStewardReads, true);

  // On a spoke without a spoke-admins group, hub-admin is required.
  const hubHarness = harness(async () => ({ ...ENT, spokeAdminGroup: false }));
  const hubPending = await hubHarness.api.create(
    'acme',
    marketing({
      id: 'dependency-steward',
      name: 'Dependency Steward',
      dataAccess: ['workspace'],
      dependencyStewardReads: true,
    }),
    MAIN,
  );
  assert.equal(hubPending.status, 'pending');
  assert.equal(hubPending.approval, 'hub-admin');
});

test('pageforge-module skill and pageforge data domain grant typed MCP tools and authoring tools without control_api_request, site_preview_push, or exec, with codeMode disabled', () => {
  const pfSpec = normalizeSpecialist(
    marketing({
      id: 'pageforge',
      name: 'PageForge',
      dataAccess: ['workspace', 'pageforge'],
      skills: ['pageforge-module', 'brand-profile', 'rag-search', 'recall'],
    }),
  );
  const allow = toolsFor(pfSpec);
  for (const tool of [
    'edit',
    'ls',
    'view_image',
    'brand_profile_get',
    'pageforge-pageforge__pageforge_list_folders',
    'pageforge-pageforge__pageforge_diagram_render',
    'pageforge-pageforge__pageforge_diagram_save',
    'pageforge-pageforge__pageforge_mermaid_save',
    'pageforge-pageforge__pageforge_resolve_url',
  ]) {
    assert.ok(allow.includes(tool), `expected ${tool} in ${allow.join(',')}`);
  }
  for (const forbidden of ['control_api_request', 'site_preview_push', 'exec', 'browser']) {
    assert.equal(allow.includes(forbidden), false, `must not include ${forbidden}`);
  }
  assert.equal(projectEntry(pfSpec).tools.codeMode, false);

  const bySkillSpec = normalizeSpecialist(
    marketing({
      id: 'diagram-helper',
      name: 'Diagram Helper',
      dataAccess: ['workspace'],
      skills: ['pageforge-module'],
    }),
  );
  assert.equal(projectEntry(bySkillSpec).tools.codeMode, false);
  for (const tool of ['edit', 'ls', 'view_image', 'brand_profile_get']) {
    assert.ok(toolsFor(bySkillSpec).includes(tool), `expected ${tool} for pageforge-module skill`);
  }

  const byDomainSpec = normalizeSpecialist(
    marketing({
      id: 'visual-ops',
      name: 'Visual Ops',
      dataAccess: ['workspace', 'pageforge'],
      skills: ['rag-search'],
    }),
  );
  assert.equal(projectEntry(byDomainSpec).tools.codeMode, false);

  const otherSpec = normalizeSpecialist(marketing({ id: 'marketing-helper' }));
  const other = toolsFor(otherSpec);
  assert.equal(other.includes('control_api_request'), false);
  assert.equal(other.includes('pageforge-marketing-helper__pageforge_diagram_save'), false);
  assert.equal(projectEntry(otherSpec).tools.codeMode, undefined);

  const websiteSpec = normalizeSpecialist(marketing({ id: 'website', skills: ['website-module'] }));
  assert.ok(toolsFor(websiteSpec).includes('pageforge_fetch_image'));

  const ent = readSpokeEntitlement(
    'documents:\n  provider: none\n',
    {},
    {
      hubText: 'governedGateway:\n  tenants:\n    acme:\n      servers:\n        - pageforge\n',
      slug: 'acme',
    },
  );
  assert.ok(ent.dataAccess.includes('pageforge'));
});
