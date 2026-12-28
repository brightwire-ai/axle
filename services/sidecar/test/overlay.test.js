// JSON5 reader, overlay patch contract, persona limit, atomic write.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson5 } from '../src/json5.js';
import {
  applyOverlayPatch,
  applyPatchToDoc,
  checkRosterRule,
  OverlayPolicyError,
  rollbackOverlay,
  validatePatch,
} from '../src/overlay.js';

const SEED = `// Tenant-owned agents (overlay). Seeded from the spoke-base pack on first boot only;
// the Control API edits this file afterwards. /* block */
{
  entries: {
    main: {
      name: "Assistant", // trailing comment with "quotes"
    },
  },
}
`;

test('json5: comments, unquoted keys, single quotes, trailing commas', () => {
  assert.deepEqual(parseJson5(SEED), { entries: { main: { name: 'Assistant' } } });
  assert.deepEqual(
    parseJson5(`{ a: 'it\\'s', b: [1, 2,], url: "http://x/y", t: true, n: null, }`),
    {
      a: "it's",
      b: [1, 2],
      url: 'http://x/y',
      t: true,
      n: null,
    },
  );
  assert.deepEqual(parseJson5('{}'), {});
  assert.deepEqual(parseJson5('// only a comment\n'), {});
});

test('patch contract: only entries under the overlay-owned root, allowed entry keys, valid ids', () => {
  assert.deepEqual(
    validatePatch('agents.local.json5', { entries: { ops: { name: 'Ops' } } }, 'merge'),
    {
      kind: 'entries',
      entries: { ops: { name: 'Ops' } },
    },
  );
  assert.throws(
    () => validatePatch('agents.local.json5', { defaults: { model: 'x' }, entries: {} }, 'merge'),
    OverlayPolicyError,
  );
  assert.throws(
    () =>
      validatePatch(
        'agents.local.json5',
        { entries: { ops: { name: 'Ops', workspace: '/etc' } } },
        'merge',
      ),
    /outside the overlay contract/,
  );
  assert.throws(
    () => validatePatch('agents.local.json5', { entries: { 'Bad Id': { name: 'x' } } }, 'merge'),
    /invalid/,
  );
  assert.throws(() => validatePatch('openclaw.json', { entries: {} }, 'merge'), /not patchable/);
  assert.throws(() => validatePatch('agents.local.json5', { entries: {} }, 'merge'), /no entries/);
});

test('accounts contract: dmPolicy allowlist + ENV botToken only', () => {
  const ok = validatePatch(
    'accounts.local.json5',
    {
      mattermost: {
        accounts: {
          default: {
            dmPolicy: 'open',
            allowFrom: ['*'],
            // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
            botToken: '${TENANT_DEFAULT_BOT_TOKEN}',
          },
        },
      },
    },
    'merge',
  );
  assert.equal(ok.kind, 'channel-accounts');
  assert.equal(ok.channels.mattermost.default.dmPolicy, 'open');
  assert.throws(
    () =>
      validatePatch(
        'accounts.local.json5',
        { mattermost: { accounts: { default: { dmPolicy: 'friends' } } } },
        'merge',
      ),
    /dmPolicy/,
  );
  assert.throws(
    () =>
      validatePatch(
        'accounts.local.json5',
        { mattermost: { accounts: { default: { botToken: 'mmsecret' } } } },
        'merge',
      ),
    /placeholder/,
  );
});

test('bindings contract: route upsert shape', () => {
  const ok = validatePatch(
    'bindings.local.json5',
    {
      routes: [
        { type: 'route', agentId: 'main', match: { channel: 'mattermost', accountId: 'default' } },
      ],
    },
    'merge',
  );
  assert.equal(ok.kind, 'bindings');
  assert.equal(ok.routes.length, 1);
  assert.throws(
    () =>
      validatePatch(
        'bindings.local.json5',
        { routes: [{ type: 'route', agentId: 'main' }] },
        'merge',
      ),
    /match/,
  );
});

