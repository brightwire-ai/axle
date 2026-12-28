import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  createProgressGovernor,
  GOVERNOR_DEFAULTS,
  GOVERNOR_STOP_STATUS,
  governorMessage,
  governorRefusal,
  isGovernedPath,
  resolveGovernorK,
  resolveGovernorMode,
} from '../src/progress-governor.mjs';

// Synthetic fixtures. Every marker below is a made-up string that the leak
// check looks for in logs, refusal bodies and snapshots.
const CONTENT_MARKER = 'fixturecontent';
const PATH_MARKER = 'fixture-dir';
const ARG_MARKER = 'fixturearg';
const TOOLS = [{ name: 'read' }, { name: 'edit' }, { name: 'exec' }];

/** About 10 KiB of unique lines per file, so three files pass the 16 KiB drop base. */
function fileText(name, lines = 160) {
  const out = [];
  for (let i = 0; i < lines; i += 1) {
    out.push(`${CONTENT_MARKER} ${name} line ${i} ${'x'.repeat(40)}`);
  }
  return out.join('\n');
}

const FILES = ['alpha', 'beta', 'gamma'].map((name) => ({
  path: `src/${PATH_MARKER}/${name}.txt`,
  text: fileText(name),
}));

// Realistic transcript body for standalone summarization requests so they pass
// the minimum summarization size check (above 8 KiB and >= 25% of prior agent turn).
const SUMMARY_TRANSCRIPT = fileText('summary-transcript', 160);

function readTurn(id, file) {
  return { id, tool: 'read', args: { path: file.path, note: ARG_MARKER }, result: file.text };
}

// One builder per request shape. `turns` is a list of
// { id, tool, args, result }. `summarize` builds a tool-less summarization
// request and `sideRequest` builds a small tool-less helper request.
const SHAPES = {
  chat: {
    pathname: '/v1/chat/completions',
    agent(turns, note = 'task') {
      const messages = [{ role: 'user', content: note }];
      for (const turn of turns) {
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: turn.id,
              type: 'function',
              function: { name: turn.tool, arguments: JSON.stringify(turn.args) },
            },
          ],
        });
        messages.push({ role: 'tool', tool_call_id: turn.id, content: turn.result });
      }
      return {
        model: 'coding',
        tools: TOOLS.map((t) => ({ type: 'function', function: t })),
        messages,
      };
    },
    summarize(note) {
      return {
        model: 'coding',
        messages: [{ role: 'user', content: `summarize ${note}\n${SUMMARY_TRANSCRIPT}` }],
      };
    },
    sideRequest(note) {
      return { model: 'coding', messages: [{ role: 'user', content: `classify ${note}` }] };
    },
    summarizeWithHistory(turns, note) {
      const { messages } = this.agent(turns, 'task');
      messages.push({ role: 'user', content: `summarize ${note}` });
      return { model: 'coding', messages };
    },
  },
  anthropic: {
    pathname: '/v1/messages',
    agent(turns, note = 'task') {
      const messages = [{ role: 'user', content: note }];
      for (const turn of turns) {
        messages.push({
          role: 'assistant',
          content: [{ type: 'tool_use', id: turn.id, name: turn.tool, input: turn.args }],
        });
        messages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: turn.id,
              content: [{ type: 'text', text: turn.result }],
            },
          ],
        });
      }
      return { model: 'coding', tools: TOOLS, messages };
    },
    summarize(note) {
      return {
        model: 'coding',
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: `summarize ${note}\n${SUMMARY_TRANSCRIPT}` }],
          },
        ],
      };
    },
    sideRequest(note) {
      return {
        model: 'coding',
        messages: [{ role: 'user', content: [{ type: 'text', text: `title ${note}` }] }],
      };
    },
    summarizeWithHistory(turns, note) {
      const { messages } = this.agent(turns, 'task');
      messages.push({ role: 'assistant', content: [{ type: 'text', text: 'ready' }] });
      messages.push({ role: 'user', content: [{ type: 'text', text: `summarize ${note}` }] });
      return { model: 'coding', messages };
    },
  },
  responses: {
    pathname: '/v1/responses',
    agent(turns, note = 'task') {
      const input = [{ role: 'user', content: note }];
      for (const turn of turns) {
        input.push({
          type: 'function_call',
          call_id: turn.id,
          name: turn.tool,
          arguments: JSON.stringify(turn.args),
        });
        input.push({ type: 'function_call_output', call_id: turn.id, output: turn.result });
      }
      return { model: 'coding', tools: TOOLS.map((t) => ({ type: 'function', ...t })), input };
    },
    summarize(note) {
      return {
        model: 'coding',
        input: [{ role: 'user', content: `summarize ${note}\n${SUMMARY_TRANSCRIPT}` }],
      };
    },
    sideRequest(note) {
      return { model: 'coding', input: [{ role: 'user', content: `prefix ${note}` }] };
    },
    summarizeWithHistory(turns, note) {
      const { input } = this.agent(turns, 'task');
      input.push({ role: 'user', content: `summarize ${note}` });
      return { model: 'coding', input };
    },
  },
};

function makeGovernor(mode, limits) {
  const logs = [];
  const governor = createProgressGovernor({ mode, limits, log: (line) => logs.push(line) });
  return { governor, logs };
}

/**
 * The livelock script: three files read in rotation. Each cycle grows the
 * transcript one read at a time, then compacts. `signal` picks how the
 * compaction shows up: a tool-less summarization request, or only the size
 * drop of the next cycle's first request. Re-reads use new ids and return
 * identical lines. Returns the observe results in order.
 */
function runLivelock(governor, shape, signal, cycles) {
  const results = [];
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const turns = [];
    for (let i = 0; i < FILES.length; i += 1) {
      turns.push(readTurn(`call_${cycle}_${i}`, FILES[i]));
      const body = shape.agent(turns, `task after compaction ${cycle}`);
      results.push({
        cycle,
        kind: 'agent',
        ...governor.observe(body, { pathname: shape.pathname }),
      });
    }
    if (signal === 'summarize') {
      const body = shape.summarize(`cycle ${cycle}`);
      results.push({
        cycle,
        kind: 'summary',
        ...governor.observe(body, { pathname: shape.pathname }),
      });
    }
  }
  return results;
}

const STOP_LINE =
  /^progress governor: (shadow would stop|stopping) compaction_livelock epochs=\d+ summarizations=\d+ requests=\d+ compactions=\d+ progress=\d+ reads=\d+ writes=\d+ k=\d+$/;

for (const [shapeName, shape] of Object.entries(SHAPES)) {
  test(`livelock (${shapeName}, summarization): enforce refuses at the 4th epoch without progress`, () => {
    const { governor, logs } = makeGovernor('enforce');
    const results = runLivelock(governor, shape, 'summarize', 5);
    const refused = results.filter((r) => r.action === 'refuse');
    // Cycle 1 reads new content, so its compaction is not counted. Cycles 2-5 are.
    assert.equal(refused.length, 1);
    assert.equal(results.at(-1).action, 'refuse');
    assert.deepEqual(
      { cycle: results.at(-1).cycle, kind: results.at(-1).kind },
      { cycle: 5, kind: 'summary' },
    );
    const snap = results.at(-1).snapshot;
    assert.equal(snap.tripped, true);
    assert.equal(snap.reason, 'compaction_livelock');
    assert.equal(snap.trigger, 'epochs');
    assert.equal(snap.epochsWithoutProgress, 4);
    assert.equal(snap.compactions, 5);
    assert.equal(snap.requests, 20);
    assert.equal(snap.progressEvents, 3);
    assert.equal(snap.readResults, 15);
    assert.equal(snap.writeCalls, 0);
    assert.equal(governor.tripped(), true);
    assert.deepEqual(logs, [
      'progress governor: stopping compaction_livelock epochs=4 summarizations=1 requests=20 compactions=5 progress=3 reads=15 writes=0 k=4',
    ]);
    assert.match(logs[0], STOP_LINE);

    // Every later model call is refused without being observed.
    const later = governor.observe(shape.agent([readTurn('call_new', FILES[0])], 'later'), {
      pathname: shape.pathname,
    });
    assert.equal(later.action, 'refuse');
    assert.equal(later.snapshot.requests, 20);
    assert.equal(logs.length, 1);
  });

  test(`livelock (${shapeName}, size drop): enforce refuses at the 4th epoch without progress`, () => {
    const { governor, logs } = makeGovernor('enforce');
    const results = runLivelock(governor, shape, 'drop', 6);
    const first = results.findIndex((r) => r.action === 'refuse');
    // Compaction n shows as the drop on the first request of cycle n + 1.
    assert.equal(first, 15);
    assert.equal(results[first].cycle, 6);
    assert.equal(results[first].snapshot.epochsWithoutProgress, 4);
    assert.equal(results[first].snapshot.compactions, 5);
    assert.equal(results[first].snapshot.consecutiveSummarizations, 0);
    assert.ok(results.slice(first).every((r) => r.action === 'refuse'));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^progress governor: stopping compaction_livelock epochs=4 /);
  });

  test(`livelock (${shapeName}): shadow logs the would-stop once and never refuses`, () => {
    for (const signal of ['summarize', 'drop']) {
      const { governor, logs } = makeGovernor('shadow');
      const results = runLivelock(governor, shape, signal, 9);
      assert.ok(results.every((r) => r.action === 'forward'));
      assert.equal(governor.tripped(), true);
      assert.equal(governor.snapshot().mode, 'shadow');
      assert.equal(logs.length, 1);
      assert.match(logs[0], STOP_LINE);
      assert.match(logs[0], /^progress governor: shadow would stop compaction_livelock epochs=4 /);
    }
  });

  test(`livelock (${shapeName}): one compaction counts once`, () => {
    const { governor } = makeGovernor('enforce');
    // A summarization request and the smaller request after it are one compaction.
    runLivelock(governor, shape, 'summarize', 3);
    assert.equal(governor.snapshot().compactions, 3);
    assert.equal(governor.snapshot().epochsWithoutProgress, 2);
    assert.equal(governor.tripped(), false);
  });
}

