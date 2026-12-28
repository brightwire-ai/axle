// The runner client for alias coding calls the Control API route and does not
// ask LiteLLM for that alias. The bootstrap token stays out of the child.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  CODING_TURN_MAX_BODY_BYTES,
  CONTROL_API_CODING_TURN_TIMEOUT_MS,
  classifyToolName,
  codingPaceMayStop,
  codingPaceMinTurns,
  codingPaceStopReason,
  codingTurnPace,
  codingTurnPayload,
  containsCredential,
  DEFAULT_CODING_TURN_TIMEOUT_MS,
  deadlineFetch,
  EXPLORATION_NUDGE_TURNS,
  EXPLORATION_STOP_TURNS,
  explorationStats,
  GATEWAY_CODING_MODEL,
  isCodingAlias,
  LOCAL_CODING_MARKER,
  litellmFallbackModel,
  postCodingTurn,
  promoteCodingTask,
  runnerCodingTurnTimeoutMs,
  shapeCodingRequest,
  startCodingTurnProxy,
  taskFromSystem,
} from '../src/coding-turn.mjs';
import { failedRunResult } from '../src/lib.mjs';

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const BOOTSTRAP = 'axr_0123abcd_' + 'b'.repeat(24);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const OAUTH = 'ya29.' + 'C'.repeat(24);

test('coding aliases are the only ones that leave LiteLLM', () => {
  assert.equal(isCodingAlias('coding'), true);
  assert.equal(isCodingAlias('litellm/coding'), true);
  assert.equal(isCodingAlias('Coding'), true);
  assert.equal(isCodingAlias('coder'), false);
  assert.equal(isCodingAlias('default'), false);
  assert.equal(isCodingAlias('gemini-3-flash'), false);
});

test('the payload drops the model, so alias coding and Gemini are not requested', () => {
  const payload = codingTurnPayload({
    model: 'coding',
    system: 'Stay in the checkout.',
    messages: [{ role: 'user', content: 'Add the columns.' }],
    tools: [{ name: 'write' }],
  });
  assert.equal(payload.model, undefined);
  assert.equal(payload.messages[0].role, 'system');
  assert.equal(payload.messages[1].content, 'Add the columns.');
  assert.equal(payload.tools[0].name, 'write');
  assert.equal(JSON.stringify(payload).includes('"coding"'), false);
  assert.equal(JSON.stringify(payload).includes('gemini'), false);
  assert.throws(
    () => codingTurnPayload({ messages: [{ role: 'user', content: 'x' }], access_token: OAUTH }),
    /credential/,
  );
});

test('postCodingTurn calls the bootstrap route and refuses a credential result', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: 'coding-turn',
          model: 'xai/grok-4.7',
          chain: ['xai/grok-4.7', 'openai/gpt-5.6-sol'],
          choices: [{ message: { role: 'assistant', content: 'done' } }],
        }),
    };
  };
  const out = await postCodingTurn({
    controlApiUrl: 'http://control-api.platform.svc:8080/',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    body: { model: 'litellm/coding', messages: [{ role: 'user', content: 'Add the columns.' }] },
    fetchImpl,
  });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'http://control-api.platform.svc:8080/api/runners/0123abcd-4567-89ef-0123-456789abcdef/coding-turn',
  );
  assert.equal(calls[0].init.headers.authorization, `Bearer ${BOOTSTRAP}`);
  assert.equal(calls[0].init.headers['x-axle-litellm-fallback'], '1');
  assert.equal(calls[0].body.model, undefined);
  assert.equal(JSON.stringify(calls[0].body).includes('coding'), false);
  assert.equal(JSON.stringify(calls[0].body).includes(BOOTSTRAP), false);
  assert.equal(out.choices[0].message.content, 'done');

  const leaked = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({ choices: [{ message: { content: 'x' } }], access_token: OAUTH }),
  });
  await assert.rejects(
    postCodingTurn({
      controlApiUrl: 'http://control-api',
      runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
      bootstrapToken: BOOTSTRAP,
      body: { messages: [{ role: 'user', content: 'x' }] },
      fetchImpl: leaked,
    }),
    (err) => err.status === 502 && !err.message.includes(OAUTH),
  );
  assert.equal(containsCredential({ access_token: OAUTH }), true);
});

test('the runner coding-turn deadline stays strictly above the Control API deadline', () => {
  // The 660s > 600s > 540s floor check lives in control-api tests. This image
  // build mounts only services/runner, so this file cannot import control-api.
  assert.equal(CONTROL_API_CODING_TURN_TIMEOUT_MS, 600_000);
  assert.equal(DEFAULT_CODING_TURN_TIMEOUT_MS, 660_000);
  assert.ok(DEFAULT_CODING_TURN_TIMEOUT_MS > CONTROL_API_CODING_TURN_TIMEOUT_MS);
  assert.equal(runnerCodingTurnTimeoutMs({}), DEFAULT_CODING_TURN_TIMEOUT_MS);
  assert.equal(runnerCodingTurnTimeoutMs({ RUNNER_CODING_TURN_TIMEOUT_MS: '700000' }), 700_000);
  assert.throws(
    () =>
      runnerCodingTurnTimeoutMs({
        RUNNER_CODING_TURN_TIMEOUT_MS: String(CONTROL_API_CODING_TURN_TIMEOUT_MS),
      }),
    /greater than the Control API/,
  );
});