test('roster rule: >1 agents need base agents.ownership=explicit or one legacy default marker', async () => {
  const two = { entries: { main: { name: 'A' }, ops: { name: 'B' } } };
  assert.throws(() => checkRosterRule(two, { agents: {} }), /agents.ownership/);
  assert.throws(() => checkRosterRule(two, null), /agents.ownership/);
  assert.doesNotThrow(() => checkRosterRule(two, { agents: { ownership: 'explicit' } }));
  assert.doesNotThrow(() =>
    checkRosterRule(
      { entries: { main: { name: 'A', default: true }, ops: { name: 'B' } } },
      { agents: {} },
    ),
  );
  assert.doesNotThrow(
    () => checkRosterRule({ entries: { main: { name: 'A' } } }, null),
    'single agent never needs it',
  );
  const dir = await fs.mkdtemp(join(tmpdir(), 'overlay-'));
  await fs.writeFile(join(dir, 'agents.local.json5'), SEED);
  await assert.rejects(
    applyOverlayPatch({
      overlayDir: dir,
      file: 'agents.local.json5',
      patch: { entries: { ops: { name: 'Ops' } } },
      baseConfig: { agents: {} },
    }),
    OverlayPolicyError,
  );
  assert.equal(
    await fs.readFile(join(dir, 'agents.local.json5'), 'utf8'),
    SEED,
    'nothing written when the rule fails',
  );
  const w = await applyOverlayPatch({
    overlayDir: dir,
    file: 'agents.local.json5',
    patch: { entries: { ops: { name: 'Ops' } } },
    baseConfig: { agents: { ownership: 'explicit' } },
  });
  assert.equal(w.hadPrevious, true);
  const rb = await rollbackOverlay({ overlayDir: dir, file: 'agents.local.json5' });
  assert.equal(rb.rolledBack, true);
  assert.equal(
    await fs.readFile(join(dir, 'agents.local.json5'), 'utf8'),
    SEED,
    'rollback restores the previous copy',
  );
});

const EXPLICIT = { agents: { ownership: 'explicit' } };

test('apply: merges atomically, keeps .prev, enforces the lower of directive and tenant persona limits, removes', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'overlay-'));
  await fs.writeFile(join(dir, 'agents.local.json5'), SEED);
  const r = await applyOverlayPatch({
    overlayDir: dir,
    file: 'agents.local.json5',
    patch: { entries: { ops: { name: 'Ops Desk', model: 'litellm/default' } } },
    limits: { maxPersonas: 5 },
    tenantMeta: { maxPersonas: 3 },
    baseConfig: EXPLICIT,
  });
  assert.deepEqual(
    { op: r.op, entries: r.entries, count: r.count, limit: r.limit },
    { op: 'merge', entries: ['ops'], count: 2, limit: 3 },
  );
  const written = await fs.readFile(join(dir, 'agents.local.json5'), 'utf8');
  assert.match(written, /^\/\/ Tenant-owned overlay/);
  assert.deepEqual(parseJson5(written), {
    entries: { main: { name: 'Assistant' }, ops: { name: 'Ops Desk', model: 'litellm/default' } },
  });
  assert.equal(await fs.readFile(join(dir, '.agents.local.json5.prev'), 'utf8'), SEED);
  assert.equal((await fs.stat(join(dir, 'agents.local.json5'))).mode & 0o777, 0o640);
  await applyOverlayPatch({
    overlayDir: dir,
    file: 'agents.local.json5',
    patch: { entries: { third: { name: 'Third' } } },
    tenantMeta: { budgets: { maxPersonas: 3 } },
    baseConfig: EXPLICIT,
  });
  await assert.rejects(
    applyOverlayPatch({
      overlayDir: dir,
      file: 'agents.local.json5',
      patch: { entries: { fourth: { name: 'Fourth' } } },
      tenantMeta: { maxPersonas: 3 },
      baseConfig: EXPLICIT,
    }),
    (e) =>
      e instanceof OverlayPolicyError && /maxPersonas 3 reached \(would be 4\)/.test(e.message),
  );
  assert.equal(
    Object.keys(parseJson5(await fs.readFile(join(dir, 'agents.local.json5'), 'utf8')).entries)
      .length,
    3,
    'refused patch leaves the file untouched',
  );
  const rm = await applyOverlayPatch({
    overlayDir: dir,
    file: 'agents.local.json5',
    op: 'remove',
    patch: { entries: { third: {} } },
    baseConfig: EXPLICIT,
  });
  assert.equal(rm.count, 2);
  assert.equal(
    (await fs.readdir(dir)).filter((f) => f.endsWith('.tmp')).length,
    0,
    'no temp files left',
  );
  await assert.rejects(
    applyOverlayPatch({ overlayDir: dir, file: '../openclaw.json', patch: { entries: {} } }),
    /not patchable/,
  );
});