test('size drop immediately followed by a summarization request counts as one compaction', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const opts = { pathname: shape.pathname };

    // Cycle 1: grow transcript past minDropBaseBytes with new file reads (progress).
    const cycle1 = [];
    for (let i = 0; i < FILES.length; i += 1) {
      cycle1.push(readTurn(`ds1_${i}`, FILES[i]));
      assert.equal(
        governor.observe(shape.agent(cycle1, 'cycle 1'), opts).action,
        'forward',
        `${shapeName} cycle 1 read ${i}`,
      );
    }

    // Compaction 1: size drop immediately followed by a tool-less summarization.
    const drop1 = governor.observe(
      shape.agent([readTurn('ds1_drop', FILES[0])], 'cycle 1 drop'),
      opts,
    );
    assert.equal(drop1.action, 'forward', `${shapeName} drop 1`);
    assert.equal(drop1.snapshot.compactions, 1, `${shapeName} drop 1 compactions`);
    assert.equal(drop1.snapshot.epochsWithoutProgress, 0, `${shapeName} drop 1 epochs`);

    const sum1 = governor.observe(shape.summarize('cycle 1 summary'), opts);
    assert.equal(sum1.action, 'forward', `${shapeName} sum 1`);
    assert.equal(sum1.snapshot.compactions, 1, `${shapeName} sum 1 coalesced`);
    assert.equal(sum1.snapshot.epochsWithoutProgress, 0, `${shapeName} sum 1 epochs`);
    assert.equal(sum1.snapshot.consecutiveSummarizations, 1, `${shapeName} sum 1 consecutive`);

    // Cycle 2: grow transcript again with re-reads (closes compacted epoch, no progress).
    const cycle2 = [];
    for (let i = 0; i < FILES.length; i += 1) {
      cycle2.push(readTurn(`ds2_${i}`, FILES[i]));
      assert.equal(
        governor.observe(shape.agent(cycle2, 'cycle 2'), opts).action,
        'forward',
        `${shapeName} cycle 2 read ${i}`,
      );
    }

    // Compaction 2: size drop immediately followed by a tool-less summarization must not trip early at K=2.
    const drop2 = governor.observe(
      shape.agent([readTurn('ds2_drop', FILES[0])], 'cycle 2 drop'),
      opts,
    );
    assert.equal(drop2.action, 'forward', `${shapeName} drop 2`);
    assert.equal(drop2.snapshot.compactions, 2, `${shapeName} drop 2 compactions`);
    assert.equal(drop2.snapshot.epochsWithoutProgress, 1, `${shapeName} drop 2 epochs`);

    const sum2 = governor.observe(shape.summarize('cycle 2 summary'), opts);
    assert.equal(sum2.action, 'forward', `${shapeName} sum 2 must not refuse early`);
    assert.equal(sum2.snapshot.compactions, 2, `${shapeName} sum 2 coalesced`);
    assert.equal(sum2.snapshot.epochsWithoutProgress, 1, `${shapeName} sum 2 epochs`);
    assert.equal(sum2.snapshot.consecutiveSummarizations, 1, `${shapeName} sum 2 consecutive`);
    assert.equal(governor.tripped(), false, `${shapeName} not tripped after 1 idle epoch`);

    // Cycle 3: grow transcript again with re-reads, then size drop triggers the real 2nd idle epoch stop.
    const cycle3 = [];
    for (let i = 0; i < FILES.length; i += 1) {
      cycle3.push(readTurn(`ds3_${i}`, FILES[i]));
      assert.equal(
        governor.observe(shape.agent(cycle3, 'cycle 3'), opts).action,
        'forward',
        `${shapeName} cycle 3 read ${i}`,
      );
    }

    const drop3 = governor.observe(
      shape.agent([readTurn('ds3_drop', FILES[0])], 'cycle 3 drop'),
      opts,
    );
    assert.equal(drop3.action, 'refuse', `${shapeName} drop 3 refuses`);
    assert.equal(drop3.snapshot.trigger, 'epochs', `${shapeName} trigger`);
    assert.equal(drop3.snapshot.compactions, 3, `${shapeName} drop 3 compactions`);
    assert.equal(drop3.snapshot.epochsWithoutProgress, 2, `${shapeName} drop 3 epochs`);
  }

  // Full-transcript summarization immediately after a size drop also coalesces.
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const opts = { pathname: shape.pathname };
    const grow1 = [];
    for (let i = 0; i < FILES.length; i += 1) {
      grow1.push(readTurn(`dsh1_${i}`, FILES[i]));
      governor.observe(shape.agent(grow1, 'grow 1'), opts);
    }
    const drop1Turn = [readTurn('dsh1_drop', FILES[0])];
    governor.observe(shape.agent(drop1Turn, 'drop 1'), opts);
    const sum1 = governor.observe(shape.summarizeWithHistory(drop1Turn, 'sum 1'), opts);
    assert.equal(sum1.action, 'forward', `${shapeName} hist sum 1`);
    assert.equal(sum1.snapshot.compactions, 1, `${shapeName} hist sum 1 compactions`);
    assert.equal(sum1.snapshot.epochsWithoutProgress, 0, `${shapeName} hist sum 1 epochs`);

    const grow2 = [];
    for (let i = 0; i < FILES.length; i += 1) {
      grow2.push(readTurn(`dsh2_${i}`, FILES[i]));
      governor.observe(shape.agent(grow2, 'grow 2'), opts);
    }
    const drop2Turn = [readTurn('dsh2_drop', FILES[0])];
    governor.observe(shape.agent(drop2Turn, 'drop 2'), opts);
    const sum2 = governor.observe(shape.summarizeWithHistory(drop2Turn, 'sum 2'), opts);
    assert.equal(sum2.action, 'forward', `${shapeName} hist sum 2`);
    assert.equal(sum2.snapshot.compactions, 2, `${shapeName} hist sum 2 compactions`);
    assert.equal(sum2.snapshot.epochsWithoutProgress, 1, `${shapeName} hist sum 2 epochs`);
    assert.equal(governor.tripped(), false, `${shapeName} hist not tripped`);
  }

  // A summarization storm immediately after a size drop counts consecutiveSummarizations
  // up to 3 * K while keeping compactions at 1.
  {
    const shape = SHAPES.chat;
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const opts = { pathname: shape.pathname };
    const grow = [];
    for (let i = 0; i < FILES.length; i += 1) {
      grow.push(readTurn(`dst_${i}`, FILES[i]));
      governor.observe(shape.agent(grow, 'grow'), opts);
    }
    const drop = governor.observe(shape.agent([readTurn('dst_drop', FILES[0])], 'drop'), opts);
    assert.equal(drop.snapshot.compactions, 1);
    for (let i = 1; i <= 5; i += 1) {
      const out = governor.observe(shape.summarize(`storm ${i}`), opts);
      assert.equal(out.action, 'forward', `storm ${i}`);
      assert.equal(out.snapshot.compactions, 1, `storm ${i} compactions`);
      assert.equal(out.snapshot.consecutiveSummarizations, i, `storm ${i} consecutive`);
    }
    const sixth = governor.observe(shape.summarize('storm 6'), opts);
    assert.equal(sixth.action, 'refuse');
    assert.equal(sixth.snapshot.trigger, 'summarizations');
    assert.equal(sixth.snapshot.compactions, 1);
    assert.equal(sixth.snapshot.consecutiveSummarizations, 6);
  }

  // After a coalesced drop -> summary, a same-size agent turn followed by another summary
  // still opens a new compaction rather than stalling in the compacted state.
  {
    const shape = SHAPES.chat;
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const opts = { pathname: shape.pathname };
    const grow = [];
    for (let i = 0; i < FILES.length; i += 1) {
      grow.push(readTurn(`dsa_${i}`, FILES[i]));
      governor.observe(shape.agent(grow, 'grow'), opts);
    }
    governor.observe(shape.agent([readTurn('dsa_drop', FILES[0])], 'drop'), opts);
    const sum1 = governor.observe(shape.summarize('sum 1'), opts);
    assert.equal(sum1.action, 'forward');
    assert.equal(sum1.snapshot.compactions, 1);
    assert.equal(sum1.snapshot.epochsWithoutProgress, 0);

    // Same-size agent turn (no transcript growth) does not exceed lastAgentRequestBytes.
    const sameSize = governor.observe(shape.agent([readTurn('dsa_same', FILES[0])], 'same'), opts);
    assert.equal(sameSize.action, 'forward');
    assert.equal(sameSize.snapshot.compactions, 1);
    assert.equal(sameSize.snapshot.consecutiveSummarizations, 0);

    const sum2 = governor.observe(shape.summarize('sum 2'), opts);
    assert.equal(sum2.action, 'forward');
    assert.equal(sum2.snapshot.compactions, 2);
    assert.equal(sum2.snapshot.epochsWithoutProgress, 1);

    const sameSize2 = governor.observe(shape.agent([readTurn('dsa_sam2', FILES[0])], 'sam2'), opts);
    assert.equal(sameSize2.action, 'forward');
    assert.equal(sameSize2.snapshot.compactions, 2);

    const sum3 = governor.observe(shape.summarize('sum 3'), opts);
    assert.equal(sum3.action, 'refuse');
    assert.equal(sum3.snapshot.trigger, 'epochs');
    assert.equal(sum3.snapshot.compactions, 3);
    assert.equal(sum3.snapshot.epochsWithoutProgress, 2);
  }
});

test('summarization storm: 12 consecutive summarization requests trip, 11 do not', () => {
  const shape = SHAPES.chat;
  const { governor, logs } = makeGovernor('enforce');
  const opts = { pathname: shape.pathname };
  assert.equal(governor.observe(shape.agent([readTurn('c1', FILES[0])]), opts).action, 'forward');
  for (let i = 1; i <= 11; i += 1) {
    const out = governor.observe(shape.summarize(`storm ${i}`), opts);
    assert.equal(out.action, 'forward', `summarization ${i}`);
    assert.equal(out.snapshot.consecutiveSummarizations, i);
  }
  assert.equal(governor.tripped(), false);
  // The whole run of summarization requests is one compaction.
  assert.equal(governor.snapshot().compactions, 1);
  const twelfth = governor.observe(shape.summarize('storm 12'), opts);
  assert.equal(twelfth.action, 'refuse');
  assert.equal(twelfth.snapshot.trigger, 'summarizations');
  assert.equal(twelfth.snapshot.consecutiveSummarizations, 12);
  assert.match(logs[0], STOP_LINE);
  assert.match(logs[0], / summarizations=12 /);
  assert.match(
    governorMessage(twelfth.snapshot),
    /^compaction livelock: 12 consecutive summarization requests without an agent turn \(requests 13, compactions 1, progress events 1\)$/,
  );
});

test('summarization storm: an agent turn between summarization requests resets the count', () => {
  const shape = SHAPES.chat;
  const { governor } = makeGovernor('enforce');
  const opts = { pathname: shape.pathname };
  governor.observe(shape.agent([readTurn('c1', FILES[0])]), opts);
  for (let i = 1; i <= 11; i += 1) governor.observe(shape.summarize(`storm ${i}`), opts);
  const agent = governor.observe(shape.agent([readTurn('c2', FILES[1])], 'next'), opts);
  assert.equal(agent.snapshot.consecutiveSummarizations, 0);
  const again = governor.observe(shape.summarize('storm again'), opts);
  assert.equal(again.action, 'forward');
  assert.equal(again.snapshot.consecutiveSummarizations, 1);
});

test('a tool-less request before any request with tools is not a summarization', () => {
  const { governor } = makeGovernor('enforce');
  for (let i = 0; i < 20; i += 1) {
    const out = governor.observe(SHAPES.chat.summarize(`warmup ${i}`), {
      pathname: '/v1/chat/completions',
    });
    assert.equal(out.action, 'forward');
  }
  assert.equal(governor.snapshot().compactions, 0);
  assert.equal(governor.snapshot().consecutiveSummarizations, 0);
});

test('small tool-less side requests interleaved with short agent turns never count as compactions', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor, logs } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    const turns = [];
    for (let cycle = 1; cycle <= 8; cycle += 1) {
      turns.push({
        id: `sh_${cycle}`,
        tool: 'exec',
        args: { command: `mkdir -p tmp/step-${cycle} && git add -A` },
        result: 'ok',
      });
      const agentOut = governor.observe(shape.agent(turns, 'main task'), opts);
      assert.equal(agentOut.action, 'forward', `${shapeName} cycle ${cycle} agent`);
      const sideOut = governor.observe(shape.sideRequest(`cycle ${cycle}`), opts);
      assert.equal(sideOut.action, 'forward', `${shapeName} cycle ${cycle} side`);
      assert.equal(sideOut.snapshot.compactions, 0, `${shapeName} cycle ${cycle} compactions`);
      assert.equal(sideOut.snapshot.epochsWithoutProgress, 0, `${shapeName} cycle ${cycle} epochs`);
      assert.equal(
        sideOut.snapshot.consecutiveSummarizations,
        0,
        `${shapeName} cycle ${cycle} consecutiveSummarizations`,
      );
    }
    assert.equal(governor.tripped(), false, `${shapeName} not tripped`);
    assert.deepEqual(logs, [], `${shapeName} no stop logs`);
  }
});

test('small tool-less side requests do not trigger drops or mask real compactions on a large conversation', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const opts = { pathname: shape.pathname };

    // Real size-drop livelock still trips at K=2 with 1-4 KiB side requests interleaved.
    const dropGov = makeGovernor('enforce', { patienceK: 2 }).governor;
    const grow1 = [];
    for (let i = 0; i < FILES.length; i += 1) {
      grow1.push(readTurn(`sl1_${i}`, FILES[i]));
      dropGov.observe(shape.agent(grow1, 'main'), opts);
    }
    for (let s = 1; s <= 6; s += 1) {
      const side = shape.sideRequest(`meta-${s} ${'m'.repeat(1024 + (s % 3) * 1024)}`);
      const out = dropGov.observe(side, opts);
      assert.equal(out.action, 'forward', `${shapeName} side ${s}`);
      assert.equal(out.snapshot.compactions, 0, `${shapeName} side ${s} no compaction`);
      assert.equal(out.snapshot.consecutiveSummarizations, 0, `${shapeName} side ${s} no sum`);
    }
    // Same conversation drops below 50% of its >16 KiB prior size.
    const drop1 = dropGov.observe(shape.agent([readTurn('sl_d1', FILES[0])], 'main'), opts);
    assert.equal(drop1.snapshot.compactions, 1, `${shapeName} real drop 1`);
    assert.equal(drop1.snapshot.epochsWithoutProgress, 0, `${shapeName} drop 1 after progress`);

    const grow2 = [];
    for (let i = 0; i < FILES.length; i += 1) {
      grow2.push(readTurn(`sl2_${i}`, FILES[i]));
      dropGov.observe(shape.agent(grow2, 'main'), opts);
    }
    dropGov.observe(shape.sideRequest(`mid ${'n'.repeat(2048)}`), opts);
    const drop2 = dropGov.observe(shape.agent([readTurn('sl_d2', FILES[0])], 'main'), opts);
    assert.equal(drop2.snapshot.compactions, 2, `${shapeName} real drop 2`);
    assert.equal(drop2.snapshot.epochsWithoutProgress, 1, `${shapeName} idle epoch 1`);

    const grow3 = [];
    for (let i = 0; i < FILES.length; i += 1) {
      grow3.push(readTurn(`sl3_${i}`, FILES[i]));
      dropGov.observe(shape.agent(grow3, 'main'), opts);
    }
    const drop3 = dropGov.observe(shape.agent([readTurn('sl_d3', FILES[0])], 'main'), opts);
    assert.equal(drop3.action, 'refuse', `${shapeName} real drop 3 refuses`);
    assert.equal(drop3.snapshot.trigger, 'epochs', `${shapeName} trigger epochs`);
    assert.equal(drop3.snapshot.epochsWithoutProgress, 2, `${shapeName} idle epoch 2`);

    // Real summarization livelock still trips at K=2 with side requests interleaved.
    const sumGov = makeGovernor('enforce', { patienceK: 2 }).governor;
    const baseTurns = FILES.map((file, i) => readTurn(`ss_init_${i}`, file));
    sumGov.observe(shape.agent(baseTurns, 'main'), opts);
    sumGov.observe(shape.sideRequest(`between-1 ${'p'.repeat(1500)}`), opts);
    assert.equal(sumGov.snapshot().compactions, 0, `${shapeName} sum side 1`);
    sumGov.observe(shape.summarize('real 1'), opts);
    assert.equal(sumGov.snapshot().compactions, 1, `${shapeName} real sum 1`);
    sumGov.observe(shape.agent([readTurn('ss_r1', FILES[0])], 'main-after-1'), opts);
    sumGov.observe(shape.sideRequest(`between-2 ${'q'.repeat(1500)}`), opts);
    sumGov.observe(shape.summarize('real 2'), opts);
    assert.equal(sumGov.snapshot().epochsWithoutProgress, 1, `${shapeName} real sum 2`);
    sumGov.observe(shape.agent([readTurn('ss_r2', FILES[0])], 'main-after-2'), opts);
    const sum3 = sumGov.observe(shape.summarize('real 3'), opts);
    assert.equal(sum3.action, 'refuse', `${shapeName} real sum 3 refuses`);
    assert.equal(sum3.snapshot.trigger, 'epochs', `${shapeName} sum trigger epochs`);
  }
});

