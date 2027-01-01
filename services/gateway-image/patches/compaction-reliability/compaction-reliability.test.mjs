/**
 * Compaction budget, fallback chain, and oldest-first chunking.
 * Run: node --test services/gateway-image/patches/compaction-reliability/compaction-reliability.test.mjs
 *
 * When OPENCLAW_DIST is set, the test also applies the patch onto that dist
 * and syntax-checks the patched modules.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AUTO_TURN_BUDGET,
  awaitBackgroundCompaction,
  cardSubscriptionThreshold,
  compactionTiming,
  effectiveTurnBudget,
  kickBackgroundCompaction,
  noteBackgroundCompaction,
  overflowRecoverySucceeded,
  PROACTIVE_SHARE,
  planOldestChunk,
  preflightFailureAction,
  proactiveThreshold,
  resetBackgroundCompactionForTest,
  resolveCompactionModels,
  runCompactionChain,
  SUBSCRIPTION_PROMPT_CAP,
  userFacingCompactionReply,
} from './axle-compaction-reliability.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const patchPy = path.join(here, 'patch.py');
const USER_ERROR =
  '⚠️ Context is too large and auto-compaction timed out before it could finish. Try again, use /compact, or use /new to start a fresh session.';

test("Auto's declared 500k window clamps to the 252k turn budget", () => {
  assert.equal(
    effectiveTurnBudget({ provider: 'litellm', model: 'Auto', declaredTokens: 500_000 }),
    AUTO_TURN_BUDGET,
  );
  assert.equal(
    effectiveTurnBudget({ provider: 'litellm', model: 'auto', declaredTokens: 500_000 }),
    AUTO_TURN_BUDGET,
  );
  assert.equal(
    effectiveTurnBudget({ model: 'litellm/Auto-performance', declaredTokens: 1_000_000 }),
    AUTO_TURN_BUDGET,
  );
  assert.equal(
    effectiveTurnBudget({ provider: 'litellm', model: 'Auto', declaredTokens: 200_000 }),
    200_000,
  );
  assert.equal(
    effectiveTurnBudget({ provider: 'litellm', model: 'default', declaredTokens: 1_048_576 }),
    1_048_576,
  );
  assert.equal(
    effectiveTurnBudget({ provider: 'openai', model: 'gpt-5.6-sol', declaredTokens: 272_000 }),
    272_000,
  );
});

test('proactive threshold is 65% of the real budget and never above the upstream line', () => {
  const budget = effectiveTurnBudget({
    provider: 'litellm',
    model: 'Auto',
    declaredTokens: 500_000,
  });
  const early = proactiveThreshold(budget - 20_000, budget, {});
  assert.equal(early, Math.floor(AUTO_TURN_BUDGET * PROACTIVE_SHARE));
  assert.ok(early < 180_000);
  assert.equal(proactiveThreshold(100_000, AUTO_TURN_BUDGET, {}), 100_000);
  assert.equal(proactiveThreshold(900_000, 1_048_576, {}), Math.floor(1_048_576 * PROACTIVE_SHARE));
});

test('a card session on a subscription model defers under the 252k cap and blocks at the cap', () => {
  const card = 'agent:owner-persona:card:C01';
  const channel = 'agent:main:mattermost:channel:abc:thread:def';
  const capLine = Math.floor(SUBSCRIPTION_PROMPT_CAP * PROACTIVE_SHARE);
  assert.equal(
    cardSubscriptionThreshold(
      2_000_000,
      { sessionKey: card, provider: 'openai', model: 'gpt-5.6-sol' },
      {},
    ),
    capLine,
  );
  assert.equal(
    cardSubscriptionThreshold(
      2_000_000,
      { sessionKey: card, provider: 'xai', model: 'grok-4.7' },
      {},
    ),
    capLine,
  );
  assert.equal(
    cardSubscriptionThreshold(
      2_000_000,
      { sessionKey: card, model: 'openai-codex/gpt-5.6-sol' },
      {},
    ),
    capLine,
  );
  assert.equal(
    cardSubscriptionThreshold(
      100_000,
      { sessionKey: card, provider: 'openai', model: 'gpt-5.6-sol' },
      {},
    ),
    100_000,
  );
  assert.equal(
    cardSubscriptionThreshold(
      2_000_000,
      { sessionKey: channel, provider: 'openai', model: 'gpt-5.6-sol' },
      {},
    ),
    2_000_000,
  );
  assert.equal(
    cardSubscriptionThreshold(
      1_048_576,
      { sessionKey: card, provider: 'litellm', model: 'default' },
      {},
    ),
    1_048_576,
  );
  assert.equal(
    cardSubscriptionThreshold(
      2_000_000,
      { sessionKey: card, provider: 'openai', model: 'gpt-5.6-sol' },
      { AXLE_CARD_SUBSCRIPTION_GUARD: '0' },
    ),
    2_000_000,
  );
  const fat = {
    tokens: 200_000,
    budget: 2_000_000,
    sessionKey: card,
    provider: 'openai',
    model: 'gpt-5.6-sol',
  };
  assert.equal(compactionTiming(fat, {}), 'defer');
  assert.equal(
    compactionTiming({ ...fat, tokens: 470_000, provider: 'xai', model: 'grok-4.7' }, {}),
    'block',
  );
  assert.equal(compactionTiming({ ...fat, tokens: capLine - 1 }, {}), 'defer');
  assert.equal(compactionTiming({ ...fat, tokens: capLine }, {}), 'defer');
  assert.equal(compactionTiming({ ...fat, tokens: SUBSCRIPTION_PROMPT_CAP }, {}), 'block');
  assert.equal(compactionTiming({ ...fat, inFlight: true }, {}), 'defer');
  assert.equal(
    compactionTiming({ ...fat, tokens: SUBSCRIPTION_PROMPT_CAP, inFlight: true }, {}),
    'join',
  );
  assert.equal(compactionTiming(fat, { AXLE_CARD_SUBSCRIPTION_GUARD: 'off' }), 'defer');
  assert.equal(compactionTiming({ ...fat, sessionKey: channel }, {}), 'defer');
  assert.equal(compactionTiming({ ...fat, provider: 'litellm', model: 'default' }, {}), 'defer');
  assert.equal(compactionTiming({ tokens: 200_000, budget: 2_000_000 }, {}), 'defer');
});

test('soft history is deferred and an in-flight compact is joined', () => {
  const budget = AUTO_TURN_BUDGET;
  const soft = Math.floor(budget * PROACTIVE_SHARE) + 1_000;
  assert.equal(compactionTiming({ tokens: soft, budget, inFlight: false }), 'defer');
  assert.equal(compactionTiming({ tokens: budget, budget, inFlight: false }), 'block');
  assert.equal(compactionTiming({ tokens: budget + 12_878, budget, inFlight: true }), 'join');
  assert.equal(
    compactionTiming({ tokens: 0, budget, byteTrigger: true, inFlight: false }),
    'block',
  );
  assert.equal(
    compactionTiming({ tokens: soft, budget, byteTrigger: true, inFlight: false }),
    'defer',
  );
});

test('background compaction runs after the turn and a later join waits for it', async () => {
  resetBackgroundCompactionForTest();
  let ran = 0;
  assert.equal(
    noteBackgroundCompaction('thread-1', async () => {
      ran += 1;
    }),
    true,
  );
  assert.equal(ran, 0);
  assert.equal(kickBackgroundCompaction('thread-1'), true);
  await awaitBackgroundCompaction('thread-1');
  assert.equal(ran, 1);
  assert.equal(kickBackgroundCompaction('thread-1'), false);
  resetBackgroundCompactionForTest();
});

test('compaction chain puts the configured model first and then other providers', () => {
  const models = resolveCompactionModels(
    {
      configModel: 'litellm/gemini-2.5-flash',
      fallbacks: ['xai/grok-4.7', 'litellm/default', 'openai/gpt-5.6-sol'],
    },
    {},
  );
  assert.deepEqual(
    models.map((model) => model.ref),
    [
      'litellm/gemini-2.5-flash',
      'litellm/gemini-2.5-pro',
      'openai/gpt-5.6-sol',
      'litellm/default',
      'xai/grok-4.7',
    ],
  );
  assert.equal(models.filter((model) => model.provider === 'openai').length, 1);
});

function syntheticThread() {
  const entries = [
    {
      id: 'pin',
      type: 'message',
      message: { role: 'custom', content: 'PINNED: never invent invoice numbers. Keep BW-19.' },
    },
  ];
  for (let turn = 0; turn < 12; turn++) {
    entries.push({
      id: `u${turn}`,
      type: 'message',
      message: {
        role: 'user',
        content: `turn ${turn} please update ticket BW-${100 + turn} with the latest notes ${'x'.repeat(80)}`,
      },
    });
    entries.push({
      id: `a${turn}`,
      type: 'message',
      message: { role: 'assistant', content: `updated BW-${100 + turn}` },
    });
  }
  return entries;
}

test('oldest chunks keep recent turns and pinned instructions', () => {
  const entries = syntheticThread();
  const first = planOldestChunk(entries, { keepUserTurns: 3, dropFraction: 0.4 });
  assert.ok(first);
  assert.equal(first.firstKeptEntryId, 'u4');
  assert.equal(first.droppedUserTurns, 4);
  assert.match(first.summary, /PINNED: never invent invoice numbers/);
  assert.match(first.summary, /BW-19/);
  assert.match(first.summary, /BW-100/);
  assert.doesNotMatch(first.summary, /BW-111/);
  const rest = entries.slice(entries.findIndex((entry) => entry.id === first.firstKeptEntryId));
  const emergency = planOldestChunk(rest, { keepUserTurns: 1, dropFraction: 1 });
  assert.equal(emergency.firstKeptEntryId, 'u11');
  assert.match(emergency.summary, /BW-104/);
});

test('a timeout hops to the next provider and a dead chain truncates instead of failing the turn', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try {
    const entries = syntheticThread();
    const state = { entries: entries.slice() };
    let calls = 0;
    const hopped = await runCompactionChain({
      configModel: 'litellm/gemini-2.5-flash',
      fallbacks: [],
      keepUserTurns: 3,
      loadEntries: () => state.entries,
      applyPlan: async (plan) => {
        const cut = state.entries.findIndex((entry) => entry.id === plan.firstKeptEntryId);
        state.entries = [
          {
            id: `sum-${cut}`,
            type: 'compaction',
            summary: plan.summary,
            firstKeptEntryId: plan.firstKeptEntryId,
          },
          ...state.entries.slice(cut),
        ];
      },
      compactOnce: async (model) => {
        calls += 1;
        if (model.ref === 'litellm/gemini-2.5-flash') {
          throw new Error('Compaction timed out');
        }
        return { ok: true, compacted: true, reason: 'compacted' };
      },
    });
    assert.equal(hopped.result.compacted, true);
    assert.equal(hopped.attempts[0].reason, 'Compaction timed out');
    assert.equal(hopped.attempts[0].maxAttempts > 1, true);
    assert.equal(hopped.attempts[1].model, 'litellm/gemini-2.5-pro');
    assert.ok(calls >= 2);
    assert.ok(state.entries.length < entries.length);

    const fresh = syntheticThread();
    const dead = { entries: fresh.slice() };
    const failed = await runCompactionChain({
      configModel: 'litellm/default',
      loadEntries: () => dead.entries,
      applyPlan: async (plan) => {
        const cut = dead.entries.findIndex((entry) => entry.id === plan.firstKeptEntryId);
        dead.entries = dead.entries.slice(cut);
      },
      compactOnce: async () => ({ ok: false, compacted: false, reason: 'Compaction timed out' }),
    });
    assert.equal(failed.result.ok, true);
    assert.equal(failed.result.reason, 'axle_emergency_truncate');
    assert.equal(dead.entries[0].id, 'u11');
    assert.equal(userFacingCompactionReply(USER_ERROR), null);
    assert.equal(overflowRecoverySucceeded(failed), true);
    assert.equal(overflowRecoverySucceeded(failed.result), true);
    assert.equal(
      overflowRecoverySucceeded({ ok: false, compacted: false, reason: 'Compaction timed out' }),
      false,
    );
    assert.equal(preflightFailureAction('Compaction timed out'), 'proceed');
    assert.equal(
      preflightFailureAction('Session changed before compaction maintenance could be recorded'),
      'throw',
    );
    assert.match(warnings.join('\n'), /axle_compaction_hop/);
    assert.match(warnings.join('\n'), /axle_compaction_emergency_truncate/);
  } finally {
    console.warn = original;
  }
});

test('patch anchors apply on the OpenClaw dist and remove the user-facing compact error', async (t) => {
  const dist = process.env.OPENCLAW_DIST;
  if (!dist || !existsSync(dist)) {
    t.skip('OPENCLAW_DIST is not set');
    return;
  }
  const stage = await mkdtemp(path.join(tmpdir(), 'axle-compact-'));
  try {
    const copied = spawnSync('cp', ['-a', `${dist}/.`, stage], { encoding: 'utf8' });
    assert.equal(copied.status, 0, copied.stderr || copied.stdout);
    const check = spawnSync(
      'python3',
      [patchPy, '--dist', stage, '--root', stage, '--mode', 'check'],
      { encoding: 'utf8' },
    );
    assert.equal(check.status, 0, check.stderr || check.stdout);
    const applied = spawnSync(
      'python3',
      [patchPy, '--dist', stage, '--root', stage, '--mode', 'apply'],
      { encoding: 'utf8' },
    );
    assert.equal(applied.status, 0, applied.stderr || applied.stdout);
    const again = spawnSync(
      'python3',
      [patchPy, '--dist', stage, '--root', stage, '--mode', 'apply'],
      { encoding: 'utf8' },
    );
    assert.equal(again.status, 0, again.stderr || again.stdout);
    assert.match(again.stdout, /already applied/);
    const names = await readdir(stage);
    const sources = [];
    for (const name of names) {
      if (!name.endsWith('.mjs')) continue;
      sources.push([name, await readFile(path.join(stage, name), 'utf8')]);
    }
    const one = (pred, label) => {
      const hits = sources.filter(([, src]) => pred(src));
      assert.equal(hits.length, 1, label);
      return hits[0][1];
    };
    const replySrc = one(
      (src) => src.includes('return axleUserFacingCompactionReply(normalizedMessage)'),
      'reply module',
    );
    const runtimeSrc = one((src) => src.includes('axleRecoverOverflowTurn'), 'runtime module');
    const embeddedSrc = one(
      (src) => src.includes('Automatic compaction could not finish this turn.'),
      'embedded module',
    );
    const compactSrc = one(
      (src) => src.includes('return (await axleRunCompactionChain('),
      'compact module',
    );
    assert.equal(replySrc.includes('use /compact, or use /new'), false);
    assert.equal(runtimeSrc.includes('use /compact, or use /new'), false);
    assert.equal(runtimeSrc.includes('could not recover this turn'), false);
    assert.equal(runtimeSrc.includes('Use /new to start a fresh session.'), false);
    assert.match(runtimeSrc, /axleRecoverOverflowTurn/);
    assert.equal(embeddedSrc.includes('run /compact'), false);
    assert.equal(embeddedSrc.includes('Try /reset (or /new)'), false);
    assert.match(compactSrc, /return \(await axleRunCompactionChain\(/);
    assert.match(compactSrc, /\)\)\.result;/);
    assert.match(replySrc, /axleUserFacingCompactionReply/);
    for (const name of await readdir(stage)) {
      if (!name.endsWith('.mjs')) continue;
      const src = await readFile(path.join(stage, name), 'utf8');
      if (
        !src.includes('axle compaction-reliability') &&
        name !== 'axle-compaction-reliability.mjs'
      )
        continue;
      const syntax = spawnSync(process.execPath, ['--check', path.join(stage, name)], {
        encoding: 'utf8',
      });
      assert.equal(syntax.status, 0, `${name}: ${syntax.stderr}`);
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});

test('a missing or non-unique embedded-agent anchor fails closed', async (t) => {
  const dist = process.env.OPENCLAW_DIST;
  if (!dist || !existsSync(dist)) {
    t.skip('OPENCLAW_DIST is not set');
    return;
  }
  const missing = await mkdtemp(path.join(tmpdir(), 'axle-compact-missing-'));
  const ambiguous = await mkdtemp(path.join(tmpdir(), 'axle-compact-ambiguous-'));
  try {
    for (const stage of [missing, ambiguous]) {
      const copied = spawnSync('cp', ['-a', `${dist}/.`, stage], { encoding: 'utf8' });
      assert.equal(copied.status, 0, copied.stderr || copied.stdout);
    }
    const names = await readdir(missing);
    const embeddedHits = [];
    for (const name of names) {
      if (!name.startsWith('embedded-agent-') || !name.endsWith('.mjs')) continue;
      const src = await readFile(path.join(missing, name), 'utf8');
      if (
        src.includes('before the next model request. Try again or run /compact.') ||
        src.includes(
          'before the next model request. Automatic compaction could not finish this turn.',
        )
      )
        embeddedHits.push(name);
    }
    assert.equal(embeddedHits.length, 1, `embedded hits: ${embeddedHits.join(', ')}`);
    const target = embeddedHits[0];
    const original = await readFile(path.join(missing, target), 'utf8');
    const stripped = original
      .replaceAll(
        'before the next model request. Try again or run /compact.',
        'before the next model request.',
      )
      .replaceAll(
        'before the next model request. Automatic compaction could not finish this turn.',
        'before the next model request.',
      );
    await writeFile(path.join(missing, target), stripped);
    for (const mode of ['check', 'apply']) {
      const r = spawnSync(
        'python3',
        [patchPy, '--dist', missing, '--root', missing, '--mode', mode],
        { encoding: 'utf8' },
      );
      assert.notEqual(r.status, 0, mode);
      assert.match(r.stderr, /no file matching/);
    }

    const dupSrc = await readFile(path.join(ambiguous, target), 'utf8');
    await writeFile(path.join(ambiguous, 'embedded-agent-duplicate.mjs'), dupSrc);
    for (const mode of ['check', 'apply']) {
      const r = spawnSync(
        'python3',
        [patchPy, '--dist', ambiguous, '--root', ambiguous, '--mode', mode],
        { encoding: 'utf8' },
      );
      assert.notEqual(r.status, 0, mode);
      assert.match(r.stderr, /anchor file not unique/);
    }
  } finally {
    await rm(missing, { recursive: true, force: true });
    await rm(ambiguous, { recursive: true, force: true });
  }
});
