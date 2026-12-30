import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createHandlers } from '../src/handlers.js';
import { parseJson5 } from '../src/json5.js';
import {
  applySpecialistRegistry,
  isSidecarToolsMd,
  reconcileSpecialists,
  renderSpecialistDetailMd,
  renderSpecialistDirectory,
  renderSpecialistDirectoryBlock,
  SPECIALIST_DIRECTORY_END,
  SPECIALIST_DIRECTORY_MAX,
  SPECIALIST_DIRECTORY_ROW_MAX,
  SPECIALIST_DIRECTORY_START,
  SPECIALISTS_FILE,
  stripLegacyMigratedSpecialistBlock,
  syncAgentsMdFile,
  syncSpecialistDirectoryInAgentsMd,
} from '../src/specialists.js';

const require = createRequire(import.meta.url);
const policyRedirectUrl = new URL(
  '../../../plugins/policy-engine/dist/specialist-redirect.js',
  import.meta.url,
);
const policyRedirectPresent = existsSync(policyRedirectUrl);

function makeRow(id, over = {}) {
  return {
    id,
    status: 'active',
    spec: {
      id,
      name: over.name || id.replace(/(^|-)\w/g, (m) => m.toUpperCase()),
      description:
        over.description ||
        `Send ${id} requests and follow-ups. Do not send unrelated domain tasks or admin actions.`,
      delegate: over.delegate || `Send one complete ${id} task with full context.`,
      instructions:
        over.instructions || `Handle ${id} tasks accurately and report results clearly.`,
      dataAccess: over.dataAccess || ['workspace'],
      exclusiveDomains: over.exclusiveDomains || [],
      skills: over.skills || [],
      canSpawn: over.canSpawn || [],
      extraTools: over.extraTools || [],
      modelTier: over.modelTier || 'plan',
      ...(over.laneContract ? { laneContract: over.laneContract } : {}),
    },
  };
}

async function makeEnv({ mainEntry, packEntries = {}, overlayMcp = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'axle-sc03-'));
  const overlayDir = join(dir, 'overlay');
  const workspaceDir = join(dir, 'workspace');
  const packDir = join(dir, 'pack');
  await mkdir(overlayDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(join(packDir, 'defaults'), { recursive: true });

  const entries = { main: mainEntry, ...packEntries };
  await writeFile(join(overlayDir, 'agents.local.json5'), JSON.stringify({ entries }, null, 2));
  await writeFile(
    join(packDir, 'defaults', 'agents.local.json5'),
    JSON.stringify({ entries }, null, 2),
  );
  if (overlayMcp) {
    await writeFile(join(overlayDir, 'mcp.local.json5'), JSON.stringify(overlayMcp, null, 2));
  }
  return {
    dir,
    overlayDir,
    workspaceDir,
    packDir,
    baseConfig: {
      agents: { ownership: 'explicit' },
      mcp: { servers: { gmail: {}, mercury: {}, outlook: {}, planka: {} } },
    },
  };
}

test('loadConfig defaults stripExclusiveTools, dropClaimedBaseClients, and specialistRedirects to false', () => {
  const baseEnv = {
    AXLE_TENANT_SLUG: 'example',
    AXLE_CONTROL_API_URL: 'http://control-api.platform.svc:8080',
  };
  const def = loadConfig(baseEnv);
  assert.equal(def.stripExclusiveTools, false);
  assert.equal(def.dropClaimedBaseClients, false);
  assert.equal(def.specialistRedirects, false);

  for (const falsy of ['false', '1', 'yes', 'TRUE', '']) {
    const off = loadConfig({ ...baseEnv, AXLE_SPECIALIST_REDIRECTS: falsy });
    assert.equal(
      off.specialistRedirects,
      false,
      `AXLE_SPECIALIST_REDIRECTS=${falsy} must fail closed`,
    );
  }

  const on = loadConfig({
    ...baseEnv,
    AXLE_STRIP_EXCLUSIVE_TOOLS: 'true',
    AXLE_DROP_CLAIMED_BASE_CLIENTS: 'true',
    AXLE_SPECIALIST_REDIRECTS: 'true',
  });
  assert.equal(on.stripExclusiveTools, true);
  assert.equal(on.dropClaimedBaseClients, true);
  assert.equal(on.specialistRedirects, true);
});