test('small tool-less side requests inside a summarization storm neither reset nor inflate the count', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    governor.observe(shape.agent([readTurn('st_init', FILES[0])], 'main'), opts);
    for (let i = 1; i <= 11; i += 1) {
      const out = governor.observe(shape.summarize(`storm ${i}`), opts);
      assert.equal(out.action, 'forward', `${shapeName} storm ${i}`);
      assert.equal(out.snapshot.consecutiveSummarizations, i, `${shapeName} count ${i}`);
      const side = governor.observe(shape.sideRequest(`storm side ${i}`), opts);
      assert.equal(side.action, 'forward', `${shapeName} storm side ${i}`);
      assert.equal(
        side.snapshot.consecutiveSummarizations,
        i,
        `${shapeName} side preserves count ${i}`,
      );
      assert.equal(side.snapshot.compactions, 1, `${shapeName} still 1 compaction`);
    }
    const twelfth = governor.observe(shape.summarize('storm 12'), opts);
    assert.equal(twelfth.action, 'refuse', `${shapeName} 12th trips`);
    assert.equal(twelfth.snapshot.trigger, 'summarizations', `${shapeName} trigger`);
    assert.equal(twelfth.snapshot.consecutiveSummarizations, 12, `${shapeName} consecutive`);
    assert.equal(twelfth.snapshot.compactions, 1, `${shapeName} compactions`);
  }
});

test('interleaving a large main conversation with a small subagent never trips', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor, logs } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    const mainTurns = FILES.map((file, i) => readTurn(`im_${i}`, file));
    const subTurns = [];
    for (let cycle = 1; cycle <= 8; cycle += 1) {
      mainTurns.push({
        id: `im_noop_${cycle}`,
        tool: 'exec',
        args: { command: `git status ${cycle}` },
        result: 'ok',
      });
      const mainOut = governor.observe(shape.agent(mainTurns, 'main conversation'), opts);
      assert.equal(mainOut.action, 'forward', `${shapeName} main ${cycle}`);
      assert.equal(mainOut.snapshot.compactions, 0, `${shapeName} main ${cycle} compactions`);
      assert.equal(mainOut.snapshot.epochsWithoutProgress, 0, `${shapeName} main ${cycle} epochs`);
      subTurns.push({
        id: `sub_${cycle}`,
        tool: 'exec',
        args: { command: `step ${cycle}` },
        result: 'ok',
      });
      const subOut = governor.observe(shape.agent(subTurns, 'subagent conversation'), opts);
      assert.equal(subOut.action, 'forward', `${shapeName} sub ${cycle}`);
      assert.equal(subOut.snapshot.epochsWithoutProgress, 0, `${shapeName} sub ${cycle} epochs`);
    }
    assert.equal(governor.tripped(), false, `${shapeName} not tripped`);
    assert.deepEqual(logs, [], `${shapeName} no logs`);
  }
});

test('spawning brand-new subagents sequentially and in parallel pairs never trips', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    for (const patienceK of [2, 4]) {
      const { governor, logs } = makeGovernor('enforce', { patienceK });
      const opts = { pathname: shape.pathname };
      const mainTurns = FILES.map((file, i) => readTurn(`sp_${i}`, file));
      const mainTurn = (tag) => {
        mainTurns.push({
          id: `sp_${tag}`,
          tool: 'exec',
          args: { command: `tick ${tag}` },
          result: 'ok',
        });
        return shape.agent(mainTurns, 'main task');
      };
      // Sequential spawns: main -> new subagent -> main.
      for (let i = 1; i <= 6; i += 1) {
        assert.equal(governor.observe(mainTurn(`s_pre_${i}`), opts).action, 'forward');
        assert.equal(
          governor.observe(
            shape.agent(
              [{ id: `seq_${i}`, tool: 'exec', args: { command: `cmd ${i}` }, result: 'ok' }],
              `subagent seq ${i}`,
            ),
            opts,
          ).action,
          'forward',
        );
        const back = governor.observe(mainTurn(`s_post_${i}`), opts);
        assert.equal(back.action, 'forward', `${shapeName} K=${patienceK} seq ${i}`);
        assert.equal(back.snapshot.compactions, 0, `${shapeName} K=${patienceK} seq ${i} comp`);
        assert.equal(
          back.snapshot.epochsWithoutProgress,
          0,
          `${shapeName} K=${patienceK} seq ${i} epochs`,
        );
      }
      // Parallel pairs: main -> subagent A -> subagent B -> main.
      for (let p = 1; p <= 4; p += 1) {
        assert.equal(
          governor.observe(
            shape.agent(
              [{ id: `pa_${p}`, tool: 'exec', args: { command: `a ${p}` }, result: 'ok' }],
              `subagent pair a ${p}`,
            ),
            opts,
          ).action,
          'forward',
        );
        assert.equal(
          governor.observe(
            shape.agent(
              [{ id: `pb_${p}`, tool: 'exec', args: { command: `b ${p}` }, result: 'ok' }],
              `subagent pair b ${p}`,
            ),
            opts,
          ).action,
          'forward',
        );
        const back = governor.observe(mainTurn(`p_post_${p}`), opts);
        assert.equal(back.action, 'forward', `${shapeName} K=${patienceK} pair ${p}`);
        assert.equal(back.snapshot.compactions, 0, `${shapeName} K=${patienceK} pair ${p} comp`);
        assert.equal(
          back.snapshot.epochsWithoutProgress,
          0,
          `${shapeName} K=${patienceK} pair ${p} epochs`,
        );
      }
      assert.equal(governor.tripped(), false, `${shapeName} K=${patienceK} not tripped`);
      assert.deepEqual(logs, [], `${shapeName} K=${patienceK} no logs`);
    }
  }
});

test('a subagent with a distinct tool set never triggers even a tentative compaction', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const opts = { pathname: shape.pathname };
    const mainTurns = FILES.map((file, i) => readTurn(`dt_${i}`, file));
    governor.observe(shape.agent(mainTurns, 'main'), opts);
    // Create 1 idle epoch so epochsWithoutProgress === K - 1 (1).
    governor.observe(shape.summarize('idle 1'), opts);
    mainTurns.push({ id: 'dt_noop_1', tool: 'exec', args: { command: 'true' }, result: 'ok' });
    governor.observe(shape.agent(mainTurns, 'main'), opts);
    governor.observe(shape.summarize('idle 2'), opts);
    assert.equal(governor.snapshot().epochsWithoutProgress, 1, `${shapeName} at K-1`);
    assert.equal(governor.snapshot().compactions, 2, `${shapeName} 2 compactions`);

    // A read-only subagent has a distinct tool set, so switching to it must not trip or count.
    const sub = shape.agent(
      [{ id: 'ro_1', tool: 'read', args: { path: 'x' }, result: 'ok' }],
      'read-only subagent',
    );
    sub.tools =
      shapeName === 'chat'
        ? [{ type: 'function', function: { name: 'read' } }]
        : shapeName === 'responses'
          ? [{ type: 'function', name: 'read' }]
          : [{ name: 'read' }];
    const out = governor.observe(sub, opts);
    assert.equal(out.action, 'forward', `${shapeName} distinct tools forward`);
    assert.equal(out.snapshot.compactions, 2, `${shapeName} no tentative compaction`);
    assert.equal(out.snapshot.epochsWithoutProgress, 1, `${shapeName} epochs unchanged`);
    assert.equal(governor.tripped(), false, `${shapeName} not tripped`);
  }
});

test('explicit conversationId isolates conversations and still trips on in-place drops', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const mainMeta = { pathname: shape.pathname, conversationId: 'conv-main' };
    const subMeta = { pathname: shape.pathname, conversationId: 'conv-sub' };
    const mainTurns = FILES.map((file, i) => readTurn(`cid_${i}`, file));

    governor.observe(shape.agent(mainTurns, 'main'), mainMeta);
    governor.observe(shape.summarize('idle 1'), mainMeta);
    mainTurns.push({ id: 'cid_noop_1', tool: 'exec', args: { command: 'true' }, result: 'ok' });
    governor.observe(shape.agent(mainTurns, 'main'), mainMeta);
    governor.observe(shape.summarize('idle 2'), mainMeta);
    assert.equal(governor.snapshot().epochsWithoutProgress, 1, `${shapeName} at K-1`);
    assert.equal(governor.snapshot().compactions, 2, `${shapeName} 2 compactions`);

    // First switch to an explicit subagent conversation ID never triggers a drop.
    const subOut = governor.observe(
      shape.agent([{ id: 'csub_1', tool: 'exec', args: { command: 'ls' }, result: 'ok' }], 'sub'),
      subMeta,
    );
    assert.equal(subOut.action, 'forward', `${shapeName} explicit sub forward`);
    assert.equal(subOut.snapshot.compactions, 2, `${shapeName} explicit sub no drop`);
    assert.equal(subOut.snapshot.epochsWithoutProgress, 1, `${shapeName} epochs unchanged`);

    // An in-place size drop on conv-main still trips at K=2.
    mainTurns.push({ id: 'cid_noop_2', tool: 'exec', args: { command: 'pwd' }, result: 'ok' });
    governor.observe(shape.agent(mainTurns, 'main'), mainMeta);
    const dropOut = governor.observe(
      shape.agent([readTurn('cid_drop', FILES[0])], 'main'),
      mainMeta,
    );
    assert.equal(dropOut.action, 'refuse', `${shapeName} in-place drop trips`);
    assert.equal(dropOut.snapshot.trigger, 'epochs', `${shapeName} trigger`);
    assert.equal(dropOut.snapshot.epochsWithoutProgress, 2, `${shapeName} epochs=2`);
  }
});

test('in-place compaction with the same opening message still trips at K epochs', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const opts = { pathname: shape.pathname };
    const opening = 'same opening task';
    const full = FILES.map((file, i) => readTurn(`ip_init_${i}`, file));

    // Cycle 1: grow past 16 KiB with new content (progress).
    governor.observe(shape.agent(full, opening), opts);
    // Drop 1 (in-place, same opening message).
    const d1 = governor.observe(shape.agent([readTurn('ip_d1', FILES[0])], opening), opts);
    assert.equal(d1.action, 'forward');
    assert.equal(d1.snapshot.compactions, 1);
    assert.equal(d1.snapshot.epochsWithoutProgress, 0);

    // Cycle 2: regrow with re-reads, then drop 2.
    const reread2 = FILES.map((file, i) => readTurn(`ip_r2_${i}`, file));
    governor.observe(shape.agent(reread2, opening), opts);
    const d2 = governor.observe(shape.agent([readTurn('ip_d2', FILES[0])], opening), opts);
    assert.equal(d2.action, 'forward');
    assert.equal(d2.snapshot.compactions, 2);
    assert.equal(d2.snapshot.epochsWithoutProgress, 1);

    // Cycle 3: regrow with re-reads, then drop 3 refuses.
    const reread3 = FILES.map((file, i) => readTurn(`ip_r3_${i}`, file));
    governor.observe(shape.agent(reread3, opening), opts);
    const d3 = governor.observe(shape.agent([readTurn('ip_d3', FILES[0])], opening), opts);
    assert.equal(d3.action, 'refuse', `${shapeName} drop 3 refuses`);
    assert.equal(d3.snapshot.trigger, 'epochs');
    assert.equal(d3.snapshot.compactions, 3);
    assert.equal(d3.snapshot.epochsWithoutProgress, 2);
  }
});

test('real livelock on main still trips when a subagent interleaves between turns or after a summary', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const opts = { pathname: shape.pathname };
    const sub = (n) =>
      shape.agent(
        [{ id: `il_sub_${n}`, tool: 'exec', args: { command: `check ${n}` }, result: 'ok' }],
        'interleaved subagent',
      );
    const mainFull = (tag) =>
      shape.agent(
        FILES.map((file, i) => readTurn(`il_${tag}_${i}`, file)),
        'main livelock',
      );

    governor.observe(mainFull('c1'), opts);
    governor.observe(sub(1), opts);
    governor.observe(mainFull('c1b'), opts);
    // Compaction 1 (after initial progress).
    governor.observe(shape.summarize('c1'), opts);
    // Subagent between summarization and post-compaction request.
    governor.observe(sub(2), opts);
    governor.observe(shape.agent([readTurn('il_p1', FILES[0])], 'main livelock'), opts);
    // Compaction 2 (idle epoch 1).
    governor.observe(mainFull('c2'), opts);
    governor.observe(sub(3), opts);
    governor.observe(mainFull('c2b'), opts);
    governor.observe(shape.summarize('c2'), opts);
    governor.observe(sub(4), opts);
    assert.equal(governor.snapshot().epochsWithoutProgress, 1, `${shapeName} idle 1`);
    // Compaction 3 (idle epoch 2 -> refuse).
    governor.observe(mainFull('c3'), opts);
    const refused = governor.observe(shape.summarize('c3'), opts);
    assert.equal(refused.action, 'refuse', `${shapeName} refuses`);
    assert.equal(refused.snapshot.trigger, 'epochs', `${shapeName} trigger`);
    assert.equal(refused.snapshot.epochsWithoutProgress, 2, `${shapeName} idle 2`);
  }
});

test('control: compactions each followed by new content or a new write never trip', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    for (const signal of ['summarize', 'drop']) {
      const { governor, logs } = makeGovernor('enforce');
      const opts = { pathname: shape.pathname };
      for (let cycle = 1; cycle <= 7; cycle += 1) {
        const turns = [];
        for (let i = 0; i < FILES.length; i += 1) {
          // Re-reads of the three files, as in the livelock.
          turns.push(readTurn(`r_${cycle}_${i}`, FILES[i]));
          assert.equal(
            governor.observe(shape.agent(turns, `cycle ${cycle}`), opts).action,
            'forward',
          );
        }
        // Odd cycles read new content, even cycles make a new edit.
        turns.push(
          cycle % 2
            ? {
                id: `n_${cycle}`,
                tool: 'read',
                args: { path: `src/${PATH_MARKER}/new-${cycle}.txt` },
                result: fileText(`new-${cycle}`, 20),
              }
            : {
                id: `w_${cycle}`,
                tool: 'edit',
                args: { path: FILES[0].path, old: 'a', new: `${ARG_MARKER} ${cycle}` },
                result: 'ok',
              },
        );
        assert.equal(
          governor.observe(shape.agent(turns, `cycle ${cycle}`), opts).action,
          'forward',
        );
        if (signal === 'summarize') {
          assert.equal(governor.observe(shape.summarize(`cycle ${cycle}`), opts).action, 'forward');
        }
        assert.equal(
          governor.snapshot().epochsWithoutProgress,
          0,
          `${shapeName} ${signal} cycle ${cycle}`,
        );
      }
      const snap = governor.snapshot();
      assert.ok(snap.compactions >= 6, `${shapeName} ${signal} compactions ${snap.compactions}`);
      assert.equal(snap.tripped, false);
      assert.equal(snap.writeCalls, 3);
      assert.deepEqual(logs, []);
    }
  }
});