test('a control-api 502 keeps the idle-timeout text through the runner client and the loopback proxy', async () => {
  const idleBody = JSON.stringify({
    error: 'hub gateway coding turn failed: LLM idle timeout (120s): no response from model',
  });
  const fetchImpl = async () => ({ ok: false, status: 502, text: async () => idleBody });
  await assert.rejects(
    postCodingTurn({
      controlApiUrl: 'http://control-api',
      runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
      bootstrapToken: BOOTSTRAP,
      body: { messages: [{ role: 'user', content: 'x' }] },
      fetchImpl,
    }),
    (err) =>
      err.status === 502 &&
      err.message.includes('LLM idle timeout (120s)') &&
      err.message !== 'coding turn failed' &&
      !err.message.includes(BOOTSTRAP),
  );

  const seen = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    seen.push(ms);
    return original.call(AbortSignal, 5_000);
  };
  try {
    await assert.rejects(
      postCodingTurn({
        controlApiUrl: 'http://control-api',
        runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
        bootstrapToken: BOOTSTRAP,
        body: { messages: [{ role: 'user', content: 'x' }] },
        fetchImpl,
      }),
    );
    assert.deepEqual(seen, [DEFAULT_CODING_TURN_TIMEOUT_MS]);
  } finally {
    AbortSignal.timeout = original;
  }

  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
    timeoutMs: 5_000,
  });
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'x' }] }),
    });
    assert.equal(res.status, 502);
    const json = await res.json();
    assert.equal(json.error.includes('LLM idle timeout (120s)'), true);
    assert.notEqual(json.error, 'coding turn failed');
    assert.equal(json.error.includes(BOOTSTRAP), false);
  } finally {
    await proxy.close();
  }

  const abortProxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl: async () => {
      throw new Error('The operation was aborted due to timeout');
    },
    timeoutMs: 5_000,
  });
  try {
    const res = await fetch(`${abortProxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'x' }] }),
    });
    const json = await res.json();
    assert.equal(res.status, 502);
    assert.equal(json.error.includes('The operation was aborted due to timeout'), true);
    assert.notEqual(json.error, 'coding turn failed');
  } finally {
    await abortProxy.close();
  }
});

test('the loopback proxy is what the coder calls, and it does not accept the bootstrap token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), authorization: init.headers.authorization });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'wrote it' },
            },
          ],
          chain: ['xai/grok-4.7', 'openai/gpt-5.6-sol'],
        }),
    };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
  });
  try {
    const refused = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BOOTSTRAP}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'no' }] }),
    });
    assert.equal(refused.status, 403);
    assert.equal(calls.length, 0);

    const ok = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemini-3-flash',
        messages: [{ role: 'user', content: 'Add the columns.' }],
      }),
    });
    assert.equal(ok.status, 200);
    const json = await ok.json();
    assert.equal(json.model, GATEWAY_CODING_MODEL);
    assert.equal(json.chain, undefined);
    assert.equal(json.choices[0].message.content, 'wrote it');
    assert.equal(calls[0].url.endsWith('/coding-turn'), true);
    assert.equal(calls[0].authorization, `Bearer ${BOOTSTRAP}`);
    assert.equal(calls[0].body.model, undefined);
    assert.equal(JSON.stringify(calls[0].body).includes('gemini'), false);
    assert.equal(JSON.stringify(calls[0].body).includes('coding'), false);

    const anthropic = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'Again.' }] }),
    });
    const message = await anthropic.json();
    assert.equal(message.type, 'message');
    assert.equal(message.content[0].text, 'wrote it');
    assert.equal(message.model, 'claude-sonnet-4-5');
  } finally {
    await proxy.close();
  }
});

test('the proxy forwards tools and tool_choice, and maps a custom tool call back to Anthropic tool_use', async () => {
  const payload = codingTurnPayload({
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'Edit the file.' }],
    tools: [
      {
        name: 'Bash',
        description: 'Run a command.',
        input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      },
      { type: 'web_search_20250305', name: 'web_search', max_uses: 8 },
      {
        type: 'custom',
        name: 'apply_patch',
        description: 'Apply a patch.',
        format: { type: 'grammar', syntax: 'lark', definition: 'start: "@@"' },
      },
    ],
    tool_choice: { type: 'auto' },
  });
  assert.equal(payload.tool_choice.type, 'auto');
  assert.equal(payload.tools.length, 3);
  assert.equal(payload.tools[0].name, 'Bash');
  assert.equal(payload.model, undefined);

  const calls = [];
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_patch',
                    type: 'custom',
                    custom: { name: 'apply_patch', input: '*** Begin Patch' },
                  },
                ],
              },
            },
          ],
        }),
    };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
  });
  try {
    const chat = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'hub-gateway',
        messages: [{ role: 'user', content: 'Edit.' }],
        tools: payload.tools,
        tool_choice: { type: 'auto' },
      }),
    });
    const chatJson = await chat.json();
    assert.equal(chat.status, 200);
    assert.equal(chatJson.model, GATEWAY_CODING_MODEL);
    assert.deepEqual(chatJson.choices[0].message.tool_calls[0], {
      id: 'call_patch',
      type: 'custom',
      custom: { name: 'apply_patch', input: '*** Begin Patch' },
    });
    assert.deepEqual(calls[0].tool_choice, { type: 'auto' });
    assert.equal(calls[0].tools[2].type, 'custom');

    const anthropic = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'Edit.' }],
      }),
    });
    const message = await anthropic.json();
    assert.equal(message.content[0].type, 'tool_use');
    assert.equal(message.content[0].name, 'apply_patch');
    assert.deepEqual(message.content[0].input, { input: '*** Begin Patch' });
    assert.equal(message.stop_reason, 'tool_use');
  } finally {
    await proxy.close();
  }
});

test('each /v1/messages response gets a distinct msg_ id', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'done' },
          },
        ],
      }),
  });
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
  });
  try {
    const post = () =>
      fetch(`${proxy.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${LOCAL_CODING_MARKER}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Edit.' }],
        }),
      });
    const first = await (await post()).json();
    const second = await (await post()).json();
    assert.match(first.id, /^msg_/);
    assert.match(second.id, /^msg_/);
    assert.notEqual(first.id, second.id);
    assert.notEqual(first.id, 'coding-turn');
    assert.notEqual(second.id, 'coding-turn');
  } finally {
    await proxy.close();
  }
});

