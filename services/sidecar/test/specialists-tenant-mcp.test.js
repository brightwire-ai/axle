import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson5 } from '../src/json5.js';
import { applySpecialistRegistry, toolsFor } from '../src/specialists.js';

const INSTRUCTIONS =
  'You operate the registered ledger connector for this spoke. Read before you write.\n';

function row(over = {}) {
  return {
    id: 'books',
    status: 'active',
    spec: {
      id: 'books',
      name: 'Books',
      description: 'Ledger operations for this spoke',
      instructions: INSTRUCTIONS.trim(),
      identity: { name: 'Books' },
      skills: [],
      dataAccess: ['workspace'],
      modelTier: 'subscription',
      modelTail: 'litellm/default',
      spendCapUsd: 25,
      canSpawn: [],
      extraTools: ['ledger/*'],
      ...over,
    },
  };
}

async function tree(servers) {
  const dir = await mkdtemp(join(tmpdir(), 'tenant-mcp-'));
  const overlayDir = join(dir, 'overlay');
  const packDir = join(dir, 'pack');
  const workspaceDir = join(dir, 'workspace');
  await fs.mkdir(overlayDir);
  await fs.mkdir(join(packDir, 'defaults'), { recursive: true });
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
          tools: { allow: ['read'] },
        },
        engineering: { name: 'Eng', model: 'litellm/default' },
      },
    }),
  );
  return {
    dir,
    overlayDir,
    packDir,
    workspaceDir,
    baseConfig: { agents: { ownership: 'explicit' }, mcp: { servers } },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('an unregistered tenant server is dropped from the specialist extraTools', async () => {
  const t = await tree({ planka: { url: 'http://planka' } });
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
    assert.deepEqual(result.droppedTools.books, ['ledger/*']);
    const agents = parseJson5(
      await fs.readFile(join(t.overlayDir, 'agents.local.json5'), 'utf8'),
    ).entries;
    assert.equal((agents.books.tools.allow || []).includes('ledger/*'), false);
    assert.equal((agents.main.tools.allow || []).includes('ledger/*'), false);
  } finally {
    await t.cleanup();
  }
});

test('a registered tenant server projects onto the specialist and not onto main', async () => {
  const t = await tree({
    planka: { url: 'http://planka' },
    ledger: {
      url: 'http://127.0.0.1:8090/mcp/ledger',
      transport: 'streamable-http',
    },
  });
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
    assert.equal(result.droppedTools.books, undefined);
    const agents = parseJson5(
      await fs.readFile(join(t.overlayDir, 'agents.local.json5'), 'utf8'),
    ).entries;
    assert.ok(agents.books.tools.allow.includes('ledger/*'));
    assert.equal((agents.main.tools.allow || []).includes('ledger/*'), false);
    const projected = toolsFor(row().spec);
    assert.ok(projected.includes('ledger/*'));
    const mainProjected = toolsFor({
      ...row().spec,
      id: 'main',
      extraTools: [],
    });
    assert.equal(mainProjected.includes('ledger/*'), false);
  } finally {
    await t.cleanup();
  }
});