test('progress during a compacted epoch closes it so the next same-size summarization counts', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const opts = { pathname: shape.pathname };
    for (const kind of ['write', 'result']) {
      const { governor } = makeGovernor('enforce', { patienceK: 2 });
      const grow = FILES.map((file, i) => readTurn(`cp_${kind}_g_${i}`, file));
      assert.equal(governor.observe(shape.agent(grow, 'main'), opts).action, 'forward');

      const dropBody = shape.agent([readTurn(`cp_${kind}_drop`, FILES[0])], 'main');
      const dropBytes = Buffer.byteLength(JSON.stringify(dropBody));
      const dropOut = governor.observe(dropBody, opts);
      assert.equal(dropOut.action, 'forward', `${shapeName}/${kind} drop`);
      assert.equal(dropOut.snapshot.compactions, 1, `${shapeName}/${kind} drop compactions`);
      assert.equal(dropOut.snapshot.epochsWithoutProgress, 0, `${shapeName}/${kind} drop epochs`);

      const makeProgressTurn = (n) =>
        kind === 'write'
          ? {
              id: `cp_${kind}_p_${n}`,
              tool: 'edit',
              args: { path: FILES[0].path, old: 'a', new: `${ARG_MARKER} ${shapeName} ${n}` },
              result: 'ok',
            }
          : {
              id: `cp_${kind}_p_${n}`,
              tool: 'read',
              args: { path: `src/${PATH_MARKER}/novel-${n}.txt` },
              result: fileText(`cp-${shapeName}-${n}`, 2),
            };

      const p1Body = shape.agent([makeProgressTurn(1)], 'main');
      assert.ok(
        Buffer.byteLength(JSON.stringify(p1Body)) <= dropBytes,
        `${shapeName}/${kind} p1 must not exceed drop size`,
      );
      const beforeP1 = governor.snapshot().progressEvents;
      const p1Out = governor.observe(p1Body, opts);
      assert.equal(p1Out.action, 'forward', `${shapeName}/${kind} p1`);
      assert.equal(p1Out.snapshot.progressEvents, beforeP1 + 1, `${shapeName}/${kind} p1 progress`);
      assert.equal(p1Out.snapshot.epochsWithoutProgress, 0, `${shapeName}/${kind} p1 epochs`);

      const sum1 = governor.observe(shape.summarize(`cp ${kind} sum 1`), opts);
      assert.equal(sum1.action, 'forward', `${shapeName}/${kind} sum 1`);
      assert.equal(sum1.snapshot.compactions, 2, `${shapeName}/${kind} sum 1 not coalesced`);
      assert.equal(sum1.snapshot.epochsWithoutProgress, 0, `${shapeName}/${kind} sum 1 epochs`);
      assert.equal(
        sum1.snapshot.consecutiveSummarizations,
        1,
        `${shapeName}/${kind} sum 1 consecutive`,
      );

      // Repeat a second same-size progress turn + summarization.
      const p2Body = shape.agent([makeProgressTurn(2)], 'main');
      assert.ok(
        Buffer.byteLength(JSON.stringify(p2Body)) <= dropBytes,
        `${shapeName}/${kind} p2 must not exceed drop size`,
      );
      const p2Out = governor.observe(p2Body, opts);
      assert.equal(p2Out.action, 'forward', `${shapeName}/${kind} p2`);
      assert.equal(p2Out.snapshot.progressEvents, beforeP1 + 2, `${shapeName}/${kind} p2 progress`);
      assert.equal(p2Out.snapshot.epochsWithoutProgress, 0, `${shapeName}/${kind} p2 epochs`);

      const sum2 = governor.observe(shape.summarize(`cp ${kind} sum 2`), opts);
      assert.equal(sum2.action, 'forward', `${shapeName}/${kind} sum 2`);
      assert.equal(sum2.snapshot.compactions, 3, `${shapeName}/${kind} sum 2 compactions`);
      assert.equal(sum2.snapshot.epochsWithoutProgress, 0, `${shapeName}/${kind} sum 2 epochs`);

      // Two idle re-read + summarization cycles now trip at patienceK = 2.
      governor.observe(shape.agent([readTurn(`cp_${kind}_idle_1`, FILES[0])], 'main'), opts);
      const idleSum1 = governor.observe(shape.summarize(`cp ${kind} idle sum 1`), opts);
      assert.equal(idleSum1.action, 'forward', `${shapeName}/${kind} idle sum 1`);
      assert.equal(idleSum1.snapshot.compactions, 4, `${shapeName}/${kind} idle sum 1 compactions`);
      assert.equal(
        idleSum1.snapshot.epochsWithoutProgress,
        1,
        `${shapeName}/${kind} idle sum 1 epochs`,
      );

      governor.observe(shape.agent([readTurn(`cp_${kind}_idle_2`, FILES[0])], 'main'), opts);
      const idleSum2 = governor.observe(shape.summarize(`cp ${kind} idle sum 2`), opts);
      assert.equal(idleSum2.action, 'refuse', `${shapeName}/${kind} idle sum 2 refuses`);
      assert.equal(idleSum2.snapshot.trigger, 'epochs', `${shapeName}/${kind} trigger`);
      assert.equal(idleSum2.snapshot.compactions, 5, `${shapeName}/${kind} idle sum 2 compactions`);
      assert.equal(
        idleSum2.snapshot.epochsWithoutProgress,
        2,
        `${shapeName}/${kind} idle sum 2 epochs`,
      );
    }
  }
});

test('size-drop request carrying progress paired with summarization counts as one compaction', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    for (const kind of ['result', 'write']) {
      for (const summaryKind of ['standalone', 'history']) {
        for (const useConvId of [false, true]) {
          for (const patienceK of [2, 4]) {
            const label = `${shapeName}/${kind}/${summaryKind}/${useConvId ? 'conv' : 'no-conv'}/K=${patienceK}`;
            const { governor } = makeGovernor('enforce', { patienceK });
            const opts = useConvId
              ? { pathname: shape.pathname, conversationId: 'conv-main' }
              : { pathname: shape.pathname };

            // Grow past minDropBaseBytes (16 KiB).
            const grow = FILES.map((file, i) => readTurn(`dp_${kind}_g_${i}`, file));
            assert.equal(
              governor.observe(shape.agent(grow, 'main'), opts).action,
              'forward',
              `${label} grow`,
            );

            // Size-drop request carrying progress.
            const progressTurn =
              kind === 'write'
                ? {
                    id: `dp_${kind}_p`,
                    tool: 'edit',
                    args: {
                      path: FILES[0].path,
                      old: 'a',
                      new: `${ARG_MARKER} ${label}`,
                    },
                    result: 'ok',
                  }
                : {
                    id: `dp_${kind}_p`,
                    tool: 'read',
                    args: { path: `src/${PATH_MARKER}/${kind}-${summaryKind}.txt` },
                    result: fileText(
                      `dp-${shapeName}-${summaryKind}-${useConvId}-${patienceK}`,
                      160,
                    ),
                  };

            const dropOut = governor.observe(shape.agent([progressTurn], 'main'), opts);
            assert.equal(dropOut.action, 'forward', `${label} drop`);
            assert.equal(dropOut.snapshot.compactions, 1, `${label} drop compactions`);
            assert.equal(dropOut.snapshot.epochsWithoutProgress, 0, `${label} drop epochs`);

            // Paired summarization immediately after the progressing drop.
            const sumBody =
              summaryKind === 'history'
                ? shape.summarizeWithHistory(
                    [progressTurn],
                    kind === 'write' ? `paired-${label}\n${SUMMARY_TRANSCRIPT}` : `paired-${label}`,
                  )
                : shape.summarize(`paired-${label}`);
            const sumOut = governor.observe(sumBody, opts);
            assert.equal(sumOut.action, 'forward', `${label} sum`);
            assert.equal(sumOut.snapshot.compactions, 1, `${label} sum coalesced`);
            assert.equal(sumOut.snapshot.epochsWithoutProgress, 0, `${label} sum epochs`);
            assert.equal(sumOut.snapshot.consecutiveSummarizations, 1, `${label} sum consecutive`);

            // Next patienceK idle cycles must forward (epoch 1 had progress).
            for (let idle = 1; idle <= patienceK; idle += 1) {
              const idleTurns = FILES.map((file, i) => readTurn(`dp_i_${idle}_${i}`, file));
              assert.equal(
                governor.observe(shape.agent(idleTurns, 'main'), opts).action,
                'forward',
                `${label} idle ${idle} agent`,
              );
              const idleSum = governor.observe(shape.summarize(`idle ${idle} ${label}`), opts);
              assert.equal(idleSum.action, 'forward', `${label} idle ${idle} sum`);
              assert.equal(
                idleSum.snapshot.compactions,
                1 + idle,
                `${label} idle ${idle} compactions`,
              );
              assert.equal(
                idleSum.snapshot.epochsWithoutProgress,
                idle - 1,
                `${label} idle ${idle} epochs`,
              );
            }

            // The (patienceK + 1)-th idle cycle triggers the refusal.
            const finalTurns = FILES.map((file, i) => readTurn(`dp_final_${i}`, file));
            assert.equal(
              governor.observe(shape.agent(finalTurns, 'main'), opts).action,
              'forward',
              `${label} final agent`,
            );
            const refused = governor.observe(shape.summarize(`final ${label}`), opts);
            assert.equal(refused.action, 'refuse', `${label} final refuses`);
            assert.equal(refused.snapshot.trigger, 'epochs', `${label} trigger`);
            assert.equal(refused.snapshot.compactions, patienceK + 2, `${label} final compactions`);
            assert.equal(
              refused.snapshot.epochsWithoutProgress,
              patienceK,
              `${label} final epochs`,
            );
          }
        }
      }
    }
  }
});

test('progress on a parallel conversation between paired compaction halves does not split the pair', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    for (const kind of ['result', 'write']) {
      const makeSubTurn = (tag) =>
        kind === 'write'
          ? {
              id: `par_sub_${tag}`,
              tool: 'edit',
              args: { path: FILES[0].path, old: 'a', new: `${ARG_MARKER} sub ${shapeName} ${tag}` },
              result: 'ok',
            }
          : {
              id: `par_sub_${tag}`,
              tool: 'read',
              args: { path: `src/${PATH_MARKER}/sub-${tag}.txt` },
              result: fileText(`par-${shapeName}-${tag}`, 2),
            };

      const mainMeta = { pathname: shape.pathname, conversationId: 'conv-main' };
      const subMeta = { pathname: shape.pathname, conversationId: 'conv-sub' };

      // Ordering 1: summary on conv-main -> progress on conv-sub -> size drop on conv-main (K=4).
      {
        const label = `${shapeName}/${kind}/sum-sub-drop`;
        const { governor } = makeGovernor('enforce', { patienceK: 4 });
        const grow = FILES.map((file, i) => readTurn(`ps1_${kind}_${i}`, file));
        governor.observe(shape.agent(grow, 'main'), mainMeta);

        const sumOut = governor.observe(shape.summarize(`s1 ${label}`), mainMeta);
        assert.equal(sumOut.action, 'forward', `${label} sum`);
        assert.equal(sumOut.snapshot.compactions, 1, `${label} sum compactions`);
        assert.equal(sumOut.snapshot.epochsWithoutProgress, 0, `${label} sum epochs`);

        const subOut = governor.observe(shape.agent([makeSubTurn(`s1_${kind}`)], 'sub'), subMeta);
        assert.equal(subOut.action, 'forward', `${label} sub`);
        assert.equal(subOut.snapshot.compactions, 1, `${label} sub compactions`);

        const dropOut = governor.observe(
          shape.agent([readTurn(`ps1_drop_${kind}`, FILES[0])], 'main'),
          mainMeta,
        );
        assert.equal(dropOut.action, 'forward', `${label} drop`);
        assert.equal(dropOut.snapshot.compactions, 1, `${label} drop coalesced`);
        assert.equal(dropOut.snapshot.epochsWithoutProgress, 0, `${label} drop epochs`);

        // Four further idle cycles forward; the fifth refuses.
        for (let idle = 1; idle <= 4; idle += 1) {
          const idleTurns = FILES.map((file, i) => readTurn(`ps1_i_${idle}_${i}`, file));
          governor.observe(shape.agent(idleTurns, 'main'), mainMeta);
          const out = governor.observe(shape.summarize(`s1 idle ${idle} ${label}`), mainMeta);
          assert.equal(out.action, 'forward', `${label} idle ${idle}`);
          assert.equal(out.snapshot.compactions, 1 + idle, `${label} idle ${idle} compactions`);
          assert.equal(out.snapshot.epochsWithoutProgress, idle - 1, `${label} idle ${idle} ep`);
        }
        const finalTurns = FILES.map((file, i) => readTurn(`ps1_final_${i}`, file));
        governor.observe(shape.agent(finalTurns, 'main'), mainMeta);
        const refused = governor.observe(shape.summarize(`s1 final ${label}`), mainMeta);
        assert.equal(refused.action, 'refuse', `${label} final refuses`);
        assert.equal(refused.snapshot.trigger, 'epochs', `${label} trigger`);
        assert.equal(refused.snapshot.compactions, 6, `${label} final compactions`);
        assert.equal(refused.snapshot.epochsWithoutProgress, 4, `${label} final epochs`);
      }

      // Ordering 2: size drop on conv-main -> progress on conv-sub -> summary on conv-main (K=2).
      {
        const label = `${shapeName}/${kind}/drop-sub-sum`;
        const { governor } = makeGovernor('enforce', { patienceK: 2 });
        const grow = FILES.map((file, i) => readTurn(`ps2_${kind}_${i}`, file));
        governor.observe(shape.agent(grow, 'main'), mainMeta);

        const dropOut = governor.observe(
          shape.agent([readTurn(`ps2_drop_${kind}`, FILES[0])], 'main'),
          mainMeta,
        );
        assert.equal(dropOut.action, 'forward', `${label} drop`);
        assert.equal(dropOut.snapshot.compactions, 1, `${label} drop compactions`);
        assert.equal(dropOut.snapshot.epochsWithoutProgress, 0, `${label} drop epochs`);

        const subOut = governor.observe(shape.agent([makeSubTurn(`s2_${kind}`)], 'sub'), subMeta);
        assert.equal(subOut.action, 'forward', `${label} sub`);
        assert.equal(subOut.snapshot.compactions, 1, `${label} sub compactions`);

        const sumOut = governor.observe(shape.summarize(`s2 ${label}`), mainMeta);
        assert.equal(sumOut.action, 'forward', `${label} sum`);
        assert.equal(sumOut.snapshot.compactions, 1, `${label} sum coalesced`);
        assert.equal(sumOut.snapshot.epochsWithoutProgress, 0, `${label} sum epochs`);

        // Two further idle cycles forward; the third refuses.
        for (let idle = 1; idle <= 2; idle += 1) {
          const idleTurns = FILES.map((file, i) => readTurn(`ps2_i_${idle}_${i}`, file));
          governor.observe(shape.agent(idleTurns, 'main'), mainMeta);
          const out = governor.observe(shape.summarize(`s2 idle ${idle} ${label}`), mainMeta);
          assert.equal(out.action, 'forward', `${label} idle ${idle}`);
          assert.equal(out.snapshot.compactions, 1 + idle, `${label} idle ${idle} compactions`);
          assert.equal(out.snapshot.epochsWithoutProgress, idle - 1, `${label} idle ${idle} ep`);
        }
        const finalTurns = FILES.map((file, i) => readTurn(`ps2_final_${i}`, file));
        governor.observe(shape.agent(finalTurns, 'main'), mainMeta);
        const refused = governor.observe(shape.summarize(`s2 final ${label}`), mainMeta);
        assert.equal(refused.action, 'refuse', `${label} final refuses`);
        assert.equal(refused.snapshot.trigger, 'epochs', `${label} trigger`);
        assert.equal(refused.snapshot.compactions, 4, `${label} final compactions`);
        assert.equal(refused.snapshot.epochsWithoutProgress, 2, `${label} final epochs`);
      }
    }
  }
});