test('an Anthropic tool_use follow-up becomes assistant tool_calls plus a tool result', async () => {
  const payload = codingTurnPayload({
    model: 'claude-sonnet-4-5',
    max_tokens: 8192,
    temperature: 1,
    system: [{ type: 'text', text: 'Stay in the checkout.' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'List the files.' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Listing.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'text', text: 'a.txt' }],
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'url', url: 'https://cdn.example/secret.png' } },
        ],
      },
    ],
    tools: [
      {
        name: 'Bash',
        description: 'Run a command.',
        input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      },
    ],
    tool_choice: { type: 'auto' },
  });
  assert.equal(payload.model, undefined);
  assert.equal(payload.max_tokens, undefined);
  assert.equal(payload.temperature, undefined);
  assert.deepEqual(payload.messages[0], { role: 'system', content: 'Stay in the checkout.' });
  assert.equal(payload.messages[2].role, 'assistant');
  assert.equal(payload.messages[2].content, 'Listing.');
  assert.deepEqual(payload.messages[2].tool_calls, [
    {
      id: 'toolu_1',
      type: 'function',
      function: { name: 'Bash', arguments: '{"command":"ls"}' },
    },
  ]);
  assert.deepEqual(payload.messages[3], {
    role: 'tool',
    tool_call_id: 'toolu_1',
    content: 'a.txt',
  });
  assert.equal(payload.messages[4].content, '[image]');
  assert.equal(JSON.stringify(payload).includes('https://'), false);
  assert.equal(payload.tools[0].name, 'Bash');

  const calls = [];
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_bash',
                    type: 'function',
                    function: { name: 'Bash', arguments: '{"command":"ls"}' },
                  },
                ],
              },
            },
          ],
        }),
    };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
  });
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 100,
        messages: [
          { role: 'user', content: 'List the files.' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }],
          },
        ],
        tools: [{ name: 'Bash', description: 'Run a command.', input_schema: { type: 'object' } }],
      }),
    });
    const message = await res.json();
    assert.equal(res.status, 200);
    assert.equal(message.stop_reason, 'tool_use');
    assert.equal(message.content[0].name, 'Bash');
    assert.deepEqual(message.content[0].input, { command: 'ls' });
    assert.equal(calls[0].messages[1].tool_calls[0].function.name, 'Bash');
    assert.equal(calls[0].messages[2].role, 'tool');
    assert.equal(calls[0].messages[2].content, 'a.txt');
    assert.equal(calls[0].tools[0].name, 'Bash');
  } finally {
    await proxy.close();
  }
});

test('a coder turn larger than 256 KiB is forwarded, not reset', async () => {
  // Claude Code posts the tool list, the transcript, and file contents on one
  // request. The loopback cap used to be 256 KiB and called req.destroy(), which
  // the coder reports as "API Error: Connection dropped (ECONNRESET)".
  const calls = [];
  const fetchImpl = async (_url, init) => {
    calls.push(Buffer.byteLength(init.body));
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'kept it' },
            },
          ],
        }),
    };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
  });
  const body = JSON.stringify({
    model: 'claude-sonnet-4-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'x'.repeat(300 * 1024) }],
  });
  assert.ok(Buffer.byteLength(body) > 256 * 1024);
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body,
    });
    const message = await res.json();
    assert.equal(res.status, 200, message.error || res.status);
    assert.equal(message.content[0].text, 'kept it');
    assert.equal(calls.length, 1);
    assert.ok(calls[0] > 256 * 1024);
    assert.equal(res.headers.get('connection'), 'close');
    assert.equal(proxy.requestTimeout, 0);
    assert.ok(proxy.keepAliveTimeout >= 65_000);
  } finally {
    await proxy.close();
  }
});

test('a body over the coding-turn cap is 413 with a JSON body', async () => {
  const fetchImpl = async () => {
    throw new Error('upstream should not be called');
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
  });
  const body = JSON.stringify({
    messages: [{ role: 'user', content: 'y'.repeat(CODING_TURN_MAX_BODY_BYTES) }],
  });
  assert.ok(Buffer.byteLength(body) > CODING_TURN_MAX_BODY_BYTES);
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body,
    });
    const json = await res.json();
    assert.equal(res.status, 413);
    assert.match(json.error, /body too large/);
    assert.equal(json.error.includes(BOOTSTRAP), false);
  } finally {
    await proxy.close();
  }
});

