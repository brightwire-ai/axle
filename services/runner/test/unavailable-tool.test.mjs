// The unavailable-tool guard: a coder that keeps calling a tool the
// run does not have is told once per turn and stopped on the third call.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  codingNudgeLog,
  declaredTools,
  LOCAL_CODING_MARKER,
  rememberDeclaredTools,
  shapeCodingRequest,
  startCodingTurnProxy,
  UNAVAILABLE_TOOL_STOP_CALLS,
  unavailableToolGuard,
  unavailableToolStats,
  withExplorationNudge,
} from '../src/coding-turn.mjs';

const BOOTSTRAP = `axr_0123abcd_${'b'.repeat(24)}`;
const NATIVE = 'google:python_interpreter';
const OPENAI_TOOLS = ['read', 'edit', 'exec'].map((name) => ({
  type: 'function',
  function: { name, parameters: { type: 'object' } },
}));
const ANTHROPIC_TOOLS = ['Read', 'Edit', 'Bash'].map((name) => ({
  name,
  input_schema: { type: 'object' },
}));

/** `calls` is a list of turns; a turn is a tool name or `[name, resultText]`. `tools: null` omits the field. */
function openAiHistory(calls, { tools = OPENAI_TOOLS } = {}) {
  const messages = [
    { role: 'system', content: 'You are a coding agent.' },
    { role: 'user', content: 'Update the policy test.' },
  ];
  calls.forEach((call, i) => {
    const [name, result = 'ok'] = Array.isArray(call) ? call : [call];
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_${i}`, type: 'function', function: { name, arguments: '{}' } }],
    });
    messages.push({ role: 'tool', tool_call_id: `call_${i}`, content: result });
  });
  return { model: 'coder', stream: true, messages, ...(tools === null ? {} : { tools }) };
}

/** A turn is a tool name or `[name, resultText, is_error]`; is_error is left out when undefined. */
function anthropicHistory(calls, { tools = ANTHROPIC_TOOLS } = {}) {
  const messages = [{ role: 'user', content: 'Update the policy test.' }];
  calls.forEach((call, i) => {
    const [name, result = 'ok', isError] = Array.isArray(call) ? call : [call];
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `toolu_${i}`, name, input: {} }],
    });
    messages.push({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: `toolu_${i}`,
          content: result,
          ...(isError === undefined ? {} : { is_error: isError }),
        },
      ],
    });
  });
  return { model: 'coder', system: 'You are a coding agent.', messages, tools };
}

test('an undeclared tool is nudged and then stopped on the third call, in both history formats', () => {
  assert.equal(UNAVAILABLE_TOOL_STOP_CALLS, 3);
  for (const [history, declared] of [
    [openAiHistory, ['read', 'edit']],
    [anthropicHistory, ['Read', 'Edit']],
  ]) {
    const clean = unavailableToolGuard(history(declared));
    assert.equal(clean.action, 'none', 'declared tools are not counted');

    // The result text plays no part for an undeclared tool.
    const first = unavailableToolGuard(history([[NATIVE, 'ok']]));
    assert.equal(first.action, 'nudge');
    assert.equal(first.tool, NATIVE);
    assert.equal(first.count, 1);
    assert.match(first.nudge, /google:python_interpreter is not available/);
    for (const name of first.declared.names) assert.ok(first.nudge.includes(name), name);

    const second = unavailableToolGuard(history([NATIVE, NATIVE]));
    assert.equal(second.action, 'nudge');
    assert.equal(second.count, 2);

    const third = unavailableToolGuard(history([NATIVE, NATIVE, NATIVE]));
    assert.equal(third.action, 'stop');
    assert.match(third.reason, /tool google:python_interpreter is not available/);
    assert.match(third.reason, /called 3 times with no in-scope edit/);
    assert.equal(third.nudge, '');
  }
});

test('a declared tool counts only on a flagged lookup error naming that tool', () => {
  const lookup = 'Error: Tool Bash not found';
  const flagged = unavailableToolGuard(
    anthropicHistory([
      ['Bash', lookup, true],
      ['Bash', '<tool_use_error>Error: No such tool available: Bash</tool_use_error>', true],
      ['Bash', "Tool 'Bash' is not available.", true],
    ]),
  );
  assert.equal(flagged.action, 'stop');
  assert.equal(flagged.tool, 'Bash');

  const three = (result, isError) =>
    unavailableToolGuard(anthropicHistory([1, 2, 3].map(() => ['Bash', result, isError])));
  assert.equal(three(lookup, false).action, 'none', 'is_error false never counts');
  assert.equal(three(lookup, undefined).action, 'none', 'is_error absent never counts');
  assert.equal(three(lookup, 'true').action, 'none', 'only the boolean true is a flag');
  assert.equal(
    three('Error: Tool Read not found', true).action,
    'none',
    'a lookup error naming another tool is this tool running',
  );
  assert.equal(
    three(`${lookup}\nexit status 1`, true).action,
    'none',
    'the whole text has to be the lookup error',
  );
  assert.equal(
    three('grep: missing.txt: No such file or directory', true).action,
    'none',
    'an ordinary tool failure is not a lookup error',
  );

  // OpenAI tool messages carry no error flag: stdout that equals the lookup
  // error is still the output of a tool that ran.
  const stdout = unavailableToolGuard(
    openAiHistory([
      ['exec', 'Error: Tool exec not found'],
      ['exec', 'Error: Tool exec not found'],
      ['exec', 'Error: Tool exec not found'],
    ]),
  );
  assert.equal(stdout.action, 'none');
  assert.equal(
    unavailableToolGuard(
      openAiHistory([1, 2, 3].map(() => ['exec', 'log line\nError: Tool Bash not found\n'])),
    ).action,
    'none',
  );
});

test('omitted tools are an unknown scope unless the caller remembers an earlier set', () => {
  const omitted = openAiHistory(['read', 'read', 'read'], { tools: null });
  assert.equal('tools' in omitted, false);
  const bare = unavailableToolGuard(omitted);
  assert.equal(bare.action, 'none', 'with nothing declared or remembered no call is undeclared');
  assert.equal(bare.declared.source, 'omitted');
  const lookup = `Error: Tool ${NATIVE} not found`;
  const failing = anthropicHistory(
    [1, 2, 3].map(() => [NATIVE, lookup, true]),
    { tools: null },
  );
  assert.equal(unavailableToolGuard(failing).action, 'stop', 'a flagged lookup failure counts');

  const remembered = unavailableToolGuard(omitted, { rememberedTools: ['read', 'edit'] });
  assert.equal(remembered.action, 'none', 'a summary turn that replays history is not a loop');
  assert.equal(remembered.declared.source, 'remembered');
  assert.equal(
    unavailableToolGuard(omitted, { rememberedTools: new Set(['read']) }).action,
    'none',
    'a Set works too',
  );
  assert.equal(
    unavailableToolGuard(omitted, { rememberedTools: declaredTools(OPENAI_TOOLS) }).action,
    'none',
    'and so does what declaredTools returned',
  );
  const stillBad = unavailableToolGuard(openAiHistory([NATIVE, NATIVE, NATIVE], { tools: null }), {
    rememberedTools: ['read', 'edit'],
  });
  assert.equal(stillBad.action, 'stop', 'the remembered set does not excuse an undeclared tool');
  assert.match(stillBad.reason, /available tools: edit, read/);

  const empty = unavailableToolGuard(openAiHistory(['read', 'read', 'read'], { tools: [] }), {
    rememberedTools: ['read'],
  });
  assert.equal(empty.action, 'none', 'an empty list does not undeclare a remembered tool');
  assert.equal(empty.declared.source, 'declared');
  assert.equal(
    unavailableToolGuard(openAiHistory(['read', 'read', 'read'], { tools: [] })).action,
    'stop',
    'a tool never declared to the proxy still counts under an empty list',
  );
  const emptyNudge = unavailableToolGuard(openAiHistory(['read'], { tools: [] }));
  assert.match(emptyNudge.nudge, /No tools are declared/);
});

test('a proxy remembers every tool it saw declared, and an empty list does not erase them', () => {
  const scope = (tools) => unavailableToolStats({ tools, messages: [] }).declared;
  let memory = rememberDeclaredTools(null, scope(OPENAI_TOOLS));
  assert.deepEqual(memory, { names: ['read', 'edit', 'exec'], opaque: false });
  // A child agent declares a smaller set on the same proxy.
  memory = rememberDeclaredTools(memory, scope([{ type: 'function', function: { name: 'grep' } }]));
  assert.deepEqual(memory.names, ['read', 'edit', 'exec', 'grep']);
  assert.equal(rememberDeclaredTools(memory, scope([])), memory, 'an empty list is not remembered');
  assert.equal(rememberDeclaredTools(memory, scope(undefined)), memory, 'nor is an omission');
  assert.equal(rememberDeclaredTools(memory, memory), memory, 'only a declared scope is taken');
  assert.equal(rememberDeclaredTools(memory, scope([{ code_execution: {} }])).opaque, true);
  const parent = openAiHistory(['exec', 'exec', 'exec'], { tools: null });
  assert.equal(unavailableToolGuard(parent, { rememberedTools: memory }).action, 'none');
});

test('client__ names, object-prototype names, and nameless tool entries are handled', () => {
  assert.equal(
    unavailableToolGuard(anthropicHistory(['client__Read', 'client__Read', 'client__Read'])).action,
    'none',
    'client__Read is the declared Read',
  );
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const undeclared = unavailableToolGuard(openAiHistory([name, name, name]));
    assert.equal(undeclared.action, 'stop', `${name} is not declared`);
    assert.equal(undeclared.tool, name);
    const declared = unavailableToolGuard(
      openAiHistory([name, name, name], {
        tools: [{ type: 'function', function: { name, parameters: {} } }],
      }),
    );
    assert.equal(declared.action, 'none', `${name} is declared`);
  }
  assert.deepEqual(
    declaredTools([
      { type: 'function', function: { name: 'read' } },
      { type: 'custom', custom: { name: 'apply_patch' } },
      { name: 'Bash', input_schema: {} },
      { name: 'Bash' },
    ]),
    { names: ['read', 'apply_patch', 'Bash'], opaque: false },
  );
  // A provider-native entry has no name. The set is then not known to be
  // complete, so an undeclared call is not counted.
  const opaque = openAiHistory([NATIVE, NATIVE, NATIVE], {
    tools: [...OPENAI_TOOLS, { code_execution: {} }],
  });
  assert.equal(unavailableToolGuard(opaque).action, 'none');
  for (const body of [
    null,
    {},
    { messages: 'x' },
    { messages: [null, 1, { role: 'assistant' }] },
  ]) {
    assert.equal(unavailableToolGuard(body).action, 'none');
  }
});

test('a run with work is neither nudged nor stopped, and hasWork is asked only when it matters', () => {
  let asked = 0;
  const hasWork = () => {
    asked += 1;
    return true;
  };
  assert.equal(unavailableToolGuard(openAiHistory(['read', 'edit']), { hasWork }).action, 'none');
  assert.equal(asked, 0, 'nothing to decide, so the worktree is not read');
  assert.equal(
    unavailableToolGuard(openAiHistory([NATIVE, NATIVE, NATIVE]), { hasWork }).action,
    'none',
  );
  assert.equal(unavailableToolGuard(openAiHistory([NATIVE]), { hasWork }).action, 'none');
  assert.equal(asked, 2);
  const gitDown = unavailableToolGuard(openAiHistory([NATIVE, NATIVE, NATIVE]), {
    hasWork: () => {
      throw new Error('git status failed');
    },
  });
  assert.equal(gitDown.action, 'none', 'an unreadable worktree keeps the run going');
  assert.equal(
    unavailableToolGuard(openAiHistory([NATIVE, NATIVE, NATIVE]), { hasWork: () => false }).action,
    'stop',
  );
});

test('different unavailable tools do not sum, and a run that recovered is left alone', () => {
  const mixed = unavailableToolGuard(openAiHistory(['google:search', 'browser', NATIVE]));
  assert.equal(mixed.action, 'nudge', 'three different names are three first calls');
  assert.equal(mixed.tool, NATIVE);
  assert.equal(mixed.count, 1);

  const interleaved = unavailableToolGuard(openAiHistory([NATIVE, 'read', NATIVE, 'read', NATIVE]));
  assert.equal(interleaved.action, 'stop', 'calls of one name add up across turns');

  const recovered = openAiHistory([NATIVE, NATIVE, NATIVE, 'read']);
  assert.equal(unavailableToolGuard(recovered).action, 'none');
  assert.deepEqual(
    { tool: unavailableToolStats(recovered).tool, count: unavailableToolStats(recovered).count },
    { tool: '', count: 0 },
  );

  // One turn with two calls: the most-called unavailable name of that turn.
  const parallel = openAiHistory([NATIVE, NATIVE]);
  parallel.messages.push({
    role: 'assistant',
    content: null,
    tool_calls: [
      { id: 'p1', type: 'function', function: { name: 'browser', arguments: '{}' } },
      { id: 'p2', type: 'function', function: { name: NATIVE, arguments: '{}' } },
    ],
  });
  parallel.messages.push({ role: 'tool', tool_call_id: 'p1', content: 'x' });
  parallel.messages.push({ role: 'tool', tool_call_id: 'p2', content: 'y' });
  const both = unavailableToolGuard(parallel);
  assert.equal(both.action, 'stop');
  assert.equal(both.tool, NATIVE);
});

test('the nudge rides on the latest tool result and adds no message', () => {
  const openAi = openAiHistory([NATIVE]);
  openAi.messages.pop();
  openAi.messages.pop();
  openAi.messages.push({
    role: 'assistant',
    content: null,
    tool_calls: [
      { id: 'a', type: 'function', function: { name: NATIVE, arguments: '{}' } },
      { id: 'b', type: 'function', function: { name: 'read', arguments: '{}' } },
    ],
  });
  openAi.messages.push({ role: 'tool', tool_call_id: 'a', content: 'first result' });
  openAi.messages.push({ role: 'tool', tool_call_id: 'b', content: 'second result' });
  const verdict = unavailableToolGuard(openAi);
  const nudged = withExplorationNudge(openAi.messages, verdict.nudge);
  assert.deepEqual(
    nudged.map((message) => message.role),
    openAi.messages.map((message) => message.role),
    'the sequence of roles is unchanged',
  );
  assert.deepEqual(nudged.slice(0, -1), openAi.messages.slice(0, -1));
  assert.equal(nudged.at(-1).tool_call_id, 'b');
  assert.equal(nudged.at(-1).content, `second result\n\n${verdict.nudge}`);
  assert.equal(openAi.messages.at(-1).content, 'second result', 'the input is not mutated');

  const anthropic = anthropicHistory([[NATIVE, 'Error: no such tool', true]]);
  const note = unavailableToolGuard(anthropic).nudge;
  const blocks = withExplorationNudge(anthropic.messages, note);
  assert.equal(blocks.length, anthropic.messages.length, 'no second user message');
  assert.deepEqual(blocks.slice(0, -1), anthropic.messages.slice(0, -1));
  assert.deepEqual(
    blocks.at(-1).content.map((part) => part.type),
    ['tool_result', 'text'],
    'the text block follows the tool_result blocks',
  );
  assert.deepEqual(blocks.at(-1).content[0], anthropic.messages.at(-1).content[0]);
  assert.equal(blocks.at(-1).content[1].text, note);
  assert.equal(anthropic.messages.at(-1).content.length, 1, 'the input is not mutated');
});

test('shapeCodingRequest applies the guard on the subscription path and says which nudge it added', () => {
  const first = shapeCodingRequest(anthropicHistory([NATIVE]));
  assert.equal(first.stop, false);
  assert.equal(first.nudged, true);
  assert.deepEqual(first.nudge, { kind: 'unavailable-tool', tool: NATIVE, count: 1 });
  assert.equal(first.body.messages.at(-1).role, 'tool');
  assert.match(first.body.messages.at(-1).content, /google:python_interpreter is not available/);
  assert.match(first.body.messages.at(-1).content, /Edit, Read, Bash/);

  const third = shapeCodingRequest(anthropicHistory([NATIVE, NATIVE, NATIVE]));
  assert.equal(third.stop, true);
  assert.match(third.reason, /google:python_interpreter/);
  assert.equal(third.body, undefined);

  const working = shapeCodingRequest(anthropicHistory([NATIVE, NATIVE, NATIVE]), {
    hasWork: () => true,
  });
  assert.equal(working.stop, false);
  assert.equal(working.nudged, false);
  assert.equal(working.nudge, null);

  const summary = { ...anthropicHistory(['Read', 'Read', 'Read']) };
  delete summary.tools;
  assert.equal(shapeCodingRequest(summary).stop, false, 'omitted tools are an unknown scope');
  assert.equal(shapeCodingRequest(summary, { rememberedTools: ['Read'] }).stop, false);

  const toolLog = codingNudgeLog(first.stats, first.nudge);
  assert.match(toolLog, /tool google:python_interpreter is not available \(1 call\)/);
  assert.equal(toolLog.includes('still reading'), false);
  assert.match(
    codingNudgeLog({ turns: 6, read: 6, write: 0 }, { kind: 'exploration' }),
    /still reading after 6 turns \(6 read tools, 0 write tools\)/,
  );
  assert.match(codingNudgeLog({ turns: 6, read: 6, write: 0 }), /still reading after 6 turns/);
});

test('the subscription proxy stops the loop without an upstream call and remembers declared tools', async () => {
  const upstream = [];
  const reasons = [];
  const nudges = [];
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.example:8080',
    runnerId: '00000000-0000-0000-0000-000000000000',
    bootstrapToken: BOOTSTRAP,
    onUnfinishable: (reason) => reasons.push(reason),
    onNudge: (_stats, nudge) => nudges.push(nudge),
    hasWork: () => false,
    fetchImpl: async (_url, init) => {
      upstream.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }] }),
      };
    },
  });
  const post = (body) =>
    fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  try {
    const nudged = await post(anthropicHistory([NATIVE]));
    assert.equal(nudged.status, 200);
    assert.equal(upstream.length, 1);
    assert.match(JSON.stringify(upstream[0].messages), /is not available in this run/);
    await post(anthropicHistory([NATIVE, NATIVE]));
    assert.deepEqual(nudges, [{ kind: 'unavailable-tool', tool: NATIVE, count: 1 }], 'logged once');

    // A summary turn omits tools after earlier turns declared them.
    const summary = anthropicHistory(['Read', 'Read', 'Read']);
    delete summary.tools;
    assert.equal((await post(summary)).status, 200);
    assert.equal(upstream.length, 3, 'the remembered tools let the summary turn through');
    assert.equal(reasons.length, 0);

    const stopped = await post(anthropicHistory([NATIVE, NATIVE, NATIVE]));
    assert.equal(stopped.status, 200);
    const answer = await stopped.json();
    assert.equal(answer.stop_reason, 'end_turn');
    assert.match(answer.content[0].text, /google:python_interpreter is not available/);
    assert.equal(upstream.length, 3, 'the stop does not call the gateway');
    await post(anthropicHistory([NATIVE, NATIVE, NATIVE, NATIVE]));
    assert.equal(reasons.length, 1, 'onUnfinishable fires once');
    assert.match(reasons[0], /tool google:python_interpreter is not available/);
  } finally {
    await proxy.close();
  }
});

test('a declared tool that succeeds after flagged lookup failures is left alone', () => {
  const lookup = 'Error: Tool Bash not found';
  const failed = [1, 2, 3].map(() => ['Bash', lookup, true]);
  assert.equal(unavailableToolGuard(anthropicHistory(failed)).action, 'stop');
  for (const earlier of [failed.slice(0, 1), failed]) {
    const recovered = unavailableToolStats(anthropicHistory([...earlier, ['Bash', 'ok', false]]));
    assert.deepEqual({ tool: recovered.tool, count: recovered.count }, { tool: '', count: 0 });
    assert.equal(
      unavailableToolGuard(anthropicHistory([...earlier, ['Bash', 'ok'], ['Bash', 'ok']])).action,
      'none',
    );
  }
  // One turn: Bash runs, the native tool does not. Only the failing call is active.
  const mixed = anthropicHistory([...failed, NATIVE]);
  mixed.messages.at(-2).content.push({ type: 'tool_use', id: 'toolu_ok', name: 'Bash', input: {} });
  mixed.messages
    .at(-1)
    .content.push({ type: 'tool_result', tool_use_id: 'toolu_ok', content: 'ok' });
  const verdict = unavailableToolGuard(mixed);
  assert.equal(verdict.action, 'nudge');
  assert.deepEqual([verdict.tool, verdict.count], [NATIVE, 1]);
});

const SHAPES = [
  ['OpenAI', openAiHistory, 'read', (name) => `Tool ${name} not found`],
  ['Anthropic', anthropicHistory, 'Read', (name) => `Error: No such tool available: ${name}`],
];
/** Every way a request can carry its tools: the full list, a narrowed one, none, or no field. */
const toolShapes = (full) => [
  ['full', full],
  ['narrowed', full.slice(0, 1)],
  ['empty', []],
  ['omitted', null],
];
const withoutTools = (body, tools) => {
  const out = { ...body, tools };
  if (tools === null) delete out.tools;
  return out;
};

test('a summary or narrowed replay of a healthy run is neither nudged nor stopped', () => {
  for (const [format, history, read] of SHAPES) {
    const full = history([]).tools;
    const rememberedTools = rememberDeclaredTools(null, unavailableToolStats(history([])).declared);
    const other = declaredTools(full).names.at(-1);
    for (const [shape, tools] of toolShapes(full).slice(1)) {
      const label = `${format}, ${shape} tools`;
      // Three calls of a tool the run had, then the compaction prompt.
      const replay = withoutTools(history([other, other, other]), tools);
      assert.equal(
        unavailableToolGuard(replay, { rememberedTools }).action,
        'none',
        `${label}, trailing tool result`,
      );
      const prompt = { role: 'user', content: 'Summarize the conversation so far.' };
      const summary = { ...replay, messages: [...replay.messages, prompt] };
      assert.equal(
        unavailableToolGuard(summary, { rememberedTools }).action,
        'none',
        `${label}, trailing user prompt`,
      );
      const shaped = shapeCodingRequest(summary, { rememberedTools });
      assert.equal(shaped.stop, false, `${label}, subscription path`);
      assert.equal(shaped.nudge, null, `${label}, subscription path`);
      assert.equal(shapeCodingRequest(replay, { rememberedTools }).stop, false, label);
      // The nudge lists what this request can use, not what is remembered.
      const nudge = unavailableToolGuard(withoutTools(history([NATIVE]), tools), {
        rememberedTools,
      }).nudge;
      if (shape === 'empty') assert.match(nudge, /No tools are declared/, label);
      if (shape === 'narrowed') {
        assert.ok(nudge.includes(read), label);
        assert.equal(nudge.includes(other), false, `${label}: ${other} is not listed now`);
      }
    }
  }
});

test('a remembered tool that is not listed now counts on a whole-text lookup failure, in both formats', () => {
  for (const [format, history, , failure] of SHAPES) {
    const full = history([]).tools;
    const rememberedTools = declaredTools(full);
    const name = rememberedTools.names.at(-1);
    const three = (result, tools, isError) =>
      unavailableToolGuard(
        withoutTools(history([1, 2, 3].map(() => [name, result, isError])), tools),
        { rememberedTools },
      ).action;
    for (const [shape, tools] of toolShapes(full).slice(1)) {
      const label = `${format}, ${shape} tools`;
      assert.equal(three(failure(name), tools), 'stop', label);
      assert.equal(three(`${failure(name)}\nexit status 1`, tools, true), 'none', label);
      assert.equal(three(failure('other_tool'), tools, true), 'none', label);
      assert.equal(
        three('grep: missing.txt: No such file or directory', tools, true),
        'none',
        label,
      );
    }
    // Listed now: the flag is required, as before.
    assert.equal(three(failure(name), full), 'none', `${format}, listed and not flagged`);
  }
  // A nameless entry seen earlier may be the tool that was called.
  const opaque = { names: [], opaque: true };
  assert.equal(
    unavailableToolGuard(openAiHistory([NATIVE, NATIVE, NATIVE], { tools: [] }), {
      rememberedTools: opaque,
    }).action,
    'none',
  );
});

test('the guard acts only on a trailing tool result, and a text-only assistant turn clears it', () => {
  for (const [format, history] of SHAPES) {
    const loop = history([NATIVE, NATIVE]);
    assert.equal(unavailableToolGuard(loop).action, 'nudge', format);
    const text =
      format === 'Anthropic' ? [{ type: 'text', text: 'I will edit the file.' }] : 'I will edit.';
    const recovered = {
      ...loop,
      messages: [...loop.messages, { role: 'assistant', content: text }],
    };
    const followUp = {
      ...recovered,
      messages: [...recovered.messages, { role: 'user', content: 'Go on.' }],
    };
    const trailingUser = {
      ...loop,
      messages: [
        ...history([NATIVE, NATIVE, NATIVE]).messages,
        { role: 'user', content: 'Go on.' },
      ],
    };
    for (const body of [recovered, followUp, trailingUser]) {
      const stats = unavailableToolStats(body);
      assert.deepEqual({ tool: stats.tool, count: stats.count }, { tool: '', count: 0 }, format);
      const shaped = shapeCodingRequest(body);
      assert.equal(shaped.stop, false, format);
      assert.equal(shaped.nudge, null, format);
      assert.equal(JSON.stringify(shaped.body.messages).includes('is not available'), false);
    }
    // The loop resumes after the text turn: earlier calls still add up.
    const resumed = history([NATIVE, NATIVE, NATIVE]);
    resumed.messages.splice(-2, 0, { role: 'assistant', content: text });
    assert.equal(unavailableToolGuard(resumed).action, 'stop', format);
  }
  // A legacy function result and a tool_result with trailing text are tool results.
  const legacy = openAiHistory([NATIVE]);
  legacy.messages[legacy.messages.length - 1] = { role: 'function', name: NATIVE, content: 'x' };
  assert.equal(unavailableToolGuard(legacy).action, 'nudge');
  const withText = anthropicHistory([NATIVE]);
  withText.messages.at(-1).content.push({ type: 'text', text: 'reminder' });
  assert.equal(unavailableToolGuard(withText).action, 'nudge');
});

test('a genuine loop stops on the third call in every tools shape and both formats', () => {
  for (const [format, history, , failure] of SHAPES) {
    const full = history([]).tools;
    const rememberedTools = declaredTools(full);
    for (const [shape, tools] of toolShapes(full)) {
      for (const memory of [null, rememberedTools]) {
        const label = `${format}, ${shape} tools, ${memory ? 'with' : 'no'} memory`;
        const at = (calls) =>
          unavailableToolGuard(
            withoutTools(history(Array(calls).fill([NATIVE, failure(NATIVE), true])), tools),
            { rememberedTools: memory, hasWork: () => false },
          );
        assert.equal(at(1).action, 'nudge', label);
        assert.equal(at(2).action, 'nudge', label);
        const third = at(3);
        assert.equal(third.action, 'stop', label);
        assert.deepEqual([third.tool, third.count], [NATIVE, 3], label);
        // Results that say "ok": the call counts because the tool was never
        // declared. Omitted tools with no memory are an unknown scope, where
        // only a lookup failure counts (the `at` checks above).
        const shaped = shapeCodingRequest(withoutTools(history([NATIVE, NATIVE, NATIVE]), tools), {
          rememberedTools: memory,
          hasWork: () => false,
        });
        const unknownScope = shape === 'omitted' && !memory;
        assert.equal(shaped.stop, !unknownScope, `${label}, subscription path`);
      }
    }
  }
});