test('next real compaction still counts after a completed pair or an intervening same-size idle turn', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    // drop -> non-drop same-size idle turn on the same thread -> summary opens compaction #2.
    {
      const { governor } = makeGovernor('enforce', { patienceK: 2 });
      const opts = { pathname: shape.pathname, conversationId: 'conv-main' };
      const grow = FILES.map((file, i) => readTurn(`nc1_g_${i}`, file));
      governor.observe(shape.agent(grow, 'main'), opts);

      const dropOut = governor.observe(shape.agent([readTurn('nc1_drop', FILES[0])], 'main'), opts);
      assert.equal(dropOut.snapshot.compactions, 1, `${shapeName} drop`);
      assert.equal(dropOut.snapshot.epochsWithoutProgress, 0, `${shapeName} drop ep`);

      const idleSameSize = governor.observe(
        shape.agent([readTurn('nc1_same', FILES[0])], 'main'),
        opts,
      );
      assert.equal(idleSameSize.snapshot.compactions, 1, `${shapeName} same-size idle`);

      const sumOut = governor.observe(shape.summarize(`nc1 sum ${shapeName}`), opts);
      assert.equal(sumOut.action, 'forward', `${shapeName} sum 2 forward`);
      assert.equal(sumOut.snapshot.compactions, 2, `${shapeName} sum 2 opens compaction`);
      assert.equal(sumOut.snapshot.epochsWithoutProgress, 1, `${shapeName} sum 2 idle epoch`);
    }

    // summary -> drop completes the pair on conv-main; a subsequent summary or drop opens compaction #2.
    {
      const { governor } = makeGovernor('enforce', { patienceK: 2 });
      const opts = { pathname: shape.pathname, conversationId: 'conv-main' };
      const hugeGrow = [
        ...FILES.map((file, i) => readTurn(`nc2_g_${i}`, file)),
        readTurn('nc2_g_extra', {
          path: `src/${PATH_MARKER}/extra.txt`,
          text: fileText('extra', 600),
        }),
      ];
      governor.observe(shape.agent(hugeGrow, 'main'), opts);

      const sum1 = governor.observe(
        shape.summarize(`nc2 sum 1 ${shapeName}\n${SUMMARY_TRANSCRIPT}`),
        opts,
      );
      assert.equal(sum1.snapshot.compactions, 1, `${shapeName} sum 1`);

      const drop1 = governor.observe(
        shape.agent(
          FILES.map((file, i) => readTurn(`nc2_d1_${i}`, file)),
          'main',
        ),
        opts,
      );
      assert.equal(drop1.snapshot.compactions, 1, `${shapeName} drop 1 coalesced`);
      assert.equal(drop1.snapshot.epochsWithoutProgress, 0, `${shapeName} drop 1 ep`);

      // Subsequent drop (still no progress) opens compaction #2.
      const drop2 = governor.observe(shape.agent([readTurn('nc2_d2', FILES[0])], 'main'), opts);
      assert.equal(drop2.action, 'forward', `${shapeName} drop 2 forward`);
      assert.equal(drop2.snapshot.compactions, 2, `${shapeName} drop 2 opens compaction`);
      assert.equal(drop2.snapshot.epochsWithoutProgress, 1, `${shapeName} drop 2 idle epoch`);

      // Subsequent summary after a completed summary -> drop pair opens compaction #2.
      const { governor: gov2 } = makeGovernor('enforce', { patienceK: 2 });
      gov2.observe(shape.agent(hugeGrow, 'main'), opts);
      gov2.observe(shape.summarize(`nc2b sum 1 ${shapeName}\n${SUMMARY_TRANSCRIPT}`), opts);
      const completedDrop = gov2.observe(
        shape.agent([readTurn('nc2b_d1', FILES[0])], 'main'),
        opts,
      );
      assert.equal(completedDrop.snapshot.compactions, 1, `${shapeName} nc2b coalesced`);
      const sum2 = gov2.observe(shape.summarize(`nc2b sum 2 ${shapeName}`), opts);
      assert.equal(sum2.action, 'forward', `${shapeName} nc2b sum 2 forward`);
      assert.equal(sum2.snapshot.compactions, 2, `${shapeName} nc2b sum 2 opens compaction`);
      assert.equal(sum2.snapshot.epochsWithoutProgress, 1, `${shapeName} nc2b sum 2 idle epoch`);
    }
  }
});

test('progress on the first request after a size-drop compaction belongs to the new epoch', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce', { patienceK: 2 });
    const opts = { pathname: shape.pathname };
    // Cycle 1 reads the three files, growing well past the 16 KiB drop base.
    const first = [];
    for (let i = 0; i < FILES.length; i += 1) {
      first.push(readTurn(`p1_${i}`, FILES[i]));
      governor.observe(shape.agent(first, `cycle 1 ${'x'.repeat(20000)}`), opts);
    }
    // Cycle 2 starts after a size-drop compaction, and its first request
    // carries a new edit.
    const second = [
      {
        id: 'pw_2',
        tool: 'edit',
        args: { path: FILES[0].path, old: 'a', new: `${ARG_MARKER} post-drop` },
        result: 'ok',
      },
    ];
    governor.observe(shape.agent(second, 'cycle 2'), opts);
    for (let i = 0; i < FILES.length; i += 1) {
      second.push(readTurn(`p2_${i}`, FILES[i]));
      governor.observe(shape.agent(second, `cycle 2 ${'y'.repeat(7000 * i)}`), opts);
    }
    assert.equal(governor.snapshot().compactions, 1, `${shapeName} cycle 2 compaction`);
    // Cycle 3 is idle re-reads after another size drop: one epoch without progress.
    const third = [];
    for (let i = 0; i < FILES.length; i += 1) {
      third.push(readTurn(`p3_${i}`, FILES[i]));
      const out = governor.observe(shape.agent(third, `cycle 3 ${'z'.repeat(7000 * i)}`), opts);
      assert.equal(out.action, 'forward', `${shapeName} cycle 3`);
    }
    assert.equal(governor.snapshot().compactions, 2, `${shapeName} cycle 3 compaction`);
    assert.equal(governor.snapshot().epochsWithoutProgress, 0, `${shapeName} edit credited`);
    // Cycle 4 is idle again: one epoch without progress so far, no trip at K = 2.
    const fourth = [];
    for (let i = 0; i < FILES.length; i += 1) {
      fourth.push(readTurn(`p4_${i}`, FILES[i]));
      const out = governor.observe(shape.agent(fourth, `cycle 4 ${'w'.repeat(7000 * i)}`), opts);
      assert.equal(out.action, 'forward', `${shapeName} cycle 4`);
    }
    const snap = governor.snapshot();
    assert.equal(snap.compactions, 3, `${shapeName} cycle 4 compaction`);
    assert.equal(snap.epochsWithoutProgress, 1, `${shapeName} one idle epoch`);
    assert.equal(snap.tripped, false, `${shapeName} no premature trip`);
  }
});

test('control: normal multi-turn tool use never trips and state stays within the inputs', () => {
  const shape = SHAPES.chat;
  const { governor, logs } = makeGovernor('enforce');
  const opts = { pathname: shape.pathname };
  const turns = [];
  let lines = 0;
  for (let step = 0; step < 30; step += 1) {
    if (step % 3 === 0) {
      turns.push({
        id: `read_${step}`,
        tool: 'read',
        args: { path: `src/${PATH_MARKER}/file-${step}.txt` },
        result: fileText(`file-${step}`, 12),
      });
      lines += 12;
    } else if (step % 3 === 1) {
      turns.push({
        id: `edit_${step}`,
        tool: 'edit',
        args: { path: `src/${PATH_MARKER}/file-${step}.txt`, new: `${ARG_MARKER} ${step}` },
        result: 'ok',
      });
      lines += 1;
    } else {
      turns.push({
        id: `test_${step}`,
        tool: 'exec',
        args: { command: 'npm test' },
        result: `run ${step}\n${'ok '.repeat(30)}\npassed ${step} of ${step}`,
      });
      lines += 3;
    }
    assert.equal(governor.observe(shape.agent(turns), opts).action, 'forward');
  }
  const snap = governor.snapshot();
  assert.equal(snap.tripped, false);
  assert.equal(snap.compactions, 0);
  assert.equal(snap.epochsWithoutProgress, 0);
  assert.equal(snap.requests, 30);
  assert.equal(snap.readResults, 30);
  assert.equal(snap.writeCalls, 10);
  // 10 reads and 10 test runs with new output, plus 10 new writes.
  assert.equal(snap.progressEvents, 30);
  assert.equal(snap.lastProgressRequest, 30);
  assert.equal(snap.tracked.resultIds, 30);
  assert.equal(snap.tracked.writeFingerprints, 10);
  assert.equal(snap.tracked.requestHashes, 30);
  assert.ok(snap.tracked.lineHashes <= lines);
  assert.deepEqual(logs, []);
});

test('a repeated identical write is not progress, a write with different arguments is', () => {
  for (const shape of Object.values(SHAPES)) {
    const { governor } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    const edit = (id, text) => ({
      id,
      tool: 'client__Edit',
      args: { path: FILES[0].path, old: 'a', new: text },
      result: 'ok',
    });
    const turns = [edit('w1', 'first')];
    assert.equal(governor.observe(shape.agent(turns), opts).snapshot.progressEvents, 1);
    // Same tool and arguments under a new id, with keys in another order.
    turns.push({ ...edit('w2', 'first'), args: { new: 'first', old: 'a', path: FILES[0].path } });
    let snap = governor.observe(shape.agent(turns), opts).snapshot;
    assert.equal(snap.progressEvents, 1);
    assert.equal(snap.writeCalls, 1);
    assert.equal(snap.lastProgressRequest, 1);
    turns.push(edit('w3', 'second'));
    snap = governor.observe(shape.agent(turns), opts).snapshot;
    assert.equal(snap.progressEvents, 2);
    assert.equal(snap.writeCalls, 2);
    assert.equal(snap.lastProgressRequest, 3);
  }
});

test('a write resets the epoch count only when its arguments are new', () => {
  const shape = SHAPES.chat;
  const { governor } = makeGovernor('enforce');
  const opts = { pathname: shape.pathname };
  const edit = (id, text) => ({
    id,
    tool: 'apply_patch',
    args: { patch: `${ARG_MARKER} ${text}` },
    result: 'ok',
  });
  governor.observe(shape.agent([edit('w0', 'first')], 'start'), opts);
  runLivelock(governor, shape, 'summarize', 3);
  assert.equal(governor.snapshot().epochsWithoutProgress, 2);
  let snap = governor.observe(shape.agent([edit('w1', 'first')], 'repeat'), opts).snapshot;
  assert.equal(snap.epochsWithoutProgress, 2);
  snap = governor.observe(shape.agent([edit('w2', 'second')], 'new'), opts).snapshot;
  assert.equal(snap.epochsWithoutProgress, 0);
});