test('stripExclusiveTools defaults false and leaves main and pack personas untouched', async () => {
  const env = await makeEnv({
    mainEntry: {
      name: 'Main',
      tools: { allow: ['read', 'gmail/*', 'planka__*'], deny: ['gateway'] },
    },
    packEntries: {
      engineering: {
        name: 'Engineering',
        tools: { allow: ['read', 'gmail/*'], deny: ['exec'] },
      },
    },
  });
  try {
    const mail = makeRow('mail', {
      dataAccess: ['workspace', 'gmail', 'gcal'],
      exclusiveDomains: ['gmail'],
    });
    await applySpecialistRegistry({
      rows: [mail],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
    });
    const agents = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'));
    assert.ok(agents.entries.main.tools.allow.includes('gmail/*'));
    assert.deepEqual(agents.entries.main.tools.deny, ['gateway']);
    assert.deepEqual(agents.entries.engineering.tools.deny, ['exec']);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('stripExclusiveTools strips main (explicit, wildcard, omitted allow), pack personas, and sibling seats, and restores cleanly on retire', async () => {
  const cases = [
    {
      name: 'explicit tools.allow',
      mainEntry: {
        name: 'Main',
        tools: {
          allow: ['read', 'gmail/*', 'gmail__gmail_search', 'mercury__mercury_status', 'planka__*'],
          deny: ['gateway'],
        },
      },
      expectAllowRemoved: ['gmail/*', 'gmail__gmail_search', 'mercury__mercury_status'],
      expectAllowKept: ['read', 'planka__*'],
    },
    {
      name: 'wildcard tools.allow ["*"]',
      mainEntry: {
        name: 'Main',
        tools: { allow: ['*'], deny: ['gateway'] },
      },
      expectAllowKept: ['*'],
    },
    {
      name: 'omitted tools.allow',
      mainEntry: {
        name: 'Main',
      },
      expectAllowOmitted: true,
    },
  ];

  for (const tc of cases) {
    const env = await makeEnv({
      mainEntry: tc.mainEntry,
      packEntries: {
        engineering: {
          name: 'Engineering',
          tools: { allow: ['read', 'gmail/*', 'mercury/*'], deny: ['exec'] },
        },
      },
    });
    try {
      const mail = makeRow('mail', {
        dataAccess: ['workspace', 'gmail', 'gcal'],
        exclusiveDomains: ['gmail'],
      });
      const accounting = makeRow('accounting', {
        dataAccess: ['workspace', 'bank'],
        exclusiveDomains: ['bank'],
      });
      const website = makeRow('website', {
        dataAccess: ['workspace'],
      });
      const triage = makeRow('triage', {
        dataAccess: ['workspace'],
        extraTools: ['gmail/gmail_search'],
      });

      await applySpecialistRegistry({
        rows: [mail, accounting, website, triage],
        overlayDir: env.overlayDir,
        workspaceDir: env.workspaceDir,
        packDir: env.packDir,
        baseConfig: env.baseConfig,
        mcpProxyPort: 8090,
        knownSkills: new Set(),
        stripExclusiveTools: true,
      });

      const agents = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'));
      const mainTools = agents.entries.main.tools;
      for (const pattern of [
        'gmail__*',
        'gmail/*',
        'gmail-mail__*',
        'gmail-mail/*',
        'mercury__*',
        'mercury/*',
        'mercury-accounting__*',
        'mercury-accounting/*',
      ]) {
        assert.ok(
          mainTools.deny.includes(pattern),
          `${tc.name}: main.tools.deny must include ${pattern}`,
        );
      }
      if (tc.expectAllowRemoved) {
        for (const removed of tc.expectAllowRemoved) {
          assert.ok(
            !mainTools.allow.includes(removed),
            `${tc.name}: main.tools.allow must strip ${removed}`,
          );
        }
      }
      if (tc.expectAllowKept) {
        for (const kept of tc.expectAllowKept) {
          assert.ok(
            mainTools.allow.includes(kept),
            `${tc.name}: main.tools.allow must keep ${kept}`,
          );
        }
      }
      if (tc.expectAllowOmitted) {
        assert.equal(mainTools.allow, undefined, 'must not invent main.tools.allow when omitted');
      }

      // Pack persona engineering keeps pack deny ("exec"). gmail is exclusive-write and the pack grants
      // gmail/*, so it keeps shared read: owner client + write/delete denied, gmail/* allow kept.
      // mercury is exclusive-all, so base + owner client are denied and the base allow is removed.
      const engTools = agents.entries.engineering.tools;
      assert.ok(engTools.deny.includes('exec'), 'pack-authored deny preserved');
      assert.ok(!engTools.deny.includes('gmail__*'), 'pack read grant on exclusive-write is kept');
      assert.ok(engTools.deny.includes('gmail-mail__*'));
      assert.ok(engTools.deny.includes('gmail__gmail_create_draft'));
      assert.ok(engTools.deny.includes('gmail__gmail_update_draft'));
      assert.ok(engTools.deny.includes('gmail__gmail_delete_draft'));
      assert.ok(!engTools.deny.includes('gmail__gmail_search'));
      assert.ok(engTools.allow.includes('gmail/*'));
      assert.ok(engTools.deny.includes('mercury__*'));
      assert.ok(engTools.deny.includes('mercury-accounting__*'));
      assert.ok(!engTools.allow.includes('mercury/*'));

      // Sibling seat without read grants (website) gets both base + owner denies
      assert.ok(agents.entries.website.tools.deny.includes('gmail__*'));
      assert.ok(agents.entries.website.tools.deny.includes('gmail-mail__*'));
      assert.ok(agents.entries.website.tools.deny.includes('mercury__*'));
      assert.ok(agents.entries.website.tools.deny.includes('mercury-accounting__*'));

      // Sibling seat WITH approved read-only extraTools on exclusive-write (triage) keeps gmail/gmail_search,
      // while owner client + write/delete tools are denied and exclusive-all (mercury) is fully denied.
      assert.ok(agents.entries.triage.tools.allow.includes('gmail/gmail_search'));
      assert.ok(!agents.entries.triage.tools.deny.includes('gmail__*'));
      assert.ok(agents.entries.triage.tools.deny.includes('gmail-mail__*'));
      assert.ok(agents.entries.triage.tools.deny.includes('gmail__gmail_create_draft'));
      assert.ok(agents.entries.triage.tools.deny.includes('gmail__gmail_delete_draft'));
      assert.ok(agents.entries.triage.tools.deny.includes('mercury__*'));

      // Owners themselves are NOT denied their own domain
      assert.ok(!agents.entries.mail.tools.deny.includes('gmail-mail__*'));
      assert.ok(agents.entries.mail.tools.deny.includes('mercury-accounting__*'));
      assert.ok(!agents.entries.accounting.tools.deny.includes('mercury-accounting__*'));
      assert.ok(agents.entries.accounting.tools.deny.includes('gmail-mail__*'));

      // specialists.local.json5 tracks managedDenies
      const idx = parseJson5(await readFile(join(env.overlayDir, SPECIALISTS_FILE), 'utf8'));
      assert.ok(Array.isArray(idx.managedDenies?.main) && idx.managedDenies.main.length > 0);
      assert.ok(
        Array.isArray(idx.managedDenies?.engineering) && idx.managedDenies.engineering.length > 0,
      );

      // Retiring mail & accounting removes ONLY sidecar-managed denies, preserves pack denies, and restores allow
      await applySpecialistRegistry({
        rows: [
          { ...mail, status: 'retired' },
          { ...accounting, status: 'retired' },
          website,
          triage,
        ],
        overlayDir: env.overlayDir,
        workspaceDir: env.workspaceDir,
        packDir: env.packDir,
        baseConfig: env.baseConfig,
        mcpProxyPort: 8090,
        knownSkills: new Set(),
        stripExclusiveTools: true,
      });
      const restored = parseJson5(
        await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'),
      );
      if (tc.expectAllowOmitted) {
        assert.equal(restored.entries.main.tools, undefined);
      } else {
        assert.deepEqual(restored.entries.main.tools.deny, ['gateway']);
        if (tc.expectAllowRemoved) {
          for (const item of tc.expectAllowRemoved) {
            assert.ok(
              restored.entries.main.tools.allow.includes(item),
              `${tc.name}: retire must restore ${item}`,
            );
          }
        }
      }
      assert.deepEqual(restored.entries.engineering.tools.deny, ['exec']);
      assert.ok(restored.entries.engineering.tools.allow.includes('gmail/*'));
      assert.ok(restored.entries.engineering.tools.allow.includes('mercury/*'));
    } finally {
      await rm(env.dir, { recursive: true, force: true });
    }
  }
});

test('dropClaimedBaseClients removes exclusive-all base MCP client only when flag is true', async () => {
  const env = await makeEnv({
    mainEntry: { name: 'Main' },
    overlayMcp: {
      mercury: { url: 'http://127.0.0.1:8090/mcp/mercury', transport: 'streamable-http' },
      gmail: { url: 'http://127.0.0.1:8090/mcp/gmail', transport: 'streamable-http' },
    },
  });
  try {
    const accounting = makeRow('accounting', {
      dataAccess: ['workspace', 'bank'],
      exclusiveDomains: ['bank'],
    });
    const mail = makeRow('mail', {
      dataAccess: ['workspace', 'gmail'],
      exclusiveDomains: ['gmail'],
    });

    // Default off keeps base mercury client
    await applySpecialistRegistry({
      rows: [accounting, mail],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
      dropClaimedBaseClients: false,
    });
    const kept = parseJson5(await readFile(join(env.overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.ok(kept.mercury, 'base mercury stays when dropClaimedBaseClients is false');
    assert.ok(kept.gmail, 'base gmail stays');

    // Enabled drops exclusive-all base mercury while preserving exclusive-write base gmail
    const droppedRes = await applySpecialistRegistry({
      rows: [accounting, mail],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
      dropClaimedBaseClients: true,
    });
    assert.equal(droppedRes.needsRestart, true);
    const after = parseJson5(await readFile(join(env.overlayDir, 'mcp.local.json5'), 'utf8'));
    assert.equal(after.mercury, undefined, 'exclusive-all base client removed');
    assert.ok(after['mercury-accounting'], 'owner per-seat client preserved');
    assert.ok(after.gmail, 'exclusive-write base client preserved for shared read crons');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('renderSpecialistDirectory fits 12 seats within 1,500 chars (including markers) and <= 95 chars/row, writes AGENTS.md and specialists/<id>.md, never TOOLS.md', async () => {
  const rows = Array.from({ length: 12 }, (_, i) =>
    makeRow(`specialist-${i + 1}`, {
      description: `Send domain ${i + 1} research, triage, drafting, and reporting work with complete context. Do not send publishing, credential changes, or unrelated departments.`,
      dataAccess: ['workspace', i % 2 === 0 ? 'gmail' : 'crm'],
      laneContract:
        i === 0
          ? {
              owns: 'Email triage, calendar availability, and unsent reply drafts.',
              doesNotOwn: 'Sending mail, Drive edits, or CRM mutations.',
              handoffRule: 'Pass thread context and constraints in one message.',
              toolPosture: 'gmail + gcal read/draft only.',
            }
          : undefined,
    }),
  );

  const dirMd = renderSpecialistDirectory(rows);
  const block = renderSpecialistDirectoryBlock(rows);
  assert.ok(
    block.length <= SPECIALIST_DIRECTORY_MAX,
    `12-seat directory block (${block.length} chars) must be <= ${SPECIALIST_DIRECTORY_MAX}`,
  );
  assert.ok(block.startsWith(`${SPECIALIST_DIRECTORY_START}\n`));
  assert.ok(block.endsWith(`${SPECIALIST_DIRECTORY_END}\n`));
  assert.match(dirMd, /Never say you lack a tool/i);
  assert.match(dirMd, /\| Seat \| Owns \| Do not send \|/);
  const tableRows = dirMd.split('\n').filter((line) => line.startsWith('| `'));
  assert.equal(tableRows.length, 12, 'all 12 seats must appear with zero silent truncation');
  for (const line of tableRows) {
    assert.ok(
      line.length <= SPECIALIST_DIRECTORY_ROW_MAX,
      `row length ${line.length} exceeds ${SPECIALIST_DIRECTORY_ROW_MAX}: ${line}`,
    );
  }
  assert.match(tableRows[0], /Email triage/);
  assert.equal(renderSpecialistDirectory([]), '');
  assert.equal(renderSpecialistDirectoryBlock([]), '');

  const detail = renderSpecialistDetailMd(rows[0]);
  assert.match(detail, /^# specialist-1/m);
  assert.match(detail, /Email triage, calendar availability/);

  const env = await makeEnv({ mainEntry: { name: 'Main' } });
  try {
    await applySpecialistRegistry({
      rows,
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
    });
    assert.equal(await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8'), block);
    assert.equal(await readFile(join(env.workspaceDir, 'AGENTS.md'), 'utf8'), block);
    await assert.rejects(() => access(join(env.workspaceDir, 'main', 'TOOLS.md')));
    await assert.rejects(() => access(join(env.workspaceDir, 'TOOLS.md')));
    assert.equal(
      await readFile(join(env.workspaceDir, 'main', 'specialists', 'specialist-1.md'), 'utf8'),
      detail,
    );

    // Retiring specialist-1 deletes its detail file cleanly and updates AGENTS.md in place
    await applySpecialistRegistry({
      rows: [{ ...rows[0], status: 'retired' }, ...rows.slice(1)],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
    });
    await assert.rejects(() =>
      access(join(env.workspaceDir, 'main', 'specialists', 'specialist-1.md')),
    );
    const updatedAgents = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.doesNotMatch(updatedAgents, /\| `specialist-1` \|/);
    assert.match(updatedAgents, /\| `specialist-2` \|/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('empty roster at migration time followed by registered specialists cleans frozen doctor --fix block and updates AGENTS.md live', async () => {
  const emptyLegacyTools = '# Specialists\n\nNo runtime specialists are active.\n';
  const legacyTableTools =
    '# Specialists\n\nNever say you lack a tool for a domain below; delegate to the owning seat. Details: specialists/<id>.md.\n\n| Seat | Owns | Do not send |\n|---|---|---|\n| `old` | Old tasks | Other domains |\n';
  const customTools = '# My local tool notes\n\n- camera: hallway\n';
  assert.equal(isSidecarToolsMd(emptyLegacyTools), true);
  assert.equal(isSidecarToolsMd(legacyTableTools), true);
  assert.equal(isSidecarToolsMd(customTools), false);

  // Doctor --fix output when AGENTS.md had no prior `## Tools` section.
  const migratedNoPriorTools =
    '# AGENTS.md — example workspace\n\n## Role\nChief of staff.\n\n## Tools\n\n### Local notes (migrated from TOOLS.md)\n\n# Specialists\n\nNo runtime specialists are active.\n';
  const cleanedNoPrior = stripLegacyMigratedSpecialistBlock(migratedNoPriorTools);
  assert.doesNotMatch(cleanedNoPrior, /No runtime specialists are active/);
  assert.doesNotMatch(cleanedNoPrior, /### Local notes \(migrated from TOOLS\.md\)/);
  assert.doesNotMatch(cleanedNoPrior, /^## Tools$/m);
  assert.match(cleanedNoPrior, /Chief of staff\./);

  // Doctor --fix output when AGENTS.md already had a custom `## Tools` section and user notes.
  const migratedWithCustomTools =
    '# AGENTS.md\n\n## Tools\n\nUse approved tools only.\n\n### Local notes (migrated from TOOLS.md)\n\nKeep SSH alias note.\n\n# Specialists\n\nNo runtime specialists are active.\n\n## Red lines\nStay safe.\n';
  const cleanedWithCustom = stripLegacyMigratedSpecialistBlock(migratedWithCustomTools);
  assert.doesNotMatch(cleanedWithCustom, /No runtime specialists are active/);
  assert.match(cleanedWithCustom, /^## Tools$/m);
  assert.match(cleanedWithCustom, /Use approved tools only\./);
  assert.match(cleanedWithCustom, /### Local notes \(migrated from TOOLS\.md\)/);
  assert.match(cleanedWithCustom, /Keep SSH alias note\./);
  assert.match(cleanedWithCustom, /## Red lines\nStay safe\./);

  // Fenced code blocks quoting the legacy text must never be stripped.
  const fencedExample =
    '# AGENTS.md\n\n## Tools\n\n### Local notes (migrated from TOOLS.md)\n\n```markdown\n# Specialists\n\nNo runtime specialists are active.\n```\n';
  assert.equal(stripLegacyMigratedSpecialistBlock(fencedExample), fencedExample);

  // Idempotency helper check
  const outlook = makeRow('outlook', {
    dataAccess: ['workspace', 'outlook'],
    exclusiveDomains: ['outlook'],
    laneContract: {
      owns: 'Email triage and calendar lookups',
      doesNotOwn: 'CRM writes',
      handoffRule: 'Pass sender and dates',
      toolPosture: 'read + draft only',
    },
  });
  const accounting = makeRow('accounting', {
    dataAccess: ['workspace', 'bank'],
    exclusiveDomains: ['bank'],
    laneContract: {
      owns: 'Invoices, bills, and bank reads',
      doesNotOwn: 'Email drafts',
      handoffRule: 'Pass period and vendor',
      toolPosture: 'bank read only',
    },
  });
  const once = syncSpecialistDirectoryInAgentsMd(migratedNoPriorTools, [outlook]);
  const twice = syncSpecialistDirectoryInAgentsMd(once, [outlook]);
  assert.equal(twice, once, 'syncSpecialistDirectoryInAgentsMd must be idempotent');

  const env = await makeEnv({ mainEntry: { name: 'Main' } });
  try {
    await mkdir(join(env.workspaceDir, 'main'), { recursive: true });
    // Main has frozen doctor --fix empty-roster block + stale sidecar TOOLS.md.
    await writeFile(join(env.workspaceDir, 'main', 'AGENTS.md'), migratedNoPriorTools);
    await writeFile(join(env.workspaceDir, 'main', 'TOOLS.md'), emptyLegacyTools);
    // Root has custom ## Tools + custom non-sidecar TOOLS.md (must be preserved).
    await writeFile(join(env.workspaceDir, 'AGENTS.md'), migratedWithCustomTools);
    await writeFile(join(env.workspaceDir, 'TOOLS.md'), customTools);

    const baseOpts = {
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
    };

    // 1. Reconcile with empty roster: frozen empty-roster block & stale sidecar TOOLS.md removed.
    await applySpecialistRegistry({ rows: [], ...baseOpts });
    const mainAfterEmpty = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.doesNotMatch(mainAfterEmpty, /No runtime specialists are active/);
    assert.doesNotMatch(mainAfterEmpty, /axle:specialist-directory/);
    assert.doesNotMatch(mainAfterEmpty, /^## Tools$/m);
    await assert.rejects(() => access(join(env.workspaceDir, 'main', 'TOOLS.md')));
    assert.equal(await readFile(join(env.workspaceDir, 'TOOLS.md'), 'utf8'), customTools);
    const rootAfterEmpty = await readFile(join(env.workspaceDir, 'AGENTS.md'), 'utf8');
    assert.match(rootAfterEmpty, /Keep SSH alias note\./);
    assert.doesNotMatch(rootAfterEmpty, /No runtime specialists are active/);

    // 2. Register outlook after empty migration: live directory appears in AGENTS.md (no TOOLS.md).
    await applySpecialistRegistry({ rows: [outlook], ...baseOpts });
    const mainWithOutlook = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.match(mainWithOutlook, /\| `outlook` \|/);
    assert.doesNotMatch(mainWithOutlook, /No runtime specialists are active/);
    await assert.rejects(() => access(join(env.workspaceDir, 'main', 'TOOLS.md')));

    // 3. Add accounting: both seats appear once with no duplicate markers.
    await applySpecialistRegistry({ rows: [outlook, accounting], ...baseOpts });
    const mainWithTwo = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.match(mainWithTwo, /\| `outlook` \|/);
    assert.match(mainWithTwo, /\| `accounting` \|/);
    assert.equal(
      mainWithTwo.split(SPECIALIST_DIRECTORY_START).length - 1,
      1,
      'single managed start marker',
    );
    assert.equal(
      mainWithTwo.split(SPECIALIST_DIRECTORY_END).length - 1,
      1,
      'single managed end marker',
    );

    // 4. Retire outlook: outlook removed, accounting stays.
    await applySpecialistRegistry({
      rows: [{ ...outlook, status: 'retired' }, accounting],
      ...baseOpts,
    });
    const mainWithOne = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.doesNotMatch(mainWithOne, /\| `outlook` \|/);
    assert.match(mainWithOne, /\| `accounting` \|/);

    // 5. Retire accounting: managed block removed cleanly, zero empty-roster text left.
    await applySpecialistRegistry({
      rows: [
        { ...outlook, status: 'retired' },
        { ...accounting, status: 'retired' },
      ],
      ...baseOpts,
    });
    const mainAfterAllRetired = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.doesNotMatch(mainAfterAllRetired, /axle:specialist-directory/);
    assert.doesNotMatch(mainAfterAllRetired, /No runtime specialists are active/);
    assert.match(mainAfterAllRetired, /Chief of staff\./);

    // 6. Direct jump: frozen doctor --fix empty-roster block -> single reconcile with [outlook].
    await writeFile(join(env.workspaceDir, 'main', 'AGENTS.md'), migratedNoPriorTools);
    await applySpecialistRegistry({ rows: [outlook], ...baseOpts });
    const mainDirectJump = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.doesNotMatch(mainDirectJump, /No runtime specialists are active/);
    assert.doesNotMatch(mainDirectJump, /### Local notes \(migrated from TOOLS\.md\)/);
    assert.match(mainDirectJump, /\| `outlook` \|/);
    assert.match(mainDirectJump, /Chief of staff\./);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('boot convergence: refreshPersonaFiles (AGENTS.md) + refreshPersonaPolicy re-injects Specialist Directory and stripped denies', async () => {
  const packAgents = {
    entries: {
      main: {
        name: 'Main',
        tools: { allow: ['read', 'outlook/*', 'planka__*'], deny: ['gateway'] },
      },
      engineering: {
        name: 'Engineering',
        tools: { allow: ['read', 'outlook/*'], deny: ['exec'] },
      },
    },
  };
  const env = await makeEnv({
    mainEntry: packAgents.entries.main,
    packEntries: { engineering: packAgents.entries.engineering },
  });
  try {
    const outlook = makeRow('outlook', {
      dataAccess: ['workspace', 'outlook'],
      exclusiveDomains: ['outlook'],
    });

    // Boot 1: sidecar injects Specialist Directory into AGENTS.md and strips outlook from main & engineering
    await applySpecialistRegistry({
      rows: [outlook],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
    });
    const dirBeforeReboot = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.match(dirBeforeReboot, /\| `outlook` \|/);
    await assert.rejects(() => access(join(env.workspaceDir, 'main', 'TOOLS.md')));

    // Simulate compose-config reboot:
    // 1) pack.refreshPersonaFiles: ["AGENTS.md"] overwrites workspace/main/AGENTS.md with fresh pack body
    await writeFile(join(env.workspaceDir, 'main', 'AGENTS.md'), '# Main pack refreshed\n');
    // 2) pack.refreshPersonaPolicy: true resets main & engineering tools from pack defaults
    const currentAgents = parseJson5(
      await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'),
    );
    currentAgents.entries.main.tools = structuredClone(packAgents.entries.main.tools);
    currentAgents.entries.engineering.tools = structuredClone(packAgents.entries.engineering.tools);
    await writeFile(
      join(env.overlayDir, 'agents.local.json5'),
      JSON.stringify(currentAgents, null, 2),
    );

    // Boot 2: native sidecar initContainer runs reconcileSpecialists() BEFORE gateway starts
    await applySpecialistRegistry({
      rows: [outlook],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
    });

    const agentsAfterBoot = await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8');
    assert.match(agentsAfterBoot, /^# Main pack refreshed/m);
    assert.match(agentsAfterBoot, /\| `outlook` \|/);
    assert.match(agentsAfterBoot, /axle:specialist-directory:start/);
    assert.match(agentsAfterBoot, /axle:specialist-directory:end/);
    const afterBoot = parseJson5(
      await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'),
    );
    assert.ok(afterBoot.entries.main.tools.deny.includes('outlook__*'));
    assert.ok(afterBoot.entries.main.tools.deny.includes('outlook-outlook__*'));
    assert.ok(!afterBoot.entries.main.tools.allow.includes('outlook/*'));
    assert.ok(afterBoot.entries.engineering.tools.deny.includes('exec'));
    // engineering's pack grants outlook/* (exclusive-write): shared read stays, writes/denied tools do not.
    assert.ok(!afterBoot.entries.engineering.tools.deny.includes('outlook__*'));
    assert.ok(afterBoot.entries.engineering.tools.deny.includes('outlook-outlook__*'));
    assert.ok(afterBoot.entries.engineering.tools.deny.includes('outlook__outlook_send_mail'));
    assert.ok(afterBoot.entries.engineering.tools.deny.includes('outlook__outlook_create_draft'));
    assert.ok(afterBoot.entries.engineering.tools.allow.includes('outlook/*'));
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('SC04: specialists.local.json5 persists single-source routing metadata and active claims', async () => {
  const env = await makeEnv({
    mainEntry: { tools: { allow: ['*'] } },
  });
  try {
    const outlook = makeRow('outlook', {
      name: 'Mail & Calendar',
      dataAccess: ['outlook'],
      exclusiveDomains: ['outlook'],
      laneContract: {
        owns: 'Email triage, drafts, and calendar lookups',
        doesNotOwn: 'CRM pipeline writes',
        handoffRule: 'Include sender and timeframe',
        toolPosture: 'read + draft only',
      },
    });
    await applySpecialistRegistry({
      rows: [outlook],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
    });
    const idx = parseJson5(await readFile(join(env.overlayDir, 'specialists.local.json5'), 'utf8'));
    assert.equal(idx.specialists.outlook.owns, 'Email triage, drafts, and calendar lookups');
    assert.equal(idx.specialists.outlook.doesNotOwn, 'CRM pipeline writes');
    assert.equal(idx.specialists.outlook.handoffRule, 'Include sender and timeframe');
    assert.deepEqual(idx.specialists.outlook.exclusiveDomains, ['outlook']);
    assert.equal(idx.claims.length, 1);
    assert.equal(idx.claims[0].ownerId, 'outlook');
    assert.equal(idx.claims[0].server, 'outlook');
    assert.equal(idx.claims[0].exclusivity, 'exclusive-write');
    assert.ok(idx.claims[0].writeTools.includes('outlook_create_draft'));
    assert.ok(idx.claims[0].deniedTools.includes('outlook_send_mail'));

    // Retiring clears claims cleanly
    await applySpecialistRegistry({
      rows: [{ ...outlook, status: 'retired' }],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
    });
    const afterRetire = parseJson5(
      await readFile(join(env.overlayDir, 'specialists.local.json5'), 'utf8'),
    );
    assert.equal(afterRetire.claims, undefined);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('pack personas keep only granted reads on exclusive-write claims (santiago-sales regression, SC10)', async () => {
  const env = await makeEnv({
    mainEntry: { name: 'Main', tools: { allow: ['read', 'gmail__gmail_search'] } },
    packEntries: {
      'santiago-sales': { name: 'Sales', tools: { allow: ['read', 'gmail__*', 'crm__*'] } },
      'reader-only': { name: 'Reader', tools: { allow: ['read', 'gmail__gmail_get_thread'] } },
      'no-mail': { name: 'No mail', tools: { allow: ['read'] } },
      'owner-scoped': { name: 'Owner scoped', tools: { allow: ['read', 'gmail-gmail__*'] } },
    },
  });
  try {
    const gmail = makeRow('gmail', {
      dataAccess: ['workspace', 'gmail', 'gcal'],
      exclusiveDomains: ['gmail'],
    });
    const opts = {
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
    };
    await applySpecialistRegistry({ rows: [gmail], ...opts });
    // A second reconcile must not lose the read grant (prior allow entries are tracked as removed).
    await applySpecialistRegistry({ rows: [gmail], ...opts });
    const agents = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'));
    const sales = agents.entries['santiago-sales'].tools;
    assert.ok(sales.allow.includes('gmail__*'), 'santiago-sales keeps gmail__* allow');
    assert.ok(!sales.deny.includes('gmail__*'));
    for (const t of [
      'gmail__gmail_create_draft',
      'gmail__gmail_update_draft',
      'gmail__gmail_delete_draft',
      'gmail-gmail__*',
    ]) {
      assert.ok(sales.deny.includes(t), `santiago-sales denies ${t}`);
    }
    const reader = agents.entries['reader-only'].tools;
    assert.ok(reader.allow.includes('gmail__gmail_get_thread'));
    assert.ok(!reader.deny.includes('gmail__*'));
    assert.ok(
      agents.entries['no-mail'].tools.deny.includes('gmail__*'),
      'no grant, no shared read',
    );
    assert.ok(
      agents.entries['owner-scoped'].tools.deny.includes('gmail__*'),
      'owner client is not a read grant',
    );
    // main is still fully stripped (it delegates to the seat).
    assert.ok(agents.entries.main.tools.deny.includes('gmail__*'));
    assert.ok(!agents.entries.main.tools.allow.includes('gmail__gmail_search'));
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('SC05 gated write visibility: fail-closed when specialistRedirects is false, visible for redirect only when true', async () => {
  const env = await makeEnv({
    mainEntry: { name: 'Main', tools: { allow: ['read', 'gmail__gmail_search'] } },
    packEntries: {
      sales: { name: 'Sales', tools: { allow: ['read', 'gmail__*', 'crm__*'], deny: ['exec'] } },
      'explicit-writer': {
        name: 'Explicit Writer',
        tools: { allow: ['read', 'gmail__gmail_search', 'gmail__gmail_create_draft'] },
      },
      'reader-only': {
        name: 'Reader Only',
        tools: { allow: ['read', 'gmail__gmail_get_thread'] },
      },
      'pack-denied-writer': {
        name: 'Pack Denied Writer',
        tools: { allow: ['read', 'gmail__*'], deny: ['gmail__gmail_create_draft'] },
      },
      'no-mail': { name: 'No Mail', tools: { allow: ['read'] } },
    },
  });
  try {
    const mail = makeRow('mail', {
      dataAccess: ['workspace', 'gmail', 'gcal'],
      exclusiveDomains: ['gmail'],
    });
    const accounting = makeRow('accounting', {
      dataAccess: ['workspace', 'bank'],
      exclusiveDomains: ['bank'],
    });
    const triage = makeRow('triage', {
      dataAccess: ['workspace'],
      extraTools: ['gmail/gmail_search'],
    });
    const website = makeRow('website', {
      dataAccess: ['workspace'],
    });
    const rows = [mail, accounting, triage, website];
    const baseOpts = {
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
    };

    // 1. Default (specialistRedirects omitted/false): MUST fail closed and deny all claimed write tools.
    await applySpecialistRegistry({ rows, ...baseOpts });
    let agents = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'));
    for (const t of [
      'gmail__gmail_create_draft',
      'gmail/gmail_create_draft',
      'gmail__gmail_update_draft',
      'gmail/gmail_update_draft',
      'gmail__gmail_delete_draft',
      'gmail/gmail_delete_draft',
      'gmail-mail__*',
      'gmail-mail/*',
      'mercury__*',
    ]) {
      assert.ok(
        agents.entries.sales.tools.deny.includes(t),
        `redirects off must deny ${t} on sales`,
      );
      assert.ok(
        agents.entries.triage.tools.deny.includes(t),
        `redirects off must deny ${t} on triage`,
      );
    }
    assert.ok(
      !agents.entries['explicit-writer'].tools.allow.includes('gmail__gmail_create_draft'),
      'redirects off strips explicit write allow',
    );
    assert.ok(
      agents.entries['explicit-writer'].tools.deny.includes('gmail__gmail_create_draft'),
      'redirects off denies explicit write tool',
    );

    // 2. Opt-in (stripExclusiveTools=true AND specialistRedirects=true): entitled non-owners see claimed
    //    write tools so policy-engine before_tool_call can return the specialist redirect.
    await applySpecialistRegistry({ rows, ...baseOpts, specialistRedirects: true });
    agents = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'));
    const sales = agents.entries.sales.tools;
    assert.ok(sales.allow.includes('gmail__*'), 'wildcard allow stays');
    assert.ok(sales.deny.includes('exec'), 'pack-authored deny preserved');
    for (const t of [
      'gmail__gmail_create_draft',
      'gmail/gmail_create_draft',
      'gmail__gmail_update_draft',
      'gmail/gmail_update_draft',
    ]) {
      assert.ok(!sales.deny.includes(t), `redirects on exposes write tool for redirect: ${t}`);
      assert.ok(
        !agents.entries.triage.tools.deny.includes(t),
        `redirects on exposes write tool for sibling redirect: ${t}`,
      );
    }
    for (const t of [
      'gmail__gmail_delete_draft',
      'gmail/gmail_delete_draft',
      'gmail-mail__*',
      'gmail-mail/*',
      'mercury__*',
      'mercury-accounting__*',
    ]) {
      assert.ok(sales.deny.includes(t), `still denied with redirects on: ${t}`);
      assert.ok(agents.entries.triage.tools.deny.includes(t), `sibling still denies: ${t}`);
    }
    assert.ok(
      !agents.entries.triage.tools.allow.includes('gmail/gmail_create_draft'),
      'single read grant on sibling does not add write tool to allow',
    );
    assert.ok(
      agents.entries['explicit-writer'].tools.allow.includes('gmail__gmail_create_draft'),
      'redirects on restores explicit write allow for redirect',
    );
    assert.ok(!agents.entries['explicit-writer'].tools.deny.includes('gmail__gmail_create_draft'));
    assert.ok(
      !agents.entries['reader-only'].tools.allow.includes('gmail__gmail_create_draft'),
      'single read grant on pack persona does not gain write allow',
    );
    assert.ok(
      agents.entries['pack-denied-writer'].tools.deny.includes('gmail__gmail_create_draft'),
      'pack-authored write deny is never removed by specialistRedirects',
    );
    assert.ok(agents.entries['no-mail'].tools.deny.includes('gmail__*'));
    assert.ok(agents.entries.website.tools.deny.includes('gmail__*'));
    assert.ok(agents.entries.main.tools.deny.includes('gmail__*'));

    // 3. Toggle back off (true -> false): claimed write tools MUST return to tools.deny (fail-closed).
    await applySpecialistRegistry({ rows, ...baseOpts, specialistRedirects: false });
    agents = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'));
    for (const t of [
      'gmail__gmail_create_draft',
      'gmail/gmail_create_draft',
      'gmail__gmail_update_draft',
      'gmail/gmail_update_draft',
    ]) {
      assert.ok(agents.entries.sales.tools.deny.includes(t), `toggle off re-denies ${t} on sales`);
      assert.ok(
        agents.entries.triage.tools.deny.includes(t),
        `toggle off re-denies ${t} on triage`,
      );
    }
    assert.ok(!agents.entries['explicit-writer'].tools.allow.includes('gmail__gmail_create_draft'));
    assert.ok(agents.entries['explicit-writer'].tools.deny.includes('gmail__gmail_create_draft'));
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('SC05 cross-package: policy-engine redirects exposed non-owner write tools from sidecar specialists.local.json5', {
  skip: !policyRedirectPresent && 'policy-engine not in this checkout',
}, async () => {
  const { decideSpecialistRedirect, resetCache } = require(fileURLToPath(policyRedirectUrl));
  const env = await makeEnv({
    mainEntry: { name: 'Main', tools: { allow: ['read'] } },
    packEntries: {
      sales: { name: 'Sales', tools: { allow: ['read', 'gmail__*'] } },
    },
  });
  try {
    const mail = makeRow('mail', {
      dataAccess: ['workspace', 'gmail', 'gcal'],
      exclusiveDomains: ['gmail'],
    });
    await applySpecialistRegistry({
      rows: [mail],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
      specialistRedirects: true,
    });

    const specialistsPath = join(env.overlayDir, SPECIALISTS_FILE);
    resetCache();
    const redirectOn = { specialistRedirects: true, specialistsPath };
    const writeDecision = decideSpecialistRedirect(
      'gmail__gmail_create_draft',
      'sales',
      'agent:sales:main',
      redirectOn,
    );
    assert.equal(writeDecision.redirect, true);
    assert.equal(writeDecision.ownerId, 'mail');
    assert.match(writeDecision.reason, /specialist "mail"/);
    assert.match(writeDecision.reason, /delegate_to_specialist\(specialist="mail"/);
    assert.equal(
      decideSpecialistRedirect('gmail__gmail_search', 'sales', 'agent:sales:main', redirectOn)
        .redirect,
      false,
    );
    assert.equal(
      decideSpecialistRedirect('gmail__gmail_create_draft', 'mail', 'agent:mail:main', redirectOn)
        .redirect,
      false,
    );
    assert.equal(
      decideSpecialistRedirect('gmail__gmail_create_draft', 'sales', 'agent:sales:main', {
        specialistRedirects: false,
        specialistsPath,
      }).redirect,
      false,
      'policy-engine does not block when specialistRedirects=false, so sidecar must fail closed',
    );
  } finally {
    resetCache();
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('SC05 outlook exclusive-write exposes draft writes only when redirects on and keeps deniedTools stripped', async () => {
  const env = await makeEnv({
    mainEntry: { name: 'Main', tools: { allow: ['read', 'outlook/*'] } },
    packEntries: {
      engineering: { name: 'Engineering', tools: { allow: ['read', 'outlook/*'], deny: ['exec'] } },
    },
  });
  try {
    const outlook = makeRow('outlook', {
      dataAccess: ['workspace', 'outlook'],
      exclusiveDomains: ['outlook'],
    });
    const baseOpts = {
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
    };

    await applySpecialistRegistry({ rows: [outlook], ...baseOpts, specialistRedirects: false });
    let eng = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8')).entries
      .engineering.tools;
    assert.ok(eng.deny.includes('outlook__outlook_create_draft'));
    assert.ok(eng.deny.includes('outlook/outlook_create_draft'));
    assert.ok(eng.deny.includes('outlook__outlook_send_mail'));

    await applySpecialistRegistry({ rows: [outlook], ...baseOpts, specialistRedirects: true });
    const agents = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'));
    eng = agents.entries.engineering.tools;
    assert.ok(!eng.deny.includes('outlook__outlook_create_draft'));
    assert.ok(!eng.deny.includes('outlook/outlook_create_draft'));
    assert.ok(!eng.deny.includes('outlook__outlook_update_draft'));
    for (const t of [
      'outlook-outlook__*',
      'outlook-outlook/*',
      'outlook__outlook_send_mail',
      'outlook/outlook_send_mail',
      'outlook__outlook_cancel_event',
      'outlook__outlook_create_event',
      'outlook__outlook_update_event',
      'outlook__outlook_save_attachment_to_sharepoint',
    ]) {
      assert.ok(eng.deny.includes(t), `outlook denied/owner tool must remain denied: ${t}`);
    }
    assert.ok(agents.entries.main.tools.deny.includes('outlook__*'));
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('reconcileSpecialists and reconcile-specialists handler forward specialistRedirects flag fail-closed', async () => {
  const env = await makeEnv({
    mainEntry: { name: 'Main', tools: { allow: ['read'] } },
    packEntries: {
      sales: { name: 'Sales', tools: { allow: ['read', 'gmail__*'] } },
    },
  });
  try {
    const mail = makeRow('mail', {
      dataAccess: ['workspace', 'gmail', 'gcal'],
      exclusiveDomains: ['gmail'],
    });
    const controlApi = {
      enabled: true,
      async getSpecialists() {
        return { specialists: [mail] };
      },
    };
    const common = {
      controlApi,
      overlayDir: env.overlayDir,
      packDir: env.packDir,
      workspaceDir: env.workspaceDir,
      baseConfig: env.baseConfig,
      floor: { enabled: false },
      mcpProxyPort: 8090,
      knownSkills: new Set(),
      stripExclusiveTools: true,
    };

    // reconcileSpecialists defaults specialistRedirects=false (fail-closed)
    await reconcileSpecialists(common);
    let sales = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8'))
      .entries.sales.tools;
    assert.ok(sales.deny.includes('gmail__gmail_create_draft'));

    // reconcileSpecialists with specialistRedirects=true exposes writes
    await reconcileSpecialists({ ...common, specialistRedirects: true });
    sales = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8')).entries
      .sales.tools;
    assert.ok(!sales.deny.includes('gmail__gmail_create_draft'));

    // createHandlers('reconcile-specialists') forwards cfg.specialistRedirects=false -> re-denies
    const baseDir = join(env.dir, 'base');
    await mkdir(baseDir, { recursive: true });
    await writeFile(join(baseDir, 'openclaw.json'), JSON.stringify(env.baseConfig));
    const makeHandler = (specialistRedirects) =>
      createHandlers({
        config: {
          overlayDir: env.overlayDir,
          stateDir: env.dir,
          layers: { base: baseDir, pack: join(env.packDir, 'pack.yaml') },
          mcp: { proxyPort: 8090 },
          stripExclusiveTools: true,
          dropClaimedBaseClients: false,
          specialistRedirects,
          restart: { mode: 'external' },
        },
        state: {},
        gateway: {
          rpc: { enabled: false },
          async waitForIdle() {
            return { idle: true };
          },
        },
        controlApi,
        backup: null,
        restart: async () => ({}),
      })['reconcile-specialists'];

    await makeHandler(false)();
    sales = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8')).entries
      .sales.tools;
    assert.ok(
      sales.deny.includes('gmail__gmail_create_draft'),
      'handler with specialistRedirects=false must keep write tools denied',
    );

    await makeHandler(true)();
    sales = parseJson5(await readFile(join(env.overlayDir, 'agents.local.json5'), 'utf8')).entries
      .sales.tools;
    assert.ok(
      !sales.deny.includes('gmail__gmail_create_draft'),
      'handler with specialistRedirects=true must expose write tools for redirect',
    );
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('syncSpecialistDirectoryInAgentsMd drops only stray/orphan markers and preserves user content and fenced examples', () => {
  const outlook = makeRow('outlook', {
    dataAccess: ['workspace', 'outlook'],
    exclusiveDomains: ['outlook'],
    laneContract: {
      owns: 'Email triage and calendar lookups',
      doesNotOwn: 'CRM writes',
      handoffRule: 'Pass sender and dates',
      toolPosture: 'read + draft only',
    },
  });
  const block = renderSpecialistDirectoryBlock([outlook]);

  // 1. Orphan start marker + user notes: reconcile 1 drops ONLY the stray start marker,
  // appends the well-formed block; reconcile 2 is idempotent and user notes survive.
  const orphanStart = `# AGENTS.md\n\n${SPECIALIST_DIRECTORY_START}\n\n## My notes\nKeep me.\n`;
  const r1 = syncSpecialistDirectoryInAgentsMd(orphanStart, [outlook]);
  const r2 = syncSpecialistDirectoryInAgentsMd(r1, [outlook]);
  assert.equal(r2, r1, 'second reconcile must be idempotent');
  assert.match(r2, /## My notes\nKeep me\./);
  assert.match(r2, /\| `outlook` \|/);
  assert.equal(r2.split(SPECIALIST_DIRECTORY_START).length - 1, 1);
  assert.equal(r2.split(SPECIALIST_DIRECTORY_END).length - 1, 1);

  // 2. Orphan start marker + user notes + real well-formed block later:
  // drops only the orphan start marker, preserves user notes, replaces real block in place.
  const orphanBeforeReal = `# AGENTS.md\n\n${SPECIALIST_DIRECTORY_START}\n\n## My notes\nKeep me.\n\n${block}`;
  const fixedBeforeReal = syncSpecialistDirectoryInAgentsMd(orphanBeforeReal, [outlook]);
  assert.match(fixedBeforeReal, /## My notes\nKeep me\./);
  assert.equal(fixedBeforeReal.split(SPECIALIST_DIRECTORY_START).length - 1, 1);
  assert.equal(fixedBeforeReal.split(SPECIALIST_DIRECTORY_END).length - 1, 1);

  // 3. Non-well-formed start/end pair wrapping user notes: drops only the two marker lines.
  const userInsideMarkers = `# AGENTS.md\n\n${SPECIALIST_DIRECTORY_START}\n\n## My notes\nKeep me.\n\n${SPECIALIST_DIRECTORY_END}\n`;
  const cleanedEmpty = syncSpecialistDirectoryInAgentsMd(userInsideMarkers, []);
  assert.equal(cleanedEmpty, '# AGENTS.md\n\n## My notes\nKeep me.\n');
  const cleanedWithRow = syncSpecialistDirectoryInAgentsMd(userInsideMarkers, [outlook]);
  assert.match(cleanedWithRow, /## My notes\nKeep me\./);
  assert.match(cleanedWithRow, /\| `outlook` \|/);
  assert.equal(cleanedWithRow.split(SPECIALIST_DIRECTORY_START).length - 1, 1);

  // 4. Orphan end marker alone: drops only that line.
  const orphanEnd = `# AGENTS.md\n\n${SPECIALIST_DIRECTORY_END}\n\n## Keep\nStill here.\n`;
  assert.equal(
    syncSpecialistDirectoryInAgentsMd(orphanEnd, []),
    '# AGENTS.md\n\n## Keep\nStill here.\n',
  );

  // 5. Foreign heading injected inside an otherwise-looking managed block: never deletes notes.
  const corruptedManaged =
    `# AGENTS.md\n\n${SPECIALIST_DIRECTORY_START}\n## Specialists\n\n` +
    `| Seat | Owns | Do not send |\n|---|---|---|\n| \`old\` | Old | Other |\n\n` +
    `## My notes\nDo not delete.\n${SPECIALIST_DIRECTORY_END}\n`;
  const afterCorrupted = syncSpecialistDirectoryInAgentsMd(corruptedManaged, [outlook]);
  assert.match(afterCorrupted, /## My notes\nDo not delete\./);
  assert.match(afterCorrupted, /\| `outlook` \|/);

  // 6. Fenced code blocks (``` and ~~~) containing full or orphan marker text are untouched.
  for (const fence of ['```', '~~~']) {
    const fencedDoc = `# AGENTS.md\n\n${fence}markdown\n${block}${fence}\n`;
    assert.equal(
      syncSpecialistDirectoryInAgentsMd(fencedDoc, []),
      fencedDoc,
      `${fence} fenced marker example must be untouched with empty roster`,
    );
    const fencedWithReal = syncSpecialistDirectoryInAgentsMd(fencedDoc, [outlook]);
    assert.ok(
      fencedWithReal.includes(`${fence}markdown\n${block}${fence}`),
      `${fence} fenced example must survive adding real block`,
    );
    assert.equal(fencedWithReal.split(SPECIALIST_DIRECTORY_START).length - 1, 2);
    const fencedAfterRetire = syncSpecialistDirectoryInAgentsMd(fencedWithReal, []);
    assert.equal(fencedAfterRetire, fencedDoc);

    const fencedOrphan = `# AGENTS.md\n\n${fence}markdown\n${SPECIALIST_DIRECTORY_START}\n${fence}\n`;
    assert.equal(syncSpecialistDirectoryInAgentsMd(fencedOrphan, []), fencedOrphan);
  }
});

test('syncSpecialistDirectoryInAgentsMd and syncAgentsMdFile are idempotent when user content follows the managed block', async () => {
  const outlook = makeRow('outlook', {
    dataAccess: ['workspace', 'outlook'],
    exclusiveDomains: ['outlook'],
    laneContract: {
      owns: 'Email triage and calendar lookups',
      doesNotOwn: 'CRM writes',
      handoffRule: 'Pass sender and dates',
      toolPosture: 'read + draft only',
    },
  });
  const accounting = makeRow('accounting', {
    dataAccess: ['workspace', 'bank'],
    exclusiveDomains: ['bank'],
    laneContract: {
      owns: 'Invoices, bills, and bank reads',
      doesNotOwn: 'Email drafts',
      handoffRule: 'Pass period and vendor',
      toolPosture: 'bank read only',
    },
  });
  const block = renderSpecialistDirectoryBlock([outlook]);

  // 1. User notes after the managed block: repeated syncs must not grow trailing newlines.
  const withTrailingNotes = `# AGENTS.md\n\n${block}\n## After notes\nKeep me.\n`;
  const pass1 = syncSpecialistDirectoryInAgentsMd(withTrailingNotes, [outlook]);
  assert.equal(pass1, withTrailingNotes, 'canonical file with trailing notes must not change');
  const pass2 = syncSpecialistDirectoryInAgentsMd(pass1, [outlook]);
  assert.equal(pass2, pass1, 'second sync with trailing notes must be idempotent');
  assert.equal(pass2.endsWith('\n\n'), false, 'must not leave extra trailing blank lines');

  // Updating the active roster with trailing notes stays idempotent across passes.
  const updated1 = syncSpecialistDirectoryInAgentsMd(pass2, [outlook, accounting]);
  const updated2 = syncSpecialistDirectoryInAgentsMd(updated1, [outlook, accounting]);
  assert.equal(updated2, updated1, 'roster update with trailing notes must be idempotent');
  assert.ok(updated2.endsWith('## After notes\nKeep me.\n'));
  assert.equal(updated2.endsWith('\n\n'), false);

  // Retiring all specialists leaves clean single trailing newline and is idempotent.
  const retired1 = syncSpecialistDirectoryInAgentsMd(updated2, []);
  assert.equal(retired1, '# AGENTS.md\n\n## After notes\nKeep me.\n');
  const retired2 = syncSpecialistDirectoryInAgentsMd(retired1, []);
  assert.equal(retired2, retired1, 'reconcile after retiring all specialists must be idempotent');

  // 2. Managed block at top of file with only trailing user content.
  const onlyAfter = `${block}\n## Tail notes\nStay.\n`;
  assert.equal(syncSpecialistDirectoryInAgentsMd(onlyAfter, [outlook]), onlyAfter);
  const onlyAfterRetired1 = syncSpecialistDirectoryInAgentsMd(onlyAfter, []);
  assert.equal(onlyAfterRetired1, '## Tail notes\nStay.\n');
  assert.equal(syncSpecialistDirectoryInAgentsMd(onlyAfterRetired1, []), onlyAfterRetired1);

  // 3. Indented user content immediately following the managed block preserves indentation.
  const withIndentedAfter = `# AGENTS.md\n\n${block}\n    indented line 1\n    indented line 2\n`;
  const indented1 = syncSpecialistDirectoryInAgentsMd(withIndentedAfter, [outlook]);
  const indented2 = syncSpecialistDirectoryInAgentsMd(indented1, [outlook]);
  assert.equal(indented1, withIndentedAfter);
  assert.equal(indented2, indented1);
  const indentedRetired = syncSpecialistDirectoryInAgentsMd(indented2, []);
  assert.equal(indentedRetired, '# AGENTS.md\n\n    indented line 1\n    indented line 2\n');
  assert.equal(syncSpecialistDirectoryInAgentsMd(indentedRetired, []), indentedRetired);

  // 4. File-level syncAgentsMdFile reports changed: false on second pass and after retire.
  const dir = await mkdtemp(join(tmpdir(), 'axle-agents-trailing-'));
  const filePath = join(dir, 'AGENTS.md');
  try {
    await writeFile(filePath, `# AGENTS.md\n\n${block}\n## After notes\nKeep me.\n\n`);
    const first = await syncAgentsMdFile(filePath, [outlook]);
    assert.equal(first.changed, true, 'normalizes pre-existing extra trailing blank line');
    const afterFirst = await readFile(filePath, 'utf8');
    assert.equal(afterFirst, withTrailingNotes);

    const second = await syncAgentsMdFile(filePath, [outlook]);
    assert.equal(second.changed, false, 'second file sync must report no change');
    assert.equal(await readFile(filePath, 'utf8'), afterFirst);

    const retireFirst = await syncAgentsMdFile(filePath, []);
    assert.equal(retireFirst.changed, true, 'retiring all specialists removes managed block');
    const afterRetire = await readFile(filePath, 'utf8');
    assert.equal(afterRetire, '# AGENTS.md\n\n## After notes\nKeep me.\n');

    const retireSecond = await syncAgentsMdFile(filePath, []);
    assert.equal(retireSecond.changed, false, 'second sync after retire must report no change');
    assert.equal(await readFile(filePath, 'utf8'), afterRetire);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncAgentsMdFile writes atomically in the same directory, preserves file mode, and retries on concurrent edits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'axle-agents-atomic-'));
  const filePath = join(dir, 'AGENTS.md');
  const outlook = makeRow('outlook', { dataAccess: ['workspace', 'outlook'] });
  try {
    // Mode preservation + same-dir temp file + no leftover temp files.
    for (const mode of [0o600, 0o644]) {
      await writeFile(filePath, '# Initial AGENTS.md\n', { mode });
      await chmod(filePath, mode);
      let sawTmpInSameDir = false;
      let originalIntactBeforeRename = false;
      const res = await syncAgentsMdFile(filePath, [outlook], {
        beforeRename: async ({ tmp }) => {
          sawTmpInSameDir = dirname(tmp) === dirname(filePath);
          originalIntactBeforeRename =
            (await readFile(filePath, 'utf8')) === '# Initial AGENTS.md\n';
        },
      });
      assert.equal(res.changed, true);
      assert.equal(res.attempts, 1);
      assert.equal(sawTmpInSameDir, true, 'temp file must live in the same directory');
      assert.equal(originalIntactBeforeRename, true, 'target must remain intact before rename');
      const st = await stat(filePath);
      assert.equal(st.mode & 0o777, mode, `file mode ${mode.toString(8)} must be preserved`);
      assert.deepEqual(await readdir(dir), ['AGENTS.md'], 'no temp files left behind');
    }

    // Concurrent edit landing between read and rename triggers retry and preserves the edit.
    await writeFile(filePath, '# Base\n', { mode: 0o640 });
    await chmod(filePath, 0o640);
    const resRetry = await syncAgentsMdFile(filePath, [outlook], {
      beforeRename: async ({ attempt }) => {
        if (attempt === 0) {
          await writeFile(filePath, '# Base\n\n## Concurrent note\nSaved by agent.\n');
        }
      },
    });
    assert.equal(resRetry.changed, true);
    assert.equal(resRetry.attempts, 2);
    const merged = await readFile(filePath, 'utf8');
    assert.match(merged, /## Concurrent note\nSaved by agent\./);
    assert.match(merged, /\| `outlook` \|/);
    assert.deepEqual(await readdir(dir), ['AGENTS.md']);

    // Persistent concurrent edits exhaust retries cleanly without clobbering or leaving tmp files.
    await writeFile(filePath, '# Start\n');
    let counter = 0;
    const resSkipped = await syncAgentsMdFile(filePath, [outlook], {
      maxRetries: 2,
      beforeRename: async () => {
        counter += 1;
        await writeFile(filePath, `# External edit ${counter}\n`);
      },
    });
    assert.equal(resSkipped.changed, false);
    assert.equal(resSkipped.skippedConcurrent, true);
    assert.equal(await readFile(filePath, 'utf8'), '# External edit 2\n');
    assert.deepEqual(await readdir(dir), ['AGENTS.md']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stripLegacyMigratedSpecialistBlock is surgical (preserves CRLF, fenced blank lines, and unrelated empty ## Tools headings)', () => {
  const doc =
    '# AGENTS.md\r\n' +
    '\r\n' +
    '## Tools\r\n' +
    '\r\n' +
    '## Code sample\r\n' +
    '\r\n' +
    '```text\r\n' +
    'line 1\r\n' +
    '\r\n' +
    '\r\n' +
    '\r\n' +
    'line 2\r\n' +
    '```\r\n' +
    '\r\n' +
    '## Tools\r\n' +
    '\r\n' +
    '### Local notes (migrated from TOOLS.md)\r\n' +
    '\r\n' +
    '# Specialists\r\n' +
    '\r\n' +
    'No runtime specialists are active.\r\n' +
    '\r\n' +
    '## End\r\n' +
    'Done.\r\n';
  const expected =
    '# AGENTS.md\r\n' +
    '\r\n' +
    '## Tools\r\n' +
    '\r\n' +
    '## Code sample\r\n' +
    '\r\n' +
    '```text\r\n' +
    'line 1\r\n' +
    '\r\n' +
    '\r\n' +
    '\r\n' +
    'line 2\r\n' +
    '```\r\n' +
    '\r\n' +
    '## End\r\n' +
    'Done.\r\n';
  assert.equal(stripLegacyMigratedSpecialistBlock(doc), expected);
});

test('truncated legacy directory (+N more footer) is recognised in TOOLS.md and fully stripped from AGENTS.md', async () => {
  const header =
    '# Specialists\n\nNever say you lack a tool for a domain below; delegate to the owning seat. Details: specialists/<id>.md.\n\n| Seat | Owns | Do not send |\n|---|---|---|\n| `old` | Old tasks | Other domains |';
  const truncatedDirect = `${header}\n(+3 more; see specialists/)\n`;
  const truncatedBlank = `${header}\n\n(+3 more; see specialists/)\n`;
  assert.equal(isSidecarToolsMd(truncatedDirect), true);
  assert.equal(isSidecarToolsMd(truncatedBlank), true);

  for (const legacy of [truncatedDirect, truncatedBlank]) {
    const migrated = `# AGENTS.md\n\n## Tools\n\n### Local notes (migrated from TOOLS.md)\n\n${legacy}`;
    const cleaned = stripLegacyMigratedSpecialistBlock(migrated);
    assert.doesNotMatch(cleaned, /specialists\//);
    assert.doesNotMatch(cleaned, /\(\+3 more/);
    assert.doesNotMatch(cleaned, /### Local notes \(migrated from TOOLS\.md\)/);
    assert.doesNotMatch(cleaned, /^## Tools$/m);
    assert.equal(cleaned, '# AGENTS.md\n');
  }

  const env = await makeEnv({ mainEntry: { name: 'Main' } });
  try {
    await mkdir(join(env.workspaceDir, 'main'), { recursive: true });
    await writeFile(join(env.workspaceDir, 'main', 'TOOLS.md'), truncatedDirect);
    await writeFile(
      join(env.workspaceDir, 'main', 'AGENTS.md'),
      `# AGENTS.md\n\n## Tools\n\n### Local notes (migrated from TOOLS.md)\n\n${truncatedDirect}`,
    );
    await applySpecialistRegistry({
      rows: [],
      overlayDir: env.overlayDir,
      workspaceDir: env.workspaceDir,
      packDir: env.packDir,
      baseConfig: env.baseConfig,
      mcpProxyPort: 8090,
      knownSkills: new Set(),
    });
    await assert.rejects(() => access(join(env.workspaceDir, 'main', 'TOOLS.md')));
    assert.equal(
      await readFile(join(env.workspaceDir, 'main', 'AGENTS.md'), 'utf8'),
      '# AGENTS.md\n',
    );
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
