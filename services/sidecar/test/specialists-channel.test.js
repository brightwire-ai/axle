// Peer route for a runtime specialist's bound channel (runtime-specialists-plan D10, Casey 2026-11-01).

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GatewayRpc } from '../src/gateway.js';
import { parseJson5 } from '../src/json5.js';
import { applyOverlayPatch, validatePatch } from '../src/overlay.js';
import { applySpecialistRegistry, BINDINGS_FILE, channelRoute } from '../src/specialists.js';

const TEAMS_ID = '19:a1b2c3d4e5f6@thread.tacv2';
// Built, not a literal: a 26-character id literal trips the gitleaks mattermost-access-token rule.
const MM_ID = 'mmchan'.padEnd(26, '0');
const MAIN_ROUTE = {
  type: 'route',
  agentId: 'main',
  match: { channel: 'msteams', accountId: 'default' },
};
const CHANNEL = { provider: 'msteams', id: TEAMS_ID, kind: 'channel', label: '#marketing' };

function row(over = {}, status = 'active') {
  return {
    id: over.id || 'marketing',
    status,
    spec: {
      id: 'marketing',
      name: 'Marketing',
      description: 'Send website drafts. Do not send legal work.',
      delegate: 'Send campaign drafts. Do not send contracts.',
      instructions: 'You write and review this spoke website and campaigns.',
      skills: [],
      dataAccess: ['workspace'],
      modelTier: 'plan',
      modelTail: 'litellm/default',
      canSpawn: [],
      extraTools: [],
      channel: CHANNEL,
      ...over,
    },
  };
}