test('shell tools are not writes: only new output counts', () => {
  const shape = SHAPES.chat;
  const { governor } = makeGovernor('enforce');
  const opts = { pathname: shape.pathname };
  const failing = (id) => ({
    id,
    tool: 'exec',
    args: { command: `echo ${id}` },
    result: `error: the same failure every time ${'e'.repeat(60)}`,
  });
  const turns = [failing('e1')];
  assert.equal(governor.observe(shape.agent(turns), opts).snapshot.progressEvents, 1);
  turns.push(failing('e2'), failing('e3'));
  const snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.progressEvents, 1);
  assert.equal(snap.writeCalls, 0);
});

test('a re-read of earlier content under a new id is not progress', () => {
  for (const shape of Object.values(SHAPES)) {
    const { governor } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    const turns = [readTurn('first', FILES[0])];
    assert.equal(governor.observe(shape.agent(turns), opts).snapshot.progressEvents, 1);
    turns.push(readTurn('second', FILES[0]));
    let snap = governor.observe(shape.agent(turns), opts).snapshot;
    assert.equal(snap.progressEvents, 1);
    assert.equal(snap.readResults, 2);
    // Under 10% new lines is still a re-read.
    turns.push({ ...readTurn('third', FILES[0]), result: `${FILES[0].text}\none new line` });
    snap = governor.observe(shape.agent(turns), opts).snapshot;
    assert.equal(snap.progressEvents, 1);
    // 10% or more new lines is progress.
    turns.push({
      ...readTurn('fourth', FILES[0]),
      result: `${FILES[0].text}\n${fileText('extra', 20)}`,
    });
    snap = governor.observe(shape.agent(turns), opts).snapshot;
    assert.equal(snap.progressEvents, 2);
  }
});

test('heavily repeated lines count occurrences in the unseen ratio and cannot suppress a livelock stop', () => {
  const shape = SHAPES.chat;
  const opts = { pathname: shape.pathname };
  const oldLine = `${CONTENT_MARKER} repeated line ${'r'.repeat(60)}`;
  assert.ok(oldLine.length >= GOVERNOR_DEFAULTS.minResultChars);

  const { governor } = makeGovernor('enforce');
  const turns = [{ id: 'rep-seed', tool: 'read', args: { path: FILES[0].path }, result: oldLine }];
  assert.equal(governor.observe(shape.agent(turns), opts).snapshot.progressEvents, 1);

  // 100 repetitions of the old line + 1 new line (plus blanks) = 1/101 (< 10%), not progress.
  turns.push({
    id: 'rep-100-plus-1',
    tool: 'read',
    args: { path: FILES[0].path },
    result: [...Array(100).fill(oldLine), '', '   ', `${CONTENT_MARKER} single new line 1`].join(
      '\n',
    ),
  });
  let snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.progressEvents, 1);
  assert.equal(snap.readResults, 2);

  // 100 repetitions of the old line + 20 repetitions of a single new line = 1/120 (< 10%).
  turns.push({
    id: 'rep-100-plus-20-same-new',
    tool: 'read',
    args: { path: FILES[0].path },
    result: [
      ...Array(100).fill(oldLine),
      ...Array(20).fill(`${CONTENT_MARKER} single repeated new line`),
    ].join('\n'),
  });
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.progressEvents, 1);
  assert.equal(snap.readResults, 3);

  // Exact 10% boundary: 10 old + 1 new = 1/11 (< 10%), not progress.
  turns.push({
    id: 'rep-10-plus-1',
    tool: 'read',
    args: { path: FILES[0].path },
    result: [...Array(10).fill(oldLine), `${CONTENT_MARKER} boundary miss`].join('\n'),
  });
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.progressEvents, 1);

  // Exact 10% boundary: 9 old + 1 new = 1/10 (>= 10%), progress.
  turns.push({
    id: 'rep-9-plus-1',
    tool: 'read',
    args: { path: FILES[0].path },
    result: [...Array(9).fill(oldLine), `${CONTENT_MARKER} boundary hit`].join('\n'),
  });
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.progressEvents, 2);

  // 100 old + 12 distinct new lines = 12/112 (>= 10%), progress.
  turns.push({
    id: 'rep-100-plus-12-new',
    tool: 'read',
    args: { path: FILES[0].path },
    result: [
      ...Array(100).fill(oldLine),
      ...Array.from({ length: 12 }, (_, i) => `${CONTENT_MARKER} distinct new line ${i}`),
    ].join('\n'),
  });
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.progressEvents, 3);

  // Behavioral livelock repro: repeated old lines plus 1 new line per cycle must not suppress stop.
  const livelock = makeGovernor('enforce', { patienceK: 2 }).governor;
  assert.equal(
    livelock.observe(
      shape.agent([
        { id: 'll-seed', tool: 'read', args: { path: FILES[0].path }, result: oldLine },
      ]),
      opts,
    ).action,
    'forward',
  );
  assert.equal(livelock.observe(shape.summarize('ll-c0'), opts).action, 'forward');
  assert.equal(livelock.snapshot().epochsWithoutProgress, 0);

  for (let cycle = 1; cycle <= 2; cycle += 1) {
    const padded = [...Array(100).fill(oldLine), `${CONTENT_MARKER} noise line ${cycle}`].join(
      '\n',
    );
    const agentOut = livelock.observe(
      shape.agent([
        { id: `ll-${cycle}`, tool: 'read', args: { path: FILES[0].path }, result: padded },
      ]),
      opts,
    );
    assert.equal(agentOut.action, 'forward');
    const sumOut = livelock.observe(shape.summarize(`ll-c${cycle}`), opts);
    assert.equal(sumOut.snapshot.epochsWithoutProgress, cycle);
    assert.equal(sumOut.action, cycle === 2 ? 'refuse' : 'forward');
  }
});

test('a short result is never progress', () => {
  const shape = SHAPES.anthropic;
  const { governor } = makeGovernor('enforce');
  const turns = [
    { id: 's1', tool: 'exec', args: { command: 'true' }, result: 'ok' },
    { id: 's2', tool: 'exec', args: { command: 'false' }, result: 'exit code 1' },
  ];
  const snap = governor.observe(shape.agent(turns), { pathname: shape.pathname }).snapshot;
  assert.equal(snap.progressEvents, 0);
  assert.equal(snap.readResults, 2);
});

test('missing tool-result ids never count as progress or reset epochs', () => {
  const missingResultBodies = {
    chat: (text) => ({
      model: 'coding',
      tools: TOOLS.map((t) => ({ type: 'function', function: t })),
      messages: [
        { role: 'user', content: 'task' },
        { role: 'tool', content: text },
        { role: 'tool', tool_call_id: '', content: `${text}\nextra-empty` },
        { role: 'tool', tool_call_id: '   ', content: `${text}\nextra-spaces` },
      ],
    }),
    anthropic: (text) => ({
      model: 'coding',
      tools: TOOLS,
      messages: [
        { role: 'user', content: 'task' },
        {
          role: 'user',
          content: [
            { type: 'tool_result', content: [{ type: 'text', text }] },
            { type: 'tool_result', tool_use_id: '', content: `${text}\nextra-empty` },
            { type: 'tool_result', tool_use_id: '   ', content: `${text}\nextra-spaces` },
          ],
        },
      ],
    }),
    responses: (text) => ({
      model: 'coding',
      tools: TOOLS.map((t) => ({ type: 'function', ...t })),
      input: [
        { role: 'user', content: 'task' },
        { type: 'function_call_output', output: text },
        { type: 'function_call_output', call_id: '', output: `${text}\nextra-empty` },
        { type: 'function_call_output', call_id: '   ', output: `${text}\nextra-spaces` },
      ],
    }),
  };

  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    const snap = governor.observe(
      missingResultBodies[shapeName](fileText(`noid-${shapeName}`, 4)),
      opts,
    ).snapshot;
    assert.equal(snap.progressEvents, 0, `${shapeName} progressEvents`);
    assert.equal(snap.readResults, 0, `${shapeName} readResults`);
    assert.equal(snap.tracked.resultIds, 0, `${shapeName} resultIds`);
    assert.equal(snap.tracked.lineHashes, 0, `${shapeName} lineHashes`);

    // Injecting fresh 64+ char results without IDs during a livelock must not suppress the stop.
    const livelock = makeGovernor('enforce', { patienceK: 2 }).governor;
    const base = [readTurn('seed', FILES[0])];
    assert.equal(livelock.observe(shape.agent(base, 'seed'), opts).action, 'forward');
    assert.equal(livelock.observe(shape.summarize('c1'), opts).action, 'forward');
    assert.equal(livelock.snapshot().epochsWithoutProgress, 0);
    assert.equal(
      livelock.observe(missingResultBodies[shapeName](fileText(`c2-${shapeName}`, 4)), opts).action,
      'forward',
    );
    assert.equal(livelock.observe(shape.summarize('c2'), opts).action, 'forward');
    assert.equal(livelock.snapshot().epochsWithoutProgress, 1);
    assert.equal(
      livelock.observe(missingResultBodies[shapeName](fileText(`c3-${shapeName}`, 4)), opts).action,
      'forward',
    );
    const stopped = livelock.observe(shape.summarize('c3'), opts);
    assert.equal(stopped.action, 'refuse', `${shapeName} must still refuse at K=2`);
    assert.equal(stopped.snapshot.epochsWithoutProgress, 2);

    // Even after lineCapReached, missing-ID results must not count as progress.
    const capped = makeGovernor('enforce', { maxSeenLines: 10 }).governor;
    const capTurn = {
      id: 'fill-cap',
      tool: 'read',
      args: { path: FILES[0].path },
      result: fileText('cap', 12),
    };
    const afterCap = capped.observe(shape.agent([capTurn], 'cap'), opts).snapshot;
    assert.equal(afterCap.progressEvents, 1, `${shapeName} cap trigger`);
    const afterMissing = capped.observe(
      missingResultBodies[shapeName](fileText(`post-cap-${shapeName}`, 4)),
      opts,
    ).snapshot;
    assert.equal(afterMissing.progressEvents, 1, `${shapeName} missing id ignored after cap`);
  }
});

test('full-transcript summarization livelock is refused at the 4th epoch without progress', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    const results = [];
    for (let cycle = 1; cycle <= 5; cycle += 1) {
      const turns = [];
      for (let i = 0; i < FILES.length; i += 1) {
        turns.push(readTurn(`hist_${cycle}_${i}`, FILES[i]));
        results.push({
          cycle,
          kind: 'agent',
          ...governor.observe(shape.agent(turns, `task after compaction ${cycle}`), opts),
        });
      }
      results.push({
        cycle,
        kind: 'summary',
        ...governor.observe(shape.summarizeWithHistory(turns, `cycle ${cycle}`), opts),
      });
    }
    const refused = results.filter((r) => r.action === 'refuse');
    assert.equal(refused.length, 1, `${shapeName} refused count`);
    assert.equal(results.at(-1).action, 'refuse', `${shapeName} last refused`);
    assert.deepEqual(
      { cycle: results.at(-1).cycle, kind: results.at(-1).kind },
      { cycle: 5, kind: 'summary' },
    );
    const snap = results.at(-1).snapshot;
    assert.equal(snap.trigger, 'epochs', `${shapeName} trigger`);
    assert.equal(snap.epochsWithoutProgress, 4, `${shapeName} epochsWithoutProgress`);
    assert.equal(snap.compactions, 5, `${shapeName} compactions`);
    assert.equal(snap.consecutiveSummarizations, 1, `${shapeName} consecutiveSummarizations`);
    assert.equal(snap.requests, 20, `${shapeName} requests`);
    assert.equal(snap.progressEvents, 3, `${shapeName} progressEvents`);
  }
});

test('full-transcript summarization storm trips at 12 consecutive requests', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    const turns = [readTurn('s_init', FILES[0])];
    assert.equal(governor.observe(shape.agent(turns), opts).action, 'forward');
    for (let i = 1; i <= 11; i += 1) {
      const out = governor.observe(shape.summarizeWithHistory(turns, `storm ${i}`), opts);
      assert.equal(out.action, 'forward', `${shapeName} summarization ${i}`);
      assert.equal(out.snapshot.consecutiveSummarizations, i, `${shapeName} count ${i}`);
      assert.equal(out.snapshot.compactions, 1, `${shapeName} compactions ${i}`);
    }
    const twelfth = governor.observe(shape.summarizeWithHistory(turns, 'storm 12'), opts);
    assert.equal(twelfth.action, 'refuse', `${shapeName} 12th refused`);
    assert.equal(twelfth.snapshot.trigger, 'summarizations', `${shapeName} trigger`);
    assert.equal(twelfth.snapshot.consecutiveSummarizations, 12);
    assert.equal(twelfth.snapshot.compactions, 1);
  }
});

test('full-transcript summarization credits unseen pre-compaction tool traffic to the closing epoch', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    assert.equal(governor.observe(shape.agent([], 'start'), opts).action, 'forward');
    const turns = [readTurn(`pre_${shapeName}`, FILES[0])];
    const first = governor.observe(shape.summarizeWithHistory(turns, 'first'), opts);
    assert.equal(first.action, 'forward');
    assert.equal(first.snapshot.progressEvents, 1, `${shapeName} progressEvents`);
    assert.equal(first.snapshot.compactions, 1, `${shapeName} compactions`);
    assert.equal(first.snapshot.epochsWithoutProgress, 0, `${shapeName} epochsWithoutProgress`);
    assert.equal(first.snapshot.consecutiveSummarizations, 1, `${shapeName} consecutive`);

    const retry = governor.observe(shape.summarizeWithHistory(turns, 'retry'), opts);
    assert.equal(retry.action, 'forward');
    assert.equal(retry.snapshot.compactions, 1, `${shapeName} retry not double-counted`);
    assert.equal(retry.snapshot.consecutiveSummarizations, 2, `${shapeName} retry consecutive`);
  }
});