test('deadlineFetch waits for a slow header and retries one dropped socket', async () => {
  let hits = 0;
  const dropped = await new Promise((resolve) => {
    const server = createServer((req, res) => {
      hits += 1;
      req.resume();
      req.on('end', () => {
        if (hits === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ ok: true, hits }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  try {
    const port = dropped.address().port;
    const res = await deadlineFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(await res.text()).ok, true);
    assert.equal(hits, 2);
  } finally {
    await new Promise((done) => dropped.close(done));
  }

  const slow = await new Promise((resolve) => {
    const server = createServer((req, res) => {
      req.resume();
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end('{"slow":true}');
      }, 400);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  try {
    const res = await deadlineFetch(`http://127.0.0.1:${slow.address().port}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(await res.text()).slow, true);
  } finally {
    await new Promise((done) => slow.close(done));
  }

  const hung = await new Promise((resolve) => {
    const server = createServer(() => {});
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  try {
    await assert.rejects(
      deadlineFetch(`http://127.0.0.1:${hung.address().port}/turn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(150),
      }),
      (err) => /aborted/i.test(err.message),
    );
  } finally {
    await new Promise((done) => hung.close(done));
  }
});

test('codingPaceMinTurns is how many turns a job of that length needs', () => {
  assert.equal(codingPaceMinTurns(3_600_000), 40);
  assert.equal(codingPaceMinTurns(600_000), 8);
  assert.equal(codingPaceMinTurns(0), 8);
});

test('codingTurnPace stops after warmup when the remaining turns are under the need', () => {
  const early = codingTurnPace({
    durationsMs: [120_000, 120_000],
    elapsedMs: 240_000,
    timeoutMs: 3_600_000,
  });
  assert.equal(early.stop, false);

  const slow = codingTurnPace({
    durationsMs: [120_000, 140_000, 180_000],
    elapsedMs: 440_000,
    timeoutMs: 3_600_000,
  });
  assert.equal(slow.stop, true);
  assert.match(slow.reason, /average 147s/);
  assert.match(slow.reason, /under the 40/);
  assert.equal(slow.reason.includes('$'), false);
  assert.equal(slow.reason.includes('USD'), false);
  assert.equal(slow.reason.includes('spend'), false);

  const fast = codingTurnPace({
    durationsMs: [8_000, 9_000, 7_000],
    elapsedMs: 24_000,
    timeoutMs: 3_600_000,
  });
  assert.equal(fast.stop, false);
});

test('codingPaceMayStop is false once the run has a checkpoint or a changed file', () => {
  assert.equal(codingPaceMayStop({ hasCheckpoint: true, changedInside: 0 }), false);
  assert.equal(codingPaceMayStop({ hasCheckpoint: false, changedInside: 1 }), false);
  assert.equal(codingPaceMayStop({ hasCheckpoint: false, changedInside: 0 }), true);
});

function paceClockFetch(clock) {
  return async () => {
    clock.ms += 120_000;
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'wrote it' },
            },
          ],
        }),
    };
  };
}

async function postProxyTurn(baseUrl) {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${LOCAL_CODING_MARKER}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'x' }] }),
  });
  const status = res.status;
  await res.text();
  return status;
}

test('the proxy reports once when three slow turns cannot finish the budget', async () => {
  const clock = { ms: 0 };
  const reasons = [];
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl: paceClockFetch(clock),
    budgetMs: 3_600_000,
    now: () => clock.ms,
    onUnfinishable: (reason) => reasons.push(reason),
  });
  try {
    assert.equal(await postProxyTurn(proxy.baseUrl), 200);
    assert.equal(await postProxyTurn(proxy.baseUrl), 200);
    assert.equal(reasons.length, 0);
    assert.equal(await postProxyTurn(proxy.baseUrl), 200);
    assert.equal(reasons.length, 1);
    assert.equal(await postProxyTurn(proxy.baseUrl), 200);
    assert.equal(reasons.length, 1);
  } finally {
    await proxy.close();
  }
});

test('the proxy does not report pace when budgetMs is 0', async () => {
  const clock = { ms: 0 };
  const reasons = [];
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl: paceClockFetch(clock),
    budgetMs: 0,
    now: () => clock.ms,
    onUnfinishable: (reason) => reasons.push(reason),
  });
  try {
    for (let n = 0; n < 4; n += 1) assert.equal(await postProxyTurn(proxy.baseUrl), 200);
    assert.equal(reasons.length, 0);
  } finally {
    await proxy.close();
  }
});

test('tool names count file edits as writes and leave reads, including TodoWrite', () => {
  assert.equal(classifyToolName('Read'), 'read');
  assert.equal(classifyToolName('Grep'), 'read');
  assert.equal(classifyToolName('Bash'), 'read');
  assert.equal(classifyToolName('TodoWrite'), 'read');
  assert.equal(classifyToolName('Edit'), 'write');
  assert.equal(classifyToolName('Write'), 'write');
  assert.equal(classifyToolName('NotebookEdit'), 'write');
  assert.equal(classifyToolName('client__Edit'), 'write');
  assert.equal(classifyToolName('client__Write_ab12cd34'), 'write');
  assert.equal(classifyToolName(''), '');
});

function briefSystem() {
  return [
    'You are a coding agent. Explore before you edit.',
    '# Coding runner brief (Axle runner abcd1234)',
    '',
    '## Task',
    '',
    'Add the column to the manifest.',
    '',
    '## Allowed paths',
    '',
    'datasets/**',
  ].join('\n');
}

function readOnlyHistory(n, { writeAt = -1 } = {}) {
  const messages = [
    { role: 'user', content: 'Carry out the brief in the appended system prompt.' },
  ];
  for (let i = 0; i < n; i++) {
    const name = i === writeAt ? 'Edit' : 'Read';
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `t${i}`, name, input: { file_path: 'a.js' } }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'file text' }],
    });
  }
  // A real coder request declares the tools its history calls.
  const tools = ['Read', 'Edit'].map((name) => ({ name, input_schema: { type: 'object' } }));
  return { system: briefSystem(), messages, tools };
}