test('apply accounts: merges default dmPolicy open into mattermost accounts', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'overlay-acc-'));
  await fs.writeFile(
    join(dir, 'accounts.local.json5'),
    `{ mattermost: { accounts: { 'lex-counsel': { dmPolicy: 'allowlist', allowFrom: ['a'] } } } }\n`,
  );
  const r = await applyOverlayPatch({
    overlayDir: dir,
    file: 'accounts.local.json5',
    patch: {
      mattermost: {
        accounts: {
          default: {
            name: 'Antonio-Admin',
            enabled: true,
            dmPolicy: 'open',
            groupPolicy: 'open',
            allowFrom: ['*'],
            groupAllowFrom: ['*'],
            requireMention: true,
            // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
            botToken: '${TENANT_DEFAULT_BOT_TOKEN}',
          },
        },
      },
    },
  });
  assert.deepEqual(r.entries, ['mattermost:default']);
  const doc = parseJson5(await fs.readFile(join(dir, 'accounts.local.json5'), 'utf8'));
  assert.equal(doc.mattermost.accounts.default.dmPolicy, 'open');
  assert.equal(doc.mattermost.accounts['lex-counsel'].dmPolicy, 'allowlist');
});

test('apply bindings: upsert default->main route', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'overlay-bind-'));
  await fs.writeFile(
    join(dir, 'bindings.local.json5'),
    `[{ type: 'route', agentId: 'lex-counsel', match: { channel: 'mattermost', accountId: 'lex-counsel' } }]\n`,
  );
  await applyOverlayPatch({
    overlayDir: dir,
    file: 'bindings.local.json5',
    patch: {
      routes: [
        { type: 'route', agentId: 'main', match: { channel: 'mattermost', accountId: 'default' } },
      ],
    },
  });
  const doc = parseJson5(await fs.readFile(join(dir, 'bindings.local.json5'), 'utf8'));
  assert.equal(doc.length, 2);
  assert.ok(doc.some((r) => r.agentId === 'main' && r.match.accountId === 'default'));
});

test('pack-owned keys (GT05): tools and subagents are refused in a patch and survive a merge', async () => {
  for (const key of ['tools', 'subagents']) {
    assert.throws(
      () =>
        validatePatch(
          'agents.local.json5',
          { entries: { main: { name: 'x', [key]: { allow: ['*'] } } } },
          'merge',
        ),
      (e) =>
        e instanceof OverlayPolicyError && new RegExp(`pack-owned keys: ${key}`).test(e.message),
      `${key} refused`,
    );
  }
  const dir = await fs.mkdtemp(join(tmpdir(), 'overlay-gt05-'));
  const seeded = {
    entries: {
      main: {
        name: 'Assistant',
        skills: ['board-conventions'],
        tools: { allow: ['read', 'planka-main__*'], fs: { workspaceOnly: true } },
        subagents: { allowAgents: ['engineering'] },
      },
    },
  };
  await fs.writeFile(join(dir, 'agents.local.json5'), JSON.stringify(seeded));
  await applyOverlayPatch({
    overlayDir: dir,
    file: 'agents.local.json5',
    patch: { entries: { main: { name: 'Renamed', skills: ['recall'] } } },
    baseConfig: EXPLICIT,
  });
  const main = parseJson5(await fs.readFile(join(dir, 'agents.local.json5'), 'utf8')).entries.main;
  assert.equal(main.name, 'Renamed');
  assert.deepEqual(main.skills, ['recall'], 'skills stay patchable through the Control API');
  assert.deepEqual(main.tools, seeded.entries.main.tools, 'seeded tools kept');
  assert.deepEqual(main.subagents, seeded.entries.main.subagents, 'seeded subagents kept');
});

