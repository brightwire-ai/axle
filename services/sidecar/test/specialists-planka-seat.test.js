// Per-seat Planka identity (runtime-specialists D13): the sidecar projects the seat's own Planka client only while
// the Control API reports that seat active, with the seat's persona header, and removes it the moment it is not.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson5 } from '../src/json5.js';
import { applySpecialistRegistry, toolsFor } from '../src/specialists.js';

function row(seatStatus, over = {}) {
  return {
    id: 'marketing',
    status: 'active',
    plankaSeat: seatStatus
      ? { status: seatStatus, boards: ['101'], username: 'seat_marketing' }
      : null,
    spec: {
      id: 'marketing',
      name: 'Marketing',
      description: 'Website and campaigns for this spoke',
      instructions:
        'You write and review this spoke website and campaigns. Read the files before you draft.',
      skills: [],
      dataAccess: ['workspace'],
      modelTier: 'plan',
      canSpawn: [],
      extraTools: [],
      plankaSeat: { boards: ['101'] },
      ...over,
    },
  };
}

async function tree() {
  const dir = await mkdtemp(join(tmpdir(), 'seat-'));
  const overlayDir = join(dir, 'overlay');
  await fs.mkdir(overlayDir);
  await fs.writeFile(
    join(overlayDir, 'agents.local.json5'),
    JSON.stringify({ entries: { main: { name: 'Main', subagents: { allowAgents: [] } } } }),
  );
  return { dir, overlayDir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const apply = (t, rows, mcpProxyPort = 8090) =>
  applySpecialistRegistry({
    rows,
    overlayDir: t.overlayDir,
    baseConfig: {
      agents: { ownership: 'explicit' },
      mcp: { servers: { planka: { url: 'http://planka' } } },
    },
    floor: { enabled: false },
    mcpProxyPort,
  });
const read = async (t, f) =>
  parseJson5(await fs.readFile(join(t.overlayDir, f), 'utf8').catch(() => '{}'));

const OWN_SEAT_TOOLS = [
  'planka-marketing__planka_create_card',
  'planka-marketing__planka_create_comment',
  'planka-marketing__planka_get_card',
  'planka-marketing__planka_list_lists',
  'planka-marketing__planka_move_card',
  'planka-marketing__planka_status',
];

test('an active seat gets its own loopback planka client with its persona header and the six seat tools', async () => {
  const t = await tree();
  try {
    const result = await apply(t, [row('active')]);
    const mcp = await read(t, 'mcp.local.json5');
    assert.deepEqual(mcp['planka-marketing'], {
      url: 'http://127.0.0.1:8090/mcp/planka',
      transport: 'streamable-http',
      headers: { 'X-Axle-Persona': 'marketing' },
    });
    assert.equal(result.needsRestart, true, 'a new MCP client needs a restart between turns');
    const allow = (await read(t, 'agents.local.json5')).entries.marketing.tools.allow;
    assert.deepEqual(
      allow.filter((x) => x.startsWith('planka-')),
      OWN_SEAT_TOOLS,
    );
    assert.ok(allow.includes('planka__planka_list_cards'), 'shared tenant reads unchanged');
    assert.ok(
      !(await read(t, 'agents.local.json5')).entries.main.tools?.allow?.some?.((x) =>
        x.startsWith('planka-marketing'),
      ),
      'main does not get the seat client',
    );
  } finally {
    await t.cleanup();
  }
});

test('no client while provisioning, failed or revoked, or when the live spec no longer holds the seat', async () => {
  for (const r of [
    row(null),
    row('provisioning'),
    row('failed'),
    row('revoked'),
    row('disabled'),
    row('conflict'),
    row('active', { plankaSeat: null }),
  ]) {
    const t = await tree();
    try {
      await apply(t, [r]);
      assert.equal((await read(t, 'mcp.local.json5'))['planka-marketing'], undefined);
      assert.ok(
        !(await read(t, 'agents.local.json5')).entries.marketing.tools.allow.some((x) =>
          x.startsWith('planka-'),
        ),
      );
    } finally {
      await t.cleanup();
    }
  }
  assert.ok(
    !toolsFor(row('active').spec).some((x) => x.startsWith('planka-')),
    'toolsFor without the active flag adds nothing',
  );
});

test('no own-client grants when the mcp proxy port is missing', async () => {
  const t = await tree();
  try {
    await apply(t, [row('active')], 0);
    assert.equal((await read(t, 'mcp.local.json5'))['planka-marketing'], undefined);
    assert.ok(
      !(await read(t, 'agents.local.json5')).entries.marketing.tools.allow.some((x) =>
        x.startsWith('planka-'),
      ),
    );
    assert.ok(
      (await read(t, 'agents.local.json5')).entries.marketing.tools.allow.includes(
        'planka__planka_get_card',
      ),
      'shared reads still projected',
    );
  } finally {
    await t.cleanup();
  }
});

test('revoke and retire remove the client that was projected', async () => {
  for (const next of [row('revoked'), { ...row('active'), status: 'retired' }]) {
    const t = await tree();
    try {
      await apply(t, [row('active')]);
      const result = await apply(t, [next]);
      assert.equal((await read(t, 'mcp.local.json5'))['planka-marketing'], undefined);
      assert.equal(result.needsRestart, true);
    } finally {
      await t.cleanup();
    }
  }
});