test('exploration stats count read-only assistant turns and a later edit', () => {
  const reads = explorationStats(readOnlyHistory(3));
  assert.deepEqual(reads, { read: 3, write: 0, turns: 3 });
  const mixed = explorationStats(readOnlyHistory(4, { writeAt: 3 }));
  assert.equal(mixed.write, 1);
  assert.equal(mixed.read, 3);
  assert.equal(mixed.turns, 4);
});

test('the pointer user turn becomes the task, and a real user turn stays', () => {
  const promoted = promoteCodingTask([
    { role: 'system', content: briefSystem() },
    { role: 'user', content: 'Carry out the brief in the appended system prompt.' },
  ]);
  assert.match(promoted[1].content, /Add the column to the manifest/);
  assert.match(promoted[1].content, /Edit the in-scope files/);
  assert.equal(promoted[1].content.includes('appended system prompt'), false);
  const kept = promoteCodingTask([
    { role: 'system', content: briefSystem() },
    { role: 'user', content: 'Add the column.' },
  ]);
  assert.equal(kept[1].content, 'Add the column.');
});

test('taskFromSystem preserves multiline task bodies with internal headings and colliding end markers', () => {
  const noMarkerBody = [
    '# Skill Title',
    '',
    '## Overview',
    'Details.',
    '',
    '## Steps',
    '1. Do A.',
  ].join('\n');
  const wrapped = [
    '# Coding runner brief (Axle runner abcd1234)',
    '',
    '## Task',
    '',
    '<!-- BEGIN SUPPLIED TASK BODY (job abcd1234) -->',
    noMarkerBody,
    '<!-- END SUPPLIED TASK BODY (job abcd1234) -->',
    '',
    '<!-- BEGIN RUNNER HARNESS INSTRUCTIONS (build-time only; never copy into repository files) -->',
    '## Allowed paths',
    'skills/**',
  ].join('\n');
  assert.equal(taskFromSystem(wrapped), noMarkerBody);

  const collidingBody = [
    '# Skill Title',
    '<!-- END SUPPLIED TASK BODY (job abcd1234) -->',
    '## After marker',
    'More details.',
  ].join('\n');
  const wrappedColliding = [
    '# Coding runner brief (Axle runner abcd1234)',
    '',
    '## Task',
    '',
    '<!-- BEGIN SUPPLIED TASK BODY (job abcd1234-2) -->',
    collidingBody,
    '<!-- END SUPPLIED TASK BODY (job abcd1234-2) -->',
    '',
    '<!-- BEGIN RUNNER HARNESS INSTRUCTIONS (build-time only; never copy into repository files) -->',
    '## Allowed paths',
    'skills/**',
  ].join('\n');
  assert.equal(taskFromSystem(wrappedColliding), collidingBody);
});

test('a read-only stretch is nudged, then stopped with read and write counts', () => {
  const early = shapeCodingRequest(readOnlyHistory(EXPLORATION_NUDGE_TURNS - 1));
  assert.equal(early.stop, false);
  assert.equal(early.nudged, false);
  assert.equal(JSON.stringify(early.body).includes('Coding pace:'), false);

  const nudge = shapeCodingRequest(readOnlyHistory(EXPLORATION_NUDGE_TURNS));
  assert.equal(nudge.stop, false);
  assert.equal(nudge.nudged, true);
  const wire = JSON.stringify(nudge.body);
  assert.match(wire, /Add the column to the manifest/);
  assert.match(wire, /Coding pace:/);
  assert.match(wire, /0 write/);
  assert.equal(wire.includes('appended system prompt'), false);

  const stop = shapeCodingRequest(readOnlyHistory(EXPLORATION_STOP_TURNS));
  assert.equal(stop.stop, true);
  assert.match(stop.reason, new RegExp(`${EXPLORATION_STOP_TURNS} turns`));
  assert.match(stop.reason, /read tools/);
  assert.match(stop.reason, /0 write tools/);
  assert.equal(
    codingPaceStopReason({ minutes: 35, read: 28, write: 0 }),
    'no work after 35 min (28 read tools, 0 write tools)',
  );

  const missed = shapeCodingRequest(readOnlyHistory(EXPLORATION_STOP_TURNS, { writeAt: 2 }));
  assert.equal(missed.stop, true);
  assert.match(missed.reason, /1 write tools/);
  assert.equal(missed.reason.includes('0 write'), false);

  const working = shapeCodingRequest(readOnlyHistory(EXPLORATION_STOP_TURNS), {
    hasWork: () => true,
  });
  assert.equal(working.stop, false);
  assert.equal(working.nudged, false);

  const gitDown = shapeCodingRequest(readOnlyHistory(EXPLORATION_STOP_TURNS), {
    hasWork: () => {
      throw new Error('git status failed');
    },
  });
  assert.equal(gitDown.stop, false);
});