test('packKeys (sidecar-internal writers only) and merge-patch null removal', () => {
  assert.throws(
    () =>
      validatePatch(
        'agents.local.json5',
        { entries: { ops: { subagents: { model: 'litellm/default' } } } },
        'merge',
      ),
    OverlayPolicyError,
    'directives still cannot set pack-owned keys',
  );
  const work = validatePatch(
    'agents.local.json5',
    { entries: { ops: { model: null, subagents: { allowAgents: ['a'], model: 'xai/grok-4.7' } } } },
    'merge',
    { packKeys: ['subagents'] },
  );
  const next = applyPatchToDoc(
    'agents.local.json5',
    { entries: { ops: { name: 'Ops', model: 'litellm/default', tools: { allow: ['read'] } } } },
    work,
    'merge',
  );
  assert.deepEqual(next.entries.ops, {
    name: 'Ops',
    tools: { allow: ['read'] },
    subagents: { allowAgents: ['a'], model: 'xai/grok-4.7' },
  });
});

// SEV2 Oct 18 (card 1888857902521779668): OpenClaw expects agents.entries.*.identity as an object.
// Request 68ece343 wrote identity as a plain string and the gateway crash-looped on restart (exit 78).
test('SEV2 fixture: identity as string is refused by validatePatch', () => {
  assert.throws(
    () =>
      validatePatch(
        'agents.local.json5',
        {
          entries: {
            sss: {
              name: 'SSS Assistant',
              identity: 'You are SSS Assistant. Never call the Control API.',
            },
          },
        },
        'merge',
      ),
    (e) =>
      e instanceof OverlayPolicyError && /identity/i.test(e.message) && /object/i.test(e.message),
    'identity string must be OverlayPolicyError naming object shape',
  );
});

test('SEV2 fixture: identity as string is refused by applyOverlayPatch (nothing written)', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'overlay-sev2-ident-'));
  const seeded = {
    entries: { main: { name: 'Assistant', identity: { name: 'Assistant', emoji: '🤖' } } },
  };
  await fs.writeFile(join(dir, 'agents.local.json5'), JSON.stringify(seeded, null, 2));
  await assert.rejects(
    () =>
      applyOverlayPatch({
        overlayDir: dir,
        file: 'agents.local.json5',
        patch: {
          entries: {
            sss: {
              name: 'SSS Assistant',
              identity: 'You are SSS Assistant. Never call the Control API.',
            },
          },
        },
        baseConfig: EXPLICIT,
      }),
    (e) => e instanceof OverlayPolicyError && /identity/i.test(e.message),
  );
  const after = parseJson5(await fs.readFile(join(dir, 'agents.local.json5'), 'utf8'));
  assert.deepEqual(after, seeded, 'overlay file unchanged when identity is a string');
});

test('SEV2 fixture: object identity still accepted', () => {
  const work = validatePatch(
    'agents.local.json5',
    { entries: { sss: { name: 'SSS Assistant', identity: { name: 'Maria', emoji: '📈' } } } },
    'merge',
  );
  assert.equal(work.entries.sss.identity.name, 'Maria');
});
