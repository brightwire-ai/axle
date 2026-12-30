import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson5 } from '../src/json5.js';
import {
  applySpecialistRegistry,
  FIRECRAWL_TOOLS,
  projectEntry,
  reconcileSpecialists,
  toolsFor,
} from '../src/specialists.js';

const INSTRUCTIONS =
  'You write and review this spoke website and campaigns. Read the files before you draft.\n';

function row(over = {}) {
  return {
    id: 'marketing',
    status: 'active',
    spec: {
      id: 'marketing',
      name: 'Marketing',
      description: 'Website and campaigns for this spoke',
      instructions: INSTRUCTIONS.trim(),
      identity: { name: 'Marketing' },
      skills: ['site-copy', 'missing-skill'],
      dataAccess: ['workspace', 'sharepoint'],
      modelTier: 'subscription',
      modelTail: 'litellm/default',
      spendCapUsd: 25,
      canSpawn: [],
      extraTools: ['planka/planka_list_projects', 'ghost/ghost_list'],
      ...over,
    },
  };
}

async function tree() {
  const dir = await mkdtemp(join(tmpdir(), 'specialists-'));
  const overlayDir = join(dir, 'overlay');
  const packDir = join(dir, 'pack');
  const workspaceDir = join(dir, 'workspace');
  await fs.mkdir(overlayDir);
  await fs.mkdir(join(packDir, 'defaults'), { recursive: true });
  await fs.mkdir(join(packDir, 'skills', 'site-copy'), { recursive: true });
  await fs.writeFile(join(packDir, 'skills', 'site-copy', 'SKILL.md'), '# site\n');
  await fs.writeFile(
    join(packDir, 'defaults', 'agents.local.json5'),
    JSON.stringify({
      entries: {
        main: { name: 'Main', subagents: { allowAgents: ['engineering', 'reviewer'] } },
        engineering: { name: 'Eng' },
        reviewer: { name: 'Review' },
      },
    }),
  );
  await fs.writeFile(
    join(overlayDir, 'agents.local.json5'),
    JSON.stringify({
      entries: {
        main: {
          name: 'Main',
          subagents: { allowAgents: ['engineering'], model: 'litellm/default' },
        },
        engineering: { name: 'Eng', model: 'litellm/default' },
      },
    }),
  );
  const baseConfig = {
    agents: { ownership: 'explicit' },
    mcp: { servers: { planka: { url: 'http://planka' } } },
  };
  return {
    dir,
    overlayDir,
    packDir,
    workspaceDir,
    baseConfig,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('apply projects the seat, the spawn model, SharePoint, peer-send allow and instructions', async () => {
  const t = await tree();
  try {
    const result = await applySpecialistRegistry({
      rows: [row()],
      overlayDir: t.overlayDir,
      packDir: t.packDir,
      workspaceDir: t.workspaceDir,
      baseConfig: t.baseConfig,
      floor: { enabled: true, allow: ['main', 'engineering', 'reviewer'] },
      mcpProxyPort: 8090,
      knownSkills: null,
    });
    assert.deepEqual(result.droppedSkills.marketing, ['missing-skill']);
    assert.deepEqual(result.droppedTools.marketing, ['ghost/ghost_list']);
    const agents = parseJson5(
      await fs.readFile(join(t.overlayDir, 'agents.local.json5'), 'utf8'),
    ).entries;
    assert.deepEqual(agents.marketing.skills, ['site-copy']);
    assert.ok(agents.marketing.tools.allow.includes('planka/planka_list_projects'));
    assert.ok(agents.marketing.tools.allow.includes('sharepoint-marketing__*'));
    assert.ok(agents.marketing.tools.allow.includes('memory_search'));
    assert.deepEqual(agents.marketing.tools.deny, ['message', 'exec', 'process', 'gateway']);
    assert.equal(agents.marketing.tools.fs.workspaceOnly, true);
    assert.equal(agents.marketing.subagents.model, 'litellm/default');
    assert.deepEqual(agents.marketing.subagents.allowAgents, []);
    assert.deepEqual(agents.main.subagents.allowAgents.sort(), [
      'engineering',
      'marketing',
      'reviewer',
    ]);
    assert.equal(agents.main.subagents.model, undefined, 'main spawn model stays stripped');
    const mcp = parseJson5(await fs.readFile(join(t.overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.equal(mcp['sharepoint-marketing'].url, 'http://127.0.0.1:8090/mcp/sharepoint');
    assert.equal(mcp['sharepoint-marketing'].headers['X-Axle-Persona'], 'marketing');
    assert.equal(mcp['sharepoint-marketing'].transport, 'streamable-http');
    const a2a = JSON.parse(
      await fs.readFile(join(t.overlayDir, 'agent-to-agent.local.json5'), 'utf8'),
    );
    assert.deepEqual(a2a, {
      enabled: true,
      allow: ['engineering', 'main', 'marketing', 'reviewer'],
    });
    const text = await fs.readFile(join(t.workspaceDir, 'marketing', 'AGENTS.md'), 'utf8');
    assert.equal(text, INSTRUCTIONS);
    const soul = await fs.readFile(join(t.workspaceDir, 'marketing', 'SOUL.md'), 'utf8');
    assert.match(soul, /# SOUL/);
    await fs.access(join(t.workspaceDir, 'marketing', 'IDENTITY.md'));
    await fs.access(join(t.workspaceDir, 'marketing', 'MEMORY.md'));
    const roster = await fs.readFile(join(t.workspaceDir, 'SPECIALISTS.md'), 'utf8');
    assert.ok(roster.length <= 1500);
    assert.match(roster, /## marketing/);
    const mainRoster = await fs.readFile(join(t.workspaceDir, 'main', 'SPECIALISTS.md'), 'utf8');
    assert.equal(mainRoster, roster);
    assert.equal(result.needsRestart, true);
    const index = JSON.parse(
      await fs.readFile(join(t.overlayDir, 'specialists.local.json5'), 'utf8'),
    );
    assert.equal(index.specialists.marketing.modelTier, 'subscription');
  } finally {
    await t.cleanup();
  }
});

test('runtime workspace identity includes the stable carry target marker', async () => {
  const t = await tree();
  try {
    await applySpecialistRegistry({
      rows: [
        {
          ...row(),
          id: 'accounting',
          spec: { ...row().spec, id: 'accounting', name: 'Accounting', identity: undefined },
        },
      ],
      overlayDir: t.overlayDir,
      packDir: t.packDir,
      workspaceDir: t.workspaceDir,
      baseConfig: t.baseConfig,
      floor: { enabled: true, allow: ['main', 'engineering', 'reviewer'] },
      mcpProxyPort: 8090,
      knownSkills: null,
    });
    assert.equal(
      await fs.readFile(join(t.workspaceDir, 'accounting', 'IDENTITY.md'), 'utf8'),
      '# IDENTITY\n\n- Name: Accounting\n- agentId: `accounting`\n',
    );
  } finally {
    await t.cleanup();
  }
});

test('retire removes the seat and the document client and leaves the workspace', async () => {
  const t = await tree();
  try {
    await applySpecialistRegistry({
      rows: [row()],
      overlayDir: t.overlayDir,
      packDir: t.packDir,
      workspaceDir: t.workspaceDir,
      baseConfig: t.baseConfig,
      floor: { enabled: true, allow: ['main', 'engineering'] },
      mcpProxyPort: 8090,
      knownSkills: new Set(['site-copy', 'missing-skill']),
    });
    await applySpecialistRegistry({
      rows: [{ ...row(), status: 'retired' }],
      overlayDir: t.overlayDir,
      packDir: t.packDir,
      workspaceDir: t.workspaceDir,
      baseConfig: t.baseConfig,
      floor: { enabled: true, allow: ['main', 'engineering'] },
      mcpProxyPort: 8090,
      knownSkills: new Set(['site-copy']),
    });
    const agents = parseJson5(
      await fs.readFile(join(t.overlayDir, 'agents.local.json5'), 'utf8'),
    ).entries;
    assert.equal(agents.marketing, undefined);
    assert.ok(!agents.main.subagents.allowAgents.includes('marketing'));
    const mcp = parseJson5(await fs.readFile(join(t.overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.equal(mcp['sharepoint-marketing'], undefined);
    const a2a = JSON.parse(
      await fs.readFile(join(t.overlayDir, 'agent-to-agent.local.json5'), 'utf8'),
    );
    assert.deepEqual(a2a.allow, ['engineering', 'main']);
    await fs.access(join(t.workspaceDir, 'marketing', 'AGENTS.md'));
  } finally {
    await t.cleanup();
  }
});

test('a control-api miss leaves the previous index', async () => {
  const t = await tree();
  try {
    await fs.writeFile(
      join(t.overlayDir, 'specialists.local.json5'),
      '{"version":1,"specialists":{}}\n',
    );
    const missed = await reconcileSpecialists({
      controlApi: {
        enabled: true,
        getSpecialists: async () => {
          throw new Error('down');
        },
      },
      overlayDir: t.overlayDir,
      floor: { enabled: false },
    });
    assert.equal(missed.status, 'unavailable');
    const text = await fs.readFile(join(t.overlayDir, 'specialists.local.json5'), 'utf8');
    assert.match(text, /"version":1/);
    const skipped = await reconcileSpecialists({
      controlApi: { enabled: false },
      overlayDir: t.overlayDir,
    });
    assert.equal(skipped.status, 'skipped');
  } finally {
    await t.cleanup();
  }
});

const WEBSITE_TOOLS = [
  'edit',
  'ls',
  'browser',
  'view_image',
  'web_fetch',
  'brand_profile_get',
  'control_api_request',
  'site_preview_push',
];

test('toolsFor grants website tools only when skills include website-module', () => {
  const plain = toolsFor(row().spec);
  for (const tool of WEBSITE_TOOLS) assert.equal(plain.includes(tool), false, tool);
  assert.ok(plain.includes('artifact_publish') && plain.includes('artifact_office_package'));
  const site = toolsFor({ ...row().spec, skills: ['website-module'] });
  for (const tool of WEBSITE_TOOLS) assert.ok(site.includes(tool), tool);
  assert.equal(
    site.some((tool) => !tool.startsWith('artifact_') && /publish|rollback/i.test(tool)),
    false,
  );
  for (const tool of FIRECRAWL_TOOLS) assert.equal(plain.includes(tool), false, tool);
  const flagged = toolsFor(row().spec, { firecrawl: true });
  for (const tool of FIRECRAWL_TOOLS) assert.ok(flagged.includes(tool), tool);
  for (const tool of WEBSITE_TOOLS) assert.equal(flagged.includes(tool), false, tool);
});

test('a projected website-module skill keeps the preview tools, and a missing skill does not', async () => {
  const t = await tree();
  try {
    const absent = await applySpecialistRegistry({
      rows: [row({ skills: ['website-module'] })],
      overlayDir: t.overlayDir,
      packDir: t.packDir,
      workspaceDir: t.workspaceDir,
      baseConfig: t.baseConfig,
      floor: { enabled: true, allow: ['main', 'engineering', 'reviewer'] },
      mcpProxyPort: 8090,
    });
    assert.deepEqual(absent.droppedSkills.marketing, ['website-module']);
    const before = parseJson5(
      await fs.readFile(join(t.overlayDir, 'agents.local.json5'), 'utf8'),
    ).entries;
    assert.equal(before.marketing.tools.allow.includes('site_preview_push'), false);
    await fs.mkdir(join(t.packDir, 'skills', 'website-module'), { recursive: true });
    await fs.writeFile(join(t.packDir, 'skills', 'website-module', 'SKILL.md'), '# website\n');
    const result = await applySpecialistRegistry({
      rows: [row({ id: 'marketing', skills: ['website-module', 'not-installed'] })],
      overlayDir: t.overlayDir,
      packDir: t.packDir,
      workspaceDir: t.workspaceDir,
      baseConfig: t.baseConfig,
      floor: { enabled: true, allow: ['main', 'engineering', 'reviewer'] },
      mcpProxyPort: 8090,
    });
    assert.deepEqual(result.droppedSkills.marketing, ['not-installed']);
    const agents = parseJson5(
      await fs.readFile(join(t.overlayDir, 'agents.local.json5'), 'utf8'),
    ).entries;
    assert.deepEqual(agents.marketing.skills, ['website-module']);
    for (const tool of WEBSITE_TOOLS) assert.ok(agents.marketing.tools.allow.includes(tool), tool);
    assert.equal(
      agents.marketing.tools.allow.some(
        (tool) => !tool.startsWith('artifact_') && /publish|rollback/i.test(tool),
      ),
      false,
    );
    assert.ok(agents.marketing.tools.allow.includes('artifact_publish'));
    assert.ok(agents.marketing.tools.allow.includes('artifact_office_package'));
    assert.equal(agents.marketing.tools.allow.includes('site_preview_push'), true);
  } finally {
    await t.cleanup();
  }
});

test('a pack id is not overwritten, and main keeps an exclusive allow that also names the document client', async () => {
  const t = await tree();
  try {
    const agentsPath = join(t.overlayDir, 'agents.local.json5');
    const doc = parseJson5(await fs.readFile(agentsPath, 'utf8'));
    doc.entries.main.tools = { allow: ['read', 'planka-engineering__*'] };
    await fs.writeFile(agentsPath, JSON.stringify(doc));
    const result = await applySpecialistRegistry({
      rows: [row(), row({ id: 'engineering', name: 'Engineering' })],
      overlayDir: t.overlayDir,
      packDir: t.packDir,
      workspaceDir: t.workspaceDir,
      baseConfig: t.baseConfig,
      floor: { enabled: false },
      mcpProxyPort: 8090,
    });
    assert.deepEqual(result.refusedPackIds, ['engineering']);
    const agents = parseJson5(await fs.readFile(agentsPath, 'utf8')).entries;
    assert.equal(agents.engineering.name, 'Eng');
    assert.ok(agents.main.tools.allow.includes('sharepoint-marketing__*'));
    assert.ok(agents.main.tools.allow.includes('planka-engineering__*'));
    assert.ok(agents.main.tools.allow.includes('artifact_publish'));
    assert.ok(agents.main.tools.allow.includes('artifact_office_package'));
    assert.ok(agents.marketing.tools.allow.includes('artifact_publish'));
    assert.equal(result.needsRestart, true);
  } finally {
    await t.cleanup();
  }
});

test('dependency-steward projects read-only repo, RAG, memory, and scoped Planka reads only when opted in, with zero writes (#2412)', () => {
  const unapproved = {
    ...row({ id: 'dependency-steward', dataAccess: ['workspace'], plankaSeat: { boards: ['101'] } })
      .spec,
  };
  const unapprovedAllow = toolsFor(unapproved, { plankaSeat: true });
  assert.equal(unapprovedAllow.includes('rag_search'), false);
  assert.equal(unapprovedAllow.includes('hub_repo_file'), false);
  assert.equal(unapprovedAllow.includes('github__github_get_file'), false);
  assert.equal(unapprovedAllow.includes('planka-dependency-steward__planka_list_boards'), false);

  const steward = { ...unapproved, dependencyStewardReads: true };
  const allow = toolsFor(steward, { plankaSeat: true });
  for (const tool of [
    'memory_search',
    'memory_get',
    'rag_search',
    'hub_repo_file',
    'github__github_get_file',
    'planka-dependency-steward__planka_list_boards',
    'planka-dependency-steward__planka_list_cards',
  ]) {
    assert.ok(allow.includes(tool), tool);
  }
  for (const forbidden of [
    'hub_repo_labels',
    'hub_issue_file',
    'hub_repo_comment_create',
    'hub_repo_comment_update',
    'hub_repo_comment_delete',
    'github__github_manage_labels',
    'github__github_file_issue',
  ]) {
    assert.equal(allow.includes(forbidden), false, `must not include ${forbidden}`);
  }
  const other = toolsFor({ ...row().spec, dependencyStewardReads: true }, { plankaSeat: true });
  assert.equal(other.includes('rag_search'), false);
  assert.equal(other.includes('hub_repo_file'), false);
  assert.equal(other.includes('github__github_get_file'), false);
});

test('pageforge-module skill and pageforge data domain grant typed MCP tools and authoring tools without control_api_request, site_preview_push, or exec, with codeMode disabled', async () => {
  const pfSpec = {
    ...row().spec,
    id: 'pageforge',
    dataAccess: ['workspace', 'pageforge'],
    skills: ['pageforge-module', 'brand-profile', 'rag-search', 'recall'],
  };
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

  const bySkillSpec = {
    ...row().spec,
    id: 'diagram-helper',
    dataAccess: ['workspace'],
    skills: ['pageforge-module'],
  };
  assert.equal(projectEntry(bySkillSpec).tools.codeMode, false);

  const byDomainSpec = {
    ...row().spec,
    id: 'visual-ops',
    dataAccess: ['workspace', 'pageforge'],
    skills: [],
  };
  assert.equal(projectEntry(byDomainSpec).tools.codeMode, false);

  const websiteSpec = { ...row().spec, id: 'website', skills: ['website-module'] };
  assert.ok(toolsFor(websiteSpec).includes('pageforge_fetch_image'));

  const otherSpec = { ...row().spec, id: 'marketing-helper' };
  const other = toolsFor(otherSpec);
  assert.equal(other.includes('control_api_request'), false);
  assert.equal(other.includes('pageforge-marketing-helper__pageforge_diagram_save'), false);
  assert.equal(projectEntry(otherSpec).tools.codeMode, undefined);

  const t = await tree();
  try {
    await applySpecialistRegistry({
      rows: [
        row({
          id: 'pageforge',
          name: 'PageForge',
          dataAccess: ['workspace', 'pageforge'],
          exclusiveDomains: ['pageforge'],
          skills: ['pageforge-module'],
        }),
      ],
      overlayDir: t.overlayDir,
      packDir: t.packDir,
      workspaceDir: t.workspaceDir,
      baseConfig: t.baseConfig,
      floor: { enabled: true, allow: ['main', 'engineering', 'reviewer'] },
      mcpProxyPort: 8090,
      knownSkills: null,
    });
    const agents = parseJson5(
      await fs.readFile(join(t.overlayDir, 'agents.local.json5'), 'utf8'),
    ).entries;
    assert.equal(agents.pageforge.tools.codeMode, false);
  } finally {
    await t.cleanup();
  }
});