test('the proxy stops a read-only run before another model call and nudges once before that', async () => {
  const calls = [];
  const reasons = [];
  const nudges = [];
  const fetchImpl = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_read',
                    type: 'function',
                    function: { name: 'Read', arguments: '{"file_path":"a.js"}' },
                  },
                ],
              },
            },
          ],
        }),
    };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
    onUnfinishable: (reason) => reasons.push(reason),
    onNudge: (stats) => nudges.push(stats),
    hasWork: () => false,
  });
  const post = (body) =>
    fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', ...body }),
    });
  try {
    const nudged = await post(readOnlyHistory(EXPLORATION_NUDGE_TURNS));
    assert.equal(nudged.status, 200);
    assert.equal(calls.length, 1);
    assert.match(JSON.stringify(calls[0].messages), /Add the column to the manifest/);
    assert.match(JSON.stringify(calls[0].messages), /Coding pace:/);
    assert.equal(nudges.length, 1);
    assert.equal(nudges[0].write, 0);

    const again = await post(readOnlyHistory(EXPLORATION_NUDGE_TURNS + 1));
    assert.equal(again.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(nudges.length, 1);

    const stopped = await post(readOnlyHistory(EXPLORATION_STOP_TURNS));
    assert.equal(stopped.status, 200);
    const message = await stopped.json();
    assert.equal(message.stop_reason, 'end_turn');
    assert.match(message.content[0].text, /no in-scope edit after/);
    assert.equal(calls.length, 2);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /read tools/);
    assert.match(reasons[0], /0 write tools/);
    assert.deepEqual(proxy.toolStats(), {
      read: EXPLORATION_STOP_TURNS,
      write: 0,
      turns: EXPLORATION_STOP_TURNS,
    });
  } finally {
    await proxy.close();
  }
});

test('an old coding job with no stored billing falls back to the LiteLLM coder alias', async () => {
  const key = 'sk-run-old-job';
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({
      url,
      authorization: init.headers.authorization,
      body: JSON.parse(init.body),
    });
    if (String(url).endsWith('/coding-turn')) {
      return {
        ok: false,
        status: 409,
        text: async () =>
          JSON.stringify({
            error:
              'coding turn is only the subscription path; this job uses the LiteLLM alias coder',
            fallback: 'litellm',
            model: 'coder',
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'edited on coder' },
            },
          ],
        }),
    };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: 'axr_0123abcd_bootstrap-token-value',
    fetchImpl,
    litellm: { baseUrl: 'http://llm-proxy.platform.svc:4000', key },
  });
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'coding',
        messages: [{ role: 'user', content: 'Add the columns.' }],
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.choices[0].message.content, 'edited on coder');
    assert.equal(json.model, GATEWAY_CODING_MODEL);
    assert.equal(JSON.stringify(json).includes(key), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url.endsWith('/coding-turn'), true);
    assert.equal(calls[1].url, 'http://llm-proxy.platform.svc:4000/v1/chat/completions');
    assert.equal(calls[1].authorization, `Bearer ${key}`);
    assert.equal(calls[1].body.model, 'coder');
    assert.equal(calls[1].body.messages[0].content, 'Add the columns.');
  } finally {
    await proxy.close();
  }
});

test('a LiteLLM fallback model id may contain a slash and unsafe ids are refused', async () => {
  const named = 'litellm/gpt-5.6-sol';
  assert.equal(litellmFallbackModel({ fallback: 'litellm', model: named }), named);
  assert.equal(litellmFallbackModel({ fallback: 'litellm', model: `  ${named}  ` }), named);
  assert.equal(litellmFallbackModel({ fallback: 'litellm', model: 'coder' }), 'coder');
  for (const model of [
    'litellm/../gpt-5.6-sol',
    '../coder',
    'coder/../../etc',
    'litellm//gpt-5.6-sol',
    'litellm/gpt-5.6-sol/',
    'litellm/gpt 5.6',
    'litellm/gpt\n5.6',
    'litellm/gpt\u00005.6',
    '',
  ]) {
    assert.equal(litellmFallbackModel({ fallback: 'litellm', model }), '', model);
  }
  assert.equal(litellmFallbackModel({ fallback: 'subscription', model: named }), '');
  assert.equal(litellmFallbackModel({ model: named }), '');

  const key = 'sk-run-slash-model';
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (String(url).endsWith('/coding-turn')) {
      return {
        ok: false,
        status: 409,
        text: async () =>
          JSON.stringify({
            error: 'coding turn is only the subscription path',
            fallback: 'litellm',
            model: named,
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: 'edited on the named model' },
            },
          ],
        }),
    };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: 'axr_0123abcd_bootstrap-token-value',
    fetchImpl,
    litellm: { baseUrl: 'http://llm-proxy.platform.svc:4000', key },
  });
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'coding',
        messages: [{ role: 'user', content: 'Add the columns.' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls[1].body.model, named);
  } finally {
    await proxy.close();
  }
});

test('Anthropic /v1/messages preserves non-zero usage and cache tokens from Control API coding-turn without leaking credentials', async () => {
  const responses = [
    {
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'first' } }],
      usage: {
        prompt_tokens: 512,
        completion_tokens: 128,
        total_tokens: 640,
        cache_read_input_tokens: 4000,
        cache_creation_input_tokens: 900,
        cost: 0.42,
      },
    },
    {
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'second' } }],
      usage: {
        prompt_tokens: null,
        completion_tokens: -5,
        total_tokens: 1.5,
      },
    },
  ];
  let idx = 0;
  const fetchImpl = async () => {
    const body = responses[idx++];
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
  });
  try {
    assert.equal(proxy.usageStats(), null);

    const firstRes = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'Turn 1' }] }),
    });
    assert.equal(firstRes.status, 200);
    const firstMsg = await firstRes.json();
    assert.deepEqual(firstMsg.usage, {
      input_tokens: 512,
      output_tokens: 128,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 900,
    });
    assert.equal(JSON.stringify(firstMsg).includes('cost'), false);

    const secondRes = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'Turn 2' }] }),
    });
    assert.equal(secondRes.status, 200);
    const secondMsg = await secondRes.json();
    assert.deepEqual(secondMsg.usage, { input_tokens: 0, output_tokens: 0 });

    assert.deepEqual(proxy.usageStats(), {
      requests: 2,
      failed: 0,
      promptTokens: 512,
      completionTokens: 128,
      totalTokens: 640,
      cacheReadTokens: 4000,
      cacheWriteTokens: 900,
      cost: 'unknown',
    });
  } finally {
    await proxy.close();
  }
});