async function tree(bindings = [MAIN_ROUTE]) {
  const dir = await mkdtemp(join(tmpdir(), 'spec-channel-'));
  const overlayDir = join(dir, 'overlay');
  const packDir = join(dir, 'pack');
  const workspaceDir = join(dir, 'workspace');
  await fs.mkdir(overlayDir);
  await fs.mkdir(join(packDir, 'defaults'), { recursive: true });
  await fs.writeFile(
    join(packDir, 'defaults', 'agents.local.json5'),
    JSON.stringify({
      entries: {
        main: { name: 'Main', subagents: { allowAgents: ['engineering'] } },
        engineering: { name: 'Eng' },
        reviewer: { name: 'Rev' },
      },
    }),
  );
  await fs.writeFile(
    join(overlayDir, 'agents.local.json5'),
    JSON.stringify({ entries: { main: { name: 'Main' }, engineering: { name: 'Eng' } } }),
  );
  await fs.writeFile(join(overlayDir, BINDINGS_FILE), JSON.stringify(bindings));
  const baseConfig = { agents: { ownership: 'explicit' } };
  const run = (rows, verifyChannel) =>
    applySpecialistRegistry({ rows, overlayDir, packDir, workspaceDir, baseConfig, verifyChannel });
  const routes = async () => parseJson5(await fs.readFile(join(overlayDir, BINDINGS_FILE), 'utf8'));
  return {
    dir,
    overlayDir,
    workspaceDir,
    run,
    routes,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('a verified channel becomes a peer route on the default account, before main, and needs a restart', async () => {
  const t = await tree();
  try {
    const seen = [];
    const out = await t.run([row()], async (ch) => {
      seen.push(ch.id);
      return true;
    });
    assert.deepEqual(seen, [TEAMS_ID]);
    assert.deepEqual(out.channels, { marketing: { state: 'bound' } });
    assert.equal(out.bindingsChanged, true);
    assert.equal(out.needsRestart, true);
    const routes = await t.routes();
    assert.deepEqual(routes[0], channelRoute('marketing', CHANNEL));
    assert.equal(routes[0].match.accountId, 'default', 'same bot as main');
    assert.deepEqual(routes[1], MAIN_ROUTE, "main's account route is untouched");
    const soul = await fs.readFile(join(t.workspaceDir, 'marketing', 'SOUL.md'), 'utf8');
    assert.match(soul, /People reach you directly in Teams #marketing/);
    assert.match(soul, /— Marketing/);
    assert.match(soul, /delegated Microsoft Graph identity/);
    const identity = await fs.readFile(join(t.workspaceDir, 'marketing', 'IDENTITY.md'), 'utf8');
    assert.match(identity, /end every reply with — Marketing/);
    const md = await fs.readFile(join(t.workspaceDir, 'main', 'SPECIALISTS.md'), 'utf8');
    assert.match(md, /Channel: Teams #marketing \(bound to this seat\)/);
    // A second reconcile is a no-op: no re-check, no restart.
    const again = await t.run([row()], async () => {
      throw new Error('must not be called for a live route');
    });
    assert.equal(again.bindingsChanged, false);
    assert.equal(again.needsRestart, false);
    assert.equal(again.channels.marketing.state, 'bound');
  } finally {
    await t.cleanup();
  }
});

test('a channel the bot has not seen stays unbound and the seat keeps the backplane soul', async () => {
  const t = await tree();
  try {
    const out = await t.run([row()], async () => false);
    assert.equal(out.channels.marketing.state, 'unverified');
    assert.match(out.channels.marketing.reason, /no conversation in this channel/);
    assert.equal(out.bindingsChanged, false);
    assert.deepEqual(await t.routes(), [MAIN_ROUTE]);
    const soul = await fs.readFile(join(t.workspaceDir, 'marketing', 'SOUL.md'), 'utf8');
    assert.match(soul, /People talk to main\. You do not post in chat channels\./);
    const md = await fs.readFile(join(t.workspaceDir, 'main', 'SPECIALISTS.md'), 'utf8');
    assert.doesNotMatch(md, /Channel:/);
    // No verifier (gateway RPC off) fails closed too.
    const off = await t.run([row()], null);
    assert.equal(off.channels.marketing.state, 'unverified');
    const err = await t.run([row()], async () => {
      throw new Error('rpc down');
    });
    assert.match(err.channels.marketing.reason, /could not be read/);
  } finally {
    await t.cleanup();
  }
});

test('a channel already routed to main or a pack seat is a conflict and nothing is overwritten', async () => {
  for (const owner of ['main', 'reviewer']) {
    const existing = {
      type: 'route',
      agentId: owner,
      match: {
        channel: 'msteams',
        accountId: 'default',
        peer: { kind: 'channel', id: TEAMS_ID.toUpperCase() },
      },
    };
    const t = await tree([existing, MAIN_ROUTE]);
    try {
      const out = await t.run([row()], async () => true);
      assert.equal(out.channels.marketing.state, 'conflict');
      assert.match(out.channels.marketing.reason, new RegExp(owner));
      assert.deepEqual(await t.routes(), [existing, MAIN_ROUTE]);
      assert.equal(out.bindingsChanged, false);
    } finally {
      await t.cleanup();
    }
  }
});

test('two specialists on one channel: the first keeps it, the second is a conflict', async () => {
  const t = await tree();
  try {
    const out = await t.run([row(), row({ id: 'sales', name: 'Sales' })], async () => true);
    assert.equal(out.channels.marketing.state, 'bound');
    assert.equal(out.channels.sales.state, 'conflict');
    const routes = await t.routes();
    assert.equal(routes.filter((r) => r.match.peer).length, 1);
  } finally {
    await t.cleanup();
  }
});

test('retire, unbind, and a pending-only row remove the route; other routes stay', async () => {
  for (const next of [[row({}, 'retired')], [row({ channel: null })], [row({}, 'pending')]]) {
    const t = await tree();
    try {
      await t.run([row()], async () => true);
      assert.equal((await t.routes()).length, 2);
      const out = await t.run(next, async () => true);
      assert.equal(out.bindingsChanged, true);
      assert.equal(out.needsRestart, true);
      assert.deepEqual(await t.routes(), [MAIN_ROUTE]);
      const prev = await fs.readFile(join(t.overlayDir, `.${BINDINGS_FILE}.prev`), 'utf8');
      assert.match(prev, /marketing/);
    } finally {
      await t.cleanup();
    }
  }
});

test('moving the channel re-checks the new one and drops the old route', async () => {
  const t = await tree();
  try {
    await t.run([row()], async () => true);
    const other = { ...CHANNEL, id: '19:ffff0000eeee@thread.tacv2' };
    const denied = await t.run([row({ channel: other })], async () => false);
    assert.equal(denied.channels.marketing.state, 'unverified');
    assert.deepEqual(
      await t.routes(),
      [MAIN_ROUTE],
      'the old route is not kept for a moved binding',
    );
    const ok = await t.run([row({ channel: other })], async () => true);
    assert.equal(ok.channels.marketing.state, 'bound');
    assert.equal((await t.routes())[0].match.peer.id, other.id);
  } finally {
    await t.cleanup();
  }
});

test('a specialist id that is a pack seat never gets a route', async () => {
  const t = await tree();
  try {
    const out = await t.run([row({ id: 'reviewer', name: 'Rev' })], async () => true);
    assert.deepEqual(out.refusedPackIds, ['reviewer']);
    assert.deepEqual(out.channels, {});
    assert.deepEqual(await t.routes(), [MAIN_ROUTE]);
  } finally {
    await t.cleanup();
  }
});

test('overlay bindings: a peer route merges beside the account route instead of replacing it; bad peers refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bind-'));
  try {
    await fs.writeFile(join(dir, BINDINGS_FILE), JSON.stringify([MAIN_ROUTE]));
    await applyOverlayPatch({
      overlayDir: dir,
      file: BINDINGS_FILE,
      op: 'merge',
      patch: { routes: [channelRoute('marketing', CHANNEL)] },
    });
    const doc = parseJson5(await fs.readFile(join(dir, BINDINGS_FILE), 'utf8'));
    assert.equal(doc.length, 2);
    assert.ok(doc.some((r) => r.agentId === 'main' && !r.match.peer));
    const bad = (peer) => ({
      routes: [
        {
          type: 'route',
          agentId: 'marketing',
          match: { channel: 'msteams', accountId: 'default', peer },
        },
      ],
    });
    assert.throws(
      () => validatePatch(BINDINGS_FILE, bad({ kind: 'room', id: 'x' }), 'merge'),
      /peer must be/,
    );
    assert.throws(
      () => validatePatch(BINDINGS_FILE, bad({ kind: 'channel', id: '' }), 'merge'),
      /peer must be/,
    );
    assert.throws(
      () => validatePatch(BINDINGS_FILE, bad({ kind: 'channel', id: 'x', extra: 1 }), 'merge'),
      /peer must be/,
    );
    assert.throws(
      () =>
        validatePatch(
          BINDINGS_FILE,
          {
            routes: [
              {
                type: 'route',
                agentId: 'm',
                match: { channel: 'msteams', accountId: 'default', guildId: 'g' },
              },
            ],
          },
          'merge',
        ),
      /unknown keys: guildId/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('channelSeen matches a main session in that conversation, Teams ids included', async () => {
  const rpc = new GatewayRpc({ url: 'ws://127.0.0.1:1', token: 't' });
  const calls = [];
  rpc.session = async (fn) =>
    fn(async (method, params) => {
      calls.push({ method, params });
      return {
        sessions: [
          { key: 'agent:main:msteams:channel:19:a1b2c3d4e5f6@thread.tacv2' },
          { key: `agent:main:mattermost:channel:${MM_ID}:thread:p1` },
          { key: 'agent:main:msteams:channel:19:a1b2c3d4e5f6@thread.tacv2x' },
        ],
      };
    });
  assert.equal(await rpc.channelSeen('msteams', '19:A1B2C3D4E5F6@thread.tacv2'), true);
  assert.equal(await rpc.channelSeen('mattermost', MM_ID), true);
  assert.equal(
    await rpc.channelSeen('mattermost', '19:a1b2c3d4e5f6@thread.tacv2'),
    false,
    'provider must match',
  );
  assert.equal(
    await rpc.channelSeen('msteams', '19:a1b2c3d4e5f6@thread.tacv'),
    false,
    'a prefix is not the id',
  );
  assert.equal(await rpc.channelSeen('msteams', ''), false);
  assert.equal(calls[0].params.agentId, 'main');
});