test('tool-less request with current-turn tool traffic is classified as an agent request', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const { governor } = makeGovernor('enforce');
    const opts = { pathname: shape.pathname };
    assert.equal(governor.observe(shape.agent([], 'start'), opts).action, 'forward');
    const agentBody = shape.agent([readTurn(`curr_${shapeName}`, FILES[0])], 'turn');
    delete agentBody.tools;
    const out = governor.observe(agentBody, opts);
    assert.equal(out.action, 'forward');
    assert.equal(out.snapshot.compactions, 0, `${shapeName} compactions`);
    assert.equal(out.snapshot.consecutiveSummarizations, 0, `${shapeName} consecutive`);
  }

  // A trailing system message after a tool result still leaves current-turn traffic active.
  const { governor } = makeGovernor('enforce');
  const opts = { pathname: SHAPES.chat.pathname };
  assert.equal(governor.observe(SHAPES.chat.agent([], 'start'), opts).action, 'forward');
  const chatWithSystem = SHAPES.chat.agent([readTurn('curr_sys', FILES[0])], 'turn');
  delete chatWithSystem.tools;
  chatWithSystem.messages.push({ role: 'system', content: 'note' });
  const out = governor.observe(chatWithSystem, opts);
  assert.equal(out.action, 'forward');
  assert.equal(out.snapshot.compactions, 0);
  assert.equal(out.snapshot.consecutiveSummarizations, 0);
});

test('short results do not consume seenLineHashes capacity or trigger fail-open at the cap', () => {
  const shape = SHAPES.anthropic;
  const opts = { pathname: shape.pathname };
  const { governor, logs } = makeGovernor('enforce', { maxSeenLines: 5 });
  const fiveLines = Array.from({ length: 5 }, (_, i) => `unique line ${i} ${'z'.repeat(10)}`).join(
    '\n',
  );
  assert.ok(fiveLines.length >= GOVERNOR_DEFAULTS.minResultChars);
  const turns = [{ id: 'fill', tool: 'read', args: { path: FILES[0].path }, result: fiveLines }];
  let snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.tracked.lineHashes, 5);
  assert.equal(snap.progressEvents, 1);
  assert.equal(snap.readResults, 1);
  assert.deepEqual(logs, []);

  // A short result under a new ID must not consume capacity or trip seen_line_cap.
  turns.push({
    id: 'short-at-limit',
    tool: 'exec',
    args: { command: 'echo' },
    result: 'short unique line',
  });
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.tracked.lineHashes, 5);
  assert.equal(snap.progressEvents, 1);
  assert.equal(snap.readResults, 2);
  assert.deepEqual(logs, []);

  // Trigger seen_line_cap with a >= 64-char result containing new lines.
  turns.push({
    id: 'overflow',
    tool: 'read',
    args: { path: FILES[1].path },
    result: fileText('overflow', 2),
  });
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.progressEvents, 2);
  assert.deepEqual(logs, ['progress governor: request not scored reason=seen_line_cap']);

  // Short results remain non-progress even after lineCapReached.
  turns.push({ id: 'short-after-cap', tool: 'exec', args: { command: 'true' }, result: 'ok' });
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.progressEvents, 2);
  assert.equal(snap.readResults, 4);
});

test('canonicalJson omits undefined object properties while keeping array semantics', () => {
  const shape = SHAPES.anthropic;
  const opts = { pathname: shape.pathname };
  const { governor } = makeGovernor('enforce');
  const turns = [
    {
      id: 'u1',
      tool: 'edit',
      args: { path: FILES[0].path, old: 'a', new: 'first' },
      result: 'ok',
    },
    {
      id: 'u2',
      tool: 'edit',
      args: { path: FILES[0].path, old: 'a', new: 'first', extra: undefined },
      result: 'ok',
    },
  ];
  let snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.writeCalls, 1);
  assert.equal(snap.progressEvents, 1);

  turns.push({
    id: 'u3',
    tool: 'edit',
    args: { path: FILES[0].path, old: 'a', new: 'first', extra: null },
    result: 'ok',
  });
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.writeCalls, 2);
  assert.equal(snap.progressEvents, 2);

  turns.push(
    {
      id: 'arr1',
      tool: 'edit',
      args: { path: FILES[0].path, items: [1, undefined] },
      result: 'ok',
    },
    {
      id: 'arr2',
      tool: 'edit',
      args: { path: FILES[0].path, items: [1, null] },
      result: 'ok',
    },
  );
  snap = governor.observe(shape.agent(turns), opts).snapshot;
  assert.equal(snap.writeCalls, 3);
  assert.equal(snap.progressEvents, 3);
});

test('parallel tool calls in one assistant message are scored individually', () => {
  const { governor } = makeGovernor('enforce');
  const body = {
    tools: TOOLS,
    messages: [
      { role: 'user', content: 'task' },
      {
        role: 'assistant',
        tool_calls: FILES.map((file, i) => ({
          id: `p${i}`,
          type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: file.path }) },
        })),
      },
      ...FILES.map((file, i) => ({ role: 'tool', tool_call_id: `p${i}`, content: file.text })),
    ],
  };
  const snap = governor.observe(body, { pathname: '/v1/chat/completions' }).snapshot;
  assert.equal(snap.progressEvents, 3);
  assert.equal(snap.readResults, 3);
});

test('a duplicate request is counted once', () => {
  const shape = SHAPES.chat;
  const { governor } = makeGovernor('enforce');
  const opts = { pathname: shape.pathname };
  const body = shape.agent([readTurn('c1', FILES[0])]);
  const text = JSON.stringify(body);
  const first = governor.observe(body, opts).snapshot;
  // The same request again, as an object, as a string and as bytes.
  for (const again of [body, text, Buffer.from(text)]) {
    assert.deepEqual(governor.observe(again, opts).snapshot, first);
  }
  assert.equal(first.requests, 1);

  // Repeats of one summarization request are one request, so they never build a storm.
  const summary = shape.summarize('same');
  for (let i = 0; i < 20; i += 1) assert.equal(governor.observe(summary, opts).action, 'forward');
  const snap = governor.snapshot();
  assert.equal(snap.requests, 2);
  assert.equal(snap.consecutiveSummarizations, 1);
  assert.equal(snap.tripped, false);
});

test('request deduplication is scoped to conversationId and pathname', () => {
  for (const [shapeName, shape] of Object.entries(SHAPES)) {
    const convA = { pathname: shape.pathname, conversationId: 'conv-a' };
    const convB = { pathname: shape.pathname, conversationId: 'conv-b' };
    const convC = { pathname: shape.pathname, conversationId: 'conv-c' };

    // Identical large agent body across two explicit conversations is observed twice.
    {
      const { governor } = makeGovernor('enforce');
      const fullBody = shape.agent(
        FILES.map((file, i) => readTurn(`dedup_${shapeName}_${i}`, file)),
        'shared',
      );
      assert.equal(governor.observe(fullBody, convA).snapshot.requests, 1, `${shapeName} conv-a`);
      assert.equal(governor.observe(fullBody, convB).snapshot.requests, 2, `${shapeName} conv-b`);
      // Retrying the same body on conv-a is deduplicated.
      assert.equal(
        governor.observe(fullBody, convA).snapshot.requests,
        2,
        `${shapeName} conv-a retry`,
      );
      // An in-place size drop on conv-b is detected because conv-b's large request was observed.
      const dropB = governor.observe(
        shape.agent([readTurn(`dedup_drop_${shapeName}`, FILES[0])], 'shared'),
        convB,
      );
      assert.equal(dropB.snapshot.requests, 3, `${shapeName} dropB requests`);
      assert.equal(dropB.snapshot.compactions, 1, `${shapeName} dropB compactions`);
    }

    // Identical summary bodies across explicit conversations still enforce at patienceK = 2.
    {
      const { governor } = makeGovernor('enforce', { patienceK: 2 });
      const summaryBody = shape.summarize('identical summary');
      const fullBody = shape.agent(
        FILES.map((file, i) => readTurn(`ds_${shapeName}_${i}`, file)),
        'main',
      );
      const idleBody = shape.agent([readTurn(`ds_idle_${shapeName}`, FILES[0])], 'idle');

      governor.observe(fullBody, convA);
      const s1 = governor.observe(summaryBody, convA);
      assert.equal(s1.action, 'forward', `${shapeName} sum conv-a`);
      assert.equal(s1.snapshot.compactions, 1, `${shapeName} sum conv-a compactions`);
      assert.equal(s1.snapshot.epochsWithoutProgress, 0, `${shapeName} sum conv-a epochs`);

      governor.observe(idleBody, convB);
      const s2 = governor.observe(summaryBody, convB);
      assert.equal(s2.action, 'forward', `${shapeName} sum conv-b`);
      assert.equal(s2.snapshot.compactions, 2, `${shapeName} sum conv-b compactions`);
      assert.equal(s2.snapshot.epochsWithoutProgress, 1, `${shapeName} sum conv-b epochs`);

      governor.observe(idleBody, convC);
      const s3 = governor.observe(summaryBody, convC);
      assert.equal(s3.action, 'refuse', `${shapeName} sum conv-c refuses`);
      assert.equal(s3.snapshot.trigger, 'epochs', `${shapeName} sum conv-c trigger`);
      assert.equal(s3.snapshot.compactions, 3, `${shapeName} sum conv-c compactions`);
      assert.equal(s3.snapshot.epochsWithoutProgress, 2, `${shapeName} sum conv-c epochs`);
    }

    // Back-to-back identical summary bodies across conversations increment consecutiveSummarizations;
    // repeating on the same conversation and pathname is deduplicated.
    {
      const { governor } = makeGovernor('enforce');
      const summaryBody = shape.summarize('back-to-back summary');
      governor.observe(shape.agent([readTurn(`bb_${shapeName}`, FILES[0])], 'main'), convA);

      const b1 = governor.observe(summaryBody, convA).snapshot;
      assert.equal(b1.requests, 2, `${shapeName} bb conv-a req`);
      assert.equal(b1.consecutiveSummarizations, 1, `${shapeName} bb conv-a consecutive`);
      const b1Retry = governor.observe(summaryBody, convA).snapshot;
      assert.equal(b1Retry.requests, 2, `${shapeName} bb conv-a retry req`);
      assert.equal(b1Retry.consecutiveSummarizations, 1, `${shapeName} bb conv-a retry consec`);

      const b2 = governor.observe(summaryBody, convB).snapshot;
      assert.equal(b2.requests, 3, `${shapeName} bb conv-b req`);
      assert.equal(b2.consecutiveSummarizations, 2, `${shapeName} bb conv-b consecutive`);
      const b2Retry = governor.observe(summaryBody, convB).snapshot;
      assert.equal(b2Retry.requests, 3, `${shapeName} bb conv-b retry req`);
      assert.equal(b2Retry.consecutiveSummarizations, 2, `${shapeName} bb conv-b retry consec`);

      const b3 = governor.observe(summaryBody, convC).snapshot;
      assert.equal(b3.requests, 4, `${shapeName} bb conv-c req`);
      assert.equal(b3.consecutiveSummarizations, 3, `${shapeName} bb conv-c consecutive`);
    }
  }

  // Identical request body sent to different governed pathnames is observed per route.
  const sharedBody = SHAPES.chat.agent([readTurn('route_1', FILES[0])], 'route-test');
  for (const conversationId of ['conv-route', undefined]) {
    const { governor } = makeGovernor('enforce');
    const chatMeta =
      conversationId === undefined
        ? { pathname: '/v1/chat/completions' }
        : { pathname: '/v1/chat/completions', conversationId };
    const messagesMeta =
      conversationId === undefined
        ? { pathname: '/v1/messages' }
        : { pathname: '/v1/messages', conversationId };
    const label = conversationId ?? 'no-conv';

    assert.equal(governor.observe(sharedBody, chatMeta).snapshot.requests, 1, `${label} chat`);
    assert.equal(
      governor.observe(sharedBody, chatMeta).snapshot.requests,
      1,
      `${label} chat retry`,
    );
    assert.equal(
      governor.observe(sharedBody, messagesMeta).snapshot.requests,
      2,
      `${label} messages`,
    );
    assert.equal(
      governor.observe(sharedBody, messagesMeta).snapshot.requests,
      2,
      `${label} messages retry`,
    );
  }
});