test('Anthropic /v1/messages refuses credential fields inside upstream usage and proxy counts failed turns', async () => {
  let turn = 0;
  const fetchImpl = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, api_key: OAUTH },
          }),
      };
    }
    return { ok: false, status: 502, text: async () => JSON.stringify({ error: 'gateway down' }) };
  };
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    fetchImpl,
  });
  try {
    const leaked = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'Leak?' }] }),
    });
    assert.equal(leaked.status, 502);
    const leakedJson = await leaked.json();
    assert.equal(JSON.stringify(leakedJson).includes(OAUTH), false);

    const failed = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'coding', messages: [{ role: 'user', content: 'Fail?' }] }),
    });
    assert.equal(failed.status, 502);

    assert.deepEqual(proxy.usageStats(), {
      requests: 2,
      failed: 2,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cost: 'unknown',
    });
  } finally {
    await proxy.close();
  }
});

test('runner.mjs forwards codingProxy usageStats onto coding result and failure posts', () => {
  const src = readFileSync(new URL('../src/runner.mjs', import.meta.url), 'utf8');
  assert.match(src, /codingProxy\?\.usageStats\?\.\(\)/);
  assert.match(src, /const usageField = out\.usage \? \{ usage: out\.usage \} : \{\};/);
  assert.match(src, /usage: err\?\.usage \|\| null/);

  const usage = {
    requests: 2,
    failed: 0,
    promptTokens: 400,
    completionTokens: 90,
    totalTokens: 490,
    cost: 'unknown',
  };
  const failed = failedRunResult({ error: 'no changes produced', pr: null, usage });
  assert.deepEqual(failed.usage, usage);
  const without = failedRunResult({ error: 'no changes produced', pr: null });
  assert.equal('usage' in without, false);
});

function unavailableToolHistory(
  count,
  {
    includeTools = true,
    toolName = 'google:python_interpreter',
    resultText = 'Error: Tool google:python_interpreter not found',
  } = {},
) {
  const messages = [{ role: 'user', content: 'Edit config.yaml to update the policy test.' }];
  for (let i = 0; i < count; i++) {
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `u${i}`, name: toolName, input: { code: 'print(1)' } }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `u${i}`, is_error: true, content: resultText }],
    });
  }
  return {
    system: briefSystem(),
    messages,
    ...(includeTools
      ? {
          tools: [
            { name: 'Read', description: 'Read file', input_schema: { type: 'object' } },
            { name: 'Edit', description: 'Edit file', input_schema: { type: 'object' } },
            { name: 'Write', description: 'Write file', input_schema: { type: 'object' } },
            { name: 'Bash', description: 'Run shell', input_schema: { type: 'object' } },
          ],
        }
      : {}),
  };
}

test('repeated calls to an unavailable tool are nudged toward declared tools and then stopped before 12 turns', () => {
  const first = shapeCodingRequest(unavailableToolHistory(1));
  assert.equal(first.stop, false);
  assert.equal(first.nudged, true);
  const firstWire = JSON.stringify(first.body);
  assert.match(firstWire, /google:python_interpreter/);
  assert.match(firstWire, /not available|unavailable/i);
  assert.match(firstWire, /Edit/);
  assert.match(firstWire, /Write/);

  const third = shapeCodingRequest(unavailableToolHistory(3));
  assert.equal(third.stop, true);
  assert.match(third.reason, /google:python_interpreter/);
  assert.match(third.reason, /3/);

  const working = shapeCodingRequest(unavailableToolHistory(3), { hasWork: () => true });
  assert.equal(working.stop, false);
  assert.equal(working.nudged, false);

  const noToolList = shapeCodingRequest(unavailableToolHistory(3, { includeTools: false }));
  assert.equal(noToolList.stop, true);
  assert.match(noToolList.reason, /google:python_interpreter/);

  const normalBashError = shapeCodingRequest(
    unavailableToolHistory(3, {
      toolName: 'Bash',
      resultText: 'grep: missing.txt: No such file or directory\npattern not found',
    }),
  );
  assert.equal(normalBashError.stop, false);
  assert.equal(normalBashError.nudged, false);
});

test('the proxy stops repeated unavailable tool calls before another upstream request', async () => {
  let upstreamCalls = 0;
  const reasons = [];
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.example:8080',
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    bootstrapToken: BOOTSTRAP,
    onUnfinishable: (reason) => reasons.push(reason),
    fetchImpl: async () => {
      upstreamCalls += 1;
      throw new Error('upstream should not be called on unavailable tool loop');
    },
  });
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${LOCAL_CODING_MARKER}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(unavailableToolHistory(3)),
    });
    assert.equal(res.status, 200);
    assert.equal(upstreamCalls, 0);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /google:python_interpreter/);
  } finally {
    await proxy.close();
  }
});

test('explicitly empty tools list detects undeclared tool calls even with normal ok results', () => {
  const makeEmptyToolsHistory = (count) => ({
    ...unavailableToolHistory(count, {
      includeTools: false,
      toolName: 'foo',
      resultText: 'ok',
    }),
    tools: [],
  });

  const first = shapeCodingRequest(makeEmptyToolsHistory(1));
  assert.equal(first.stop, false);
  assert.equal(first.nudged, true);
  const firstWire = JSON.stringify(first.body);
  assert.match(firstWire, /foo/);
  assert.match(firstWire, /No tools are declared/);

  const third = shapeCodingRequest(makeEmptyToolsHistory(3));
  assert.equal(third.stop, true);
  assert.match(third.reason, /foo/);
  assert.match(third.reason, /3/);

  const working = shapeCodingRequest(makeEmptyToolsHistory(3), { hasWork: () => true });
  assert.equal(working.stop, false);
  assert.equal(working.nudged, false);
});

test('declared tool stdout and is_error:false never trigger false positives, while explicit is_error:true unavailable errors do', () => {
  const makeDeclaredHistory = (count, { isError = false, openai = false } = {}) => {
    const messages = [{ role: 'user', content: 'Run check.' }];
    for (let i = 0; i < count; i++) {
      if (openai) {
        messages.push({
          role: 'assistant',
          tool_calls: [{ id: `b${i}`, function: { name: 'Bash', arguments: '{}' } }],
        });
        messages.push({
          role: 'tool',
          tool_call_id: `b${i}`,
          content: 'Error: Tool Bash not found',
        });
      } else {
        messages.push({
          role: 'assistant',
          content: [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { cmd: 'echo' } }],
        });
        messages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: `b${i}`,
              is_error: isError,
              content: 'Error: Tool Bash not found',
            },
          ],
        });
      }
    }
    return {
      system: briefSystem(),
      messages,
      tools: [{ name: 'Bash', description: 'Run shell', input_schema: { type: 'object' } }],
    };
  };

  const declaredFalse = shapeCodingRequest(makeDeclaredHistory(3, { isError: false }));
  assert.equal(declaredFalse.stop, false, 'declared Bash is_error=false');
  assert.equal(declaredFalse.nudged, false, 'declared Bash is_error=false');

  const declaredOpenai = shapeCodingRequest(makeDeclaredHistory(3, { openai: true }));
  assert.equal(declaredOpenai.stop, false, 'declared Bash openai role=tool stdout');
  assert.equal(declaredOpenai.nudged, false, 'declared Bash openai role=tool stdout');

  const declaredTrueFirst = shapeCodingRequest(makeDeclaredHistory(1, { isError: true }));
  assert.equal(declaredTrueFirst.stop, false, 'declared Bash is_error=true attempt 1');
  assert.equal(declaredTrueFirst.nudged, true, 'declared Bash is_error=true attempt 1');
  assert.match(JSON.stringify(declaredTrueFirst.body), /Bash/);

  const declaredTrueThird = shapeCodingRequest(makeDeclaredHistory(3, { isError: true }), {
    hasWork: () => false,
  });
  assert.equal(declaredTrueThird.stop, true, 'declared Bash is_error=true attempt 3');
  assert.match(declaredTrueThird.reason, /repeated unavailable tool call: Bash/);

  const omittedFalseError = shapeCodingRequest({
    system: briefSystem(),
    messages: [
      { role: 'user', content: 'Check.' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'o0', name: 'Bash', input: {} },
          { type: 'tool_use', id: 'o1', name: 'Bash', input: {} },
          { type: 'tool_use', id: 'o2', name: 'Bash', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'o0',
            is_error: false,
            content: 'Error: Tool Bash not found',
          },
          {
            type: 'tool_result',
            tool_use_id: 'o1',
            is_error: false,
            content: 'Error: Tool Bash not found',
          },
          {
            type: 'tool_result',
            tool_use_id: 'o2',
            is_error: false,
            content: 'Error: Tool Bash not found',
          },
        ],
      },
    ],
  });
  assert.equal(omittedFalseError.stop, false);
  assert.equal(omittedFalseError.nudged, false);

  const omittedOk = shapeCodingRequest(
    unavailableToolHistory(3, { includeTools: false, toolName: 'foo', resultText: 'ok' }),
  );
  assert.equal(omittedOk.stop, false);
  assert.equal(omittedOk.nudged, false);
});

test('unavailable-tool stop takes precedence over the 12-turn exploration stop', () => {
  const messages = [{ role: 'user', content: 'Edit config.yaml.' }];
  for (let i = 0; i < 12; i++) {
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `r${i}`, name: 'Read', input: { file_path: 'README.md' } }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'ok' }],
    });
  }
  for (let i = 0; i < 3; i++) {
    messages.push({
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: `u${i}`,
          name: 'google:python_interpreter',
          input: { code: 'print(1)' },
        },
      ],
    });
    messages.push({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: `u${i}`,
          is_error: true,
          content: 'Error: Tool google:python_interpreter not found',
        },
      ],
    });
  }
  const out = shapeCodingRequest(
    {
      system: briefSystem(),
      messages,
      tools: [
        { name: 'Read', description: 'Read file', input_schema: { type: 'object' } },
        { name: 'Edit', description: 'Edit file', input_schema: { type: 'object' } },
      ],
    },
    { hasWork: () => false },
  );
  assert.equal(out.stop, true);
  assert.match(out.reason, /^repeated unavailable tool call: google:python_interpreter/);
});