test('malformed, unknown and oversized bodies are forwarded without a throw', () => {
  const { governor, logs } = makeGovernor('enforce');
  const opts = { pathname: '/v1/chat/completions' };
  const cyclic = { messages: [] };
  cyclic.self = cyclic;
  // Serializes once, then throws while the transcript is read.
  let reads = 0;
  const hostile = {
    get messages() {
      reads += 1;
      if (reads % 2 === 0) throw new Error(`${CONTENT_MARKER} from a getter`);
      return [{ role: 'user', content: `hostile ${reads}` }];
    },
  };
  const bodies = [
    undefined,
    null,
    42,
    true,
    '',
    '{',
    'not json',
    '[]',
    '"text"',
    [],
    Buffer.from([0xff, 0xfe]),
    {},
    { prompt: 'legacy completion' },
    { messages: 'not a list' },
    { input: 7 },
    { messages: [null, 3, 'x', { role: 'tool' }, { role: 'assistant', tool_calls: [null, {}] }] },
    { input: [null, { type: 'function_call' }, { type: 'function_call_output' }] },
    {
      messages: [{ role: 'user', content: [null, { type: 'tool_result' }, { type: 'tool_use' }] }],
    },
    cyclic,
    hostile,
  ];
  for (const body of bodies) {
    for (const meta of [opts, undefined, null, {}, { pathname: 5, bodyBytes: 'many' }]) {
      let out;
      assert.doesNotThrow(() => {
        out = governor.observe(body, meta);
      });
      assert.equal(out.action, 'forward');
    }
  }

  // Oversized by declared size, by string length and by byte length.
  const big = 'y'.repeat(GOVERNOR_DEFAULTS.maxBodyBytes + 1);
  const before = governor.snapshot().requests;
  const small = SHAPES.chat.agent([readTurn('c1', FILES[0])]);
  assert.equal(
    governor.observe(small, { ...opts, bodyBytes: GOVERNOR_DEFAULTS.maxBodyBytes + 1 }).action,
    'forward',
  );
  assert.equal(governor.observe(big, opts).action, 'forward');
  assert.equal(governor.observe(Buffer.from(big), opts).action, 'forward');
  assert.equal(governor.snapshot().requests, before);
  assert.equal(governor.snapshot().progressEvents, 0);
  assert.equal(governor.tripped(), false);

  // Each kind is logged once, with no body text.
  const kinds = logs.map((line) =>
    line.replace('progress governor: request not scored reason=', ''),
  );
  assert.deepEqual([...kinds].sort(), [
    'internal_error',
    'malformed',
    'oversized',
    'unknown_shape',
  ]);
  assert.ok(logs.every((line) => !line.includes(CONTENT_MARKER)));

  // A logger that throws does not fail the request either.
  const noisy = createProgressGovernor({
    mode: 'enforce',
    log: () => {
      throw new Error('logger down');
    },
  });
  assert.doesNotThrow(() => noisy.observe('{', opts));
  assert.doesNotThrow(() => runLivelock(noisy, SHAPES.chat, 'summarize', 5));
  assert.equal(noisy.tripped(), true);
  assert.equal(createProgressGovernor().observe('{').action, 'forward');
});

test('an oversized body under a custom limit is not scored', () => {
  const { governor, logs } = makeGovernor('enforce', { maxBodyBytes: 1024 });
  const shape = SHAPES.chat;
  const out = governor.observe(shape.agent([readTurn('c1', FILES[0])]), {
    pathname: shape.pathname,
  });
  assert.equal(out.action, 'forward');
  assert.equal(out.snapshot.requests, 0);
  assert.deepEqual(logs, ['progress governor: request not scored reason=oversized']);
});

test('the seen-line cap fails open', () => {
  const shape = SHAPES.chat;
  const { governor, logs } = makeGovernor('enforce', { maxSeenLines: 100 });
  const results = runLivelock(governor, shape, 'summarize', 9);
  assert.ok(results.every((r) => r.action === 'forward'));
  const snap = governor.snapshot();
  assert.equal(snap.tripped, false);
  assert.equal(snap.epochsWithoutProgress, 0);
  assert.equal(snap.tracked.lineHashes, 100);
  assert.ok(snap.tracked.resultIds <= 100);
  // Past the cap every new result counts as progress.
  assert.equal(snap.progressEvents, snap.readResults);
  assert.deepEqual(logs, ['progress governor: request not scored reason=seen_line_cap']);
});

test('logs, refusal bodies and snapshots carry counts only', () => {
  for (const shape of Object.values(SHAPES)) {
    for (const mode of ['enforce', 'shadow']) {
      const { governor, logs } = makeGovernor(mode);
      const opts = { pathname: shape.pathname };
      governor.observe(
        shape.agent([
          {
            id: `${ARG_MARKER}-id`,
            tool: 'edit',
            args: { path: FILES[0].path, new: ARG_MARKER },
            result: fileText('edited', 4),
          },
        ]),
        opts,
      );
      const results = runLivelock(governor, shape, 'summarize', 6);
      governor.observe('{ broken', opts);
      const snap = results.at(-1).snapshot;
      assert.equal(snap.tripped, true);
      const published = [
        ...logs,
        JSON.stringify(governorRefusal(snap)),
        JSON.stringify(governorRefusal(snap, opts)),
        governorMessage(snap),
        JSON.stringify(snap),
        JSON.stringify(governor.snapshot()),
      ].join('\n');
      for (const secret of [
        CONTENT_MARKER,
        PATH_MARKER,
        ARG_MARKER,
        'alpha',
        'beta',
        'gamma',
        '.txt',
        'src/',
        'summarize',
        'call_',
        'xxxx',
      ]) {
        assert.ok(!published.includes(secret), `${secret} leaked in ${mode}`);
      }
    }
  }
  // A snapshot that carries text does not put it in the refusal.
  const doctored = {
    epochsWithoutProgress: CONTENT_MARKER,
    requests: { toString: () => PATH_MARKER },
  };
  assert.ok(!JSON.stringify(governorRefusal(doctored)).includes('fixture'));
});

test('governorRefusal is the non-retryable compaction_livelock error body', () => {
  assert.equal(GOVERNOR_STOP_STATUS, 400);
  const { governor } = makeGovernor('enforce');
  const snap = runLivelock(governor, SHAPES.chat, 'summarize', 5).at(-1).snapshot;
  const message =
    'compaction livelock: 4 compaction epochs without progress (requests 20, compactions 5, progress events 3)';
  const body = { error: { type: 'invalid_request_error', code: 'compaction_livelock', message } };
  assert.deepEqual(governorRefusal(snap), body);
  assert.deepEqual(governorRefusal(snap, { pathname: '/v1/chat/completions' }), body);
  assert.deepEqual(governorRefusal(snap, { pathname: '/v1/responses' }), body);
  // The Anthropic dialect adds its envelope type around the same error.
  assert.deepEqual(governorRefusal(snap, { pathname: '/v1/messages?beta=true' }), {
    type: 'error',
    ...body,
  });
  assert.equal(governorMessage(snap), message);
  assert.deepEqual(governorRefusal(undefined).error.code, 'compaction_livelock');
});

test('off never observes', () => {
  const { governor, logs } = makeGovernor('off');
  const results = runLivelock(governor, SHAPES.chat, 'summarize', 9);
  assert.ok(results.every((r) => r.action === 'forward'));
  const snap = governor.snapshot();
  assert.equal(snap.mode, 'off');
  assert.equal(snap.requests, 0);
  assert.equal(snap.compactions, 0);
  assert.deepEqual(snap.tracked, {
    resultIds: 0,
    lineHashes: 0,
    writeFingerprints: 0,
    requestHashes: 0,
  });
  assert.equal(governor.tripped(), false);
  assert.deepEqual(logs, []);
});

test('non-model paths are forwarded without observation, before and after a trip', () => {
  assert.equal(isGovernedPath('/v1/chat/completions'), true);
  assert.equal(isGovernedPath('/chat/completions?stream=true'), true);
  assert.equal(isGovernedPath('/v1/messages'), true);
  assert.equal(isGovernedPath('/v1/responses'), true);
  assert.equal(isGovernedPath(undefined), true);
  assert.equal(isGovernedPath('/v1/models'), false);
  assert.equal(isGovernedPath('/v1/messages/count_tokens'), false);
  assert.equal(isGovernedPath('/health'), false);

  const shape = SHAPES.anthropic;
  const { governor } = makeGovernor('enforce');
  const body = shape.agent([readTurn('c1', FILES[0])]);
  for (const pathname of ['/v1/models', '/v1/messages/count_tokens']) {
    const out = governor.observe(body, { pathname });
    assert.equal(out.action, 'forward');
    assert.equal(out.snapshot.requests, 0);
  }
  runLivelock(governor, shape, 'summarize', 5);
  assert.equal(governor.tripped(), true);
  assert.equal(governor.observe(body, { pathname: '/v1/messages/count_tokens' }).action, 'forward');
  assert.equal(governor.observe(body, { pathname: '/v1/messages' }).action, 'refuse');
});

test('patience K is configurable and an unknown mode is shadow', () => {
  const two = makeGovernor('enforce', { patienceK: 2 });
  const results = runLivelock(two.governor, SHAPES.chat, 'summarize', 3);
  assert.equal(results.at(-1).action, 'refuse');
  assert.equal(results.filter((r) => r.action === 'refuse').length, 1);
  assert.match(two.logs[0], / epochs=2 .* k=2$/);

  // K = 3 would stop one compaction earlier than the default.
  const three = makeGovernor('enforce', { patienceK: 3 });
  assert.equal(runLivelock(three.governor, SHAPES.chat, 'summarize', 4).at(-1).action, 'refuse');
  const four = makeGovernor('enforce');
  assert.equal(runLivelock(four.governor, SHAPES.chat, 'summarize', 4).at(-1).action, 'forward');

  const fallback = makeGovernor('loud', { patienceK: 'many', sizeDropRatio: -1 });
  assert.equal(fallback.governor.snapshot().mode, 'shadow');
  assert.equal(fallback.governor.snapshot().k, 4);
});

test('createProgressGovernor enforces 2..10 integer bounds on limits.patienceK', () => {
  assert.equal(makeGovernor('enforce', { patienceK: 2 }).governor.snapshot().k, 2);
  assert.equal(makeGovernor('enforce', { patienceK: 10 }).governor.snapshot().k, 10);

  for (const bad of [1, 0, -2, 11, 100, 3.5, '2', true, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      makeGovernor('enforce', { patienceK: bad }).governor.snapshot().k,
      4,
      `patienceK=${String(bad)}`,
    );
  }

  // patienceK: 1 falls back to 4, so 1 idle epoch forwards and 4 idle epochs refuse.
  const low = makeGovernor('enforce', { patienceK: 1 }).governor;
  assert.equal(runLivelock(low, SHAPES.chat, 'summarize', 2).at(-1).action, 'forward');
  const lowStopped = runLivelock(
    makeGovernor('enforce', { patienceK: 1 }).governor,
    SHAPES.chat,
    'summarize',
    5,
  ).at(-1);
  assert.equal(lowStopped.action, 'refuse');
  assert.equal(lowStopped.snapshot.epochsWithoutProgress, 4);
  assert.equal(lowStopped.snapshot.k, 4);

  // patienceK: 11 falls back to 4, so it cannot weaken the guard past 10.
  const highStopped = runLivelock(
    makeGovernor('enforce', { patienceK: 11 }).governor,
    SHAPES.chat,
    'summarize',
    5,
  ).at(-1);
  assert.equal(highStopped.action, 'refuse');
  assert.equal(highStopped.snapshot.epochsWithoutProgress, 4);
  assert.equal(highStopped.snapshot.k, 4);
});

test('mode parsing: unset or unrecognized is shadow', () => {
  assert.equal(resolveGovernorMode({}), 'shadow');
  assert.equal(resolveGovernorMode(undefined), resolveGovernorMode(process.env));
  assert.equal(resolveGovernorMode(null), 'shadow');
  assert.equal(resolveGovernorMode({ RUNNER_PROGRESS_GOVERNOR: '' }), 'shadow');
  assert.equal(resolveGovernorMode({ RUNNER_PROGRESS_GOVERNOR: 'off' }), 'off');
  assert.equal(resolveGovernorMode({ RUNNER_PROGRESS_GOVERNOR: 'shadow' }), 'shadow');
  assert.equal(resolveGovernorMode({ RUNNER_PROGRESS_GOVERNOR: 'enforce' }), 'enforce');
  assert.equal(resolveGovernorMode({ RUNNER_PROGRESS_GOVERNOR: ' Enforce ' }), 'enforce');
  assert.equal(resolveGovernorMode({ RUNNER_PROGRESS_GOVERNOR: 'OFF' }), 'off');
  for (const garbage of ['on', 'true', '1', 'enforced', 'hard', 'garbage']) {
    assert.equal(resolveGovernorMode({ RUNNER_PROGRESS_GOVERNOR: garbage }), 'shadow');
  }
});

test('K parsing: an integer from 2 to 10, anything else is 4 and logged once', () => {
  const logs = [];
  const log = (line) => logs.push(line);
  assert.equal(resolveGovernorK({}, log), 4);
  assert.equal(resolveGovernorK({ RUNNER_PROGRESS_GOVERNOR_K: '' }, log), 4);
  assert.equal(resolveGovernorK({ RUNNER_PROGRESS_GOVERNOR_K: '2' }, log), 2);
  assert.equal(resolveGovernorK({ RUNNER_PROGRESS_GOVERNOR_K: ' 3 ' }, log), 3);
  assert.equal(resolveGovernorK({ RUNNER_PROGRESS_GOVERNOR_K: '10' }, log), 10);
  assert.deepEqual(logs, []);
  for (const bad of ['1', '0', '11', '-4', '3.5', '4e0', 'four', '0x4', '99999999999999999999']) {
    logs.length = 0;
    assert.equal(resolveGovernorK({ RUNNER_PROGRESS_GOVERNOR_K: bad }, log), 4, bad);
    assert.equal(logs.length, 1, bad);
    assert.ok(!logs[0].includes(bad === '4e0' ? '4e0' : 'four'));
  }
  assert.doesNotThrow(() => resolveGovernorK({ RUNNER_PROGRESS_GOVERNOR_K: '50' }));
  assert.equal(
    resolveGovernorK({ RUNNER_PROGRESS_GOVERNOR_K: '50' }, () => {
      throw new Error('logger down');
    }),
    4,
  );
});

test('defaults match the spec and the module imports only node: built-ins', () => {
  assert.deepEqual(
    { ...GOVERNOR_DEFAULTS },
    {
      patienceK: 4,
      summarizationFactor: 3,
      minResultChars: 64,
      minUnseenLineRatio: 0.1,
      sizeDropRatio: 0.5,
      minDropBaseBytes: 16384,
      maxSeenLines: 200000,
      maxBodyBytes: 8 * 1024 * 1024,
    },
  );
  assert.ok(Object.isFrozen(GOVERNOR_DEFAULTS));
  const source = readFileSync(new URL('../src/progress-governor.mjs', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map(
    (m) => m[1],
  );
  assert.deepEqual(imports, ['node:crypto']);
  assert.ok(!/\bimport\s*\(/.test(source));
  assert.ok(!/\brequire\s*\(/.test(source));
});
