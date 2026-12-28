// Direct LiteLLM runs (aliases coder, reviewer, max) behind the loopback guard
//. The upstream here is a local HTTP server standing in for LiteLLM.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { CODING_ALIASES, isCodingAlias } from '../src/coding-turn.mjs';
import {
  DIRECT_LITELLM_ALIASES,
  isDirectLitellmAlias,
  prepareCoderRoute,
  readCapped,
  startLitellmGuard,
} from '../src/litellm-guard.mjs';
import { prepareCoder } from '../src/llm.mjs';

const KEY = `sk-${'k'.repeat(32)}`;
const NATIVE = 'google:python_interpreter';
const TOOLS = ['read', 'edit', 'exec'].map((name) => ({
  type: 'function',
  function: { name, parameters: { type: 'object' } },
}));

function openAiLoop(calls, { stream = true, tools = TOOLS, name = NATIVE, result } = {}) {
  const messages = [{ role: 'user', content: 'Update the policy test.' }];
  for (let i = 0; i < calls; i++) {
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_${i}`, type: 'function', function: { name, arguments: '{}' } }],
    });
    messages.push({
      role: 'tool',
      tool_call_id: `call_${i}`,
      content: result ?? `Tool ${name} not found`,
    });
  }
  return { model: 'coder', stream, messages, ...(tools === null ? {} : { tools }) };
}

function anthropicLoop(calls, { stream = true } = {}) {
  const messages = [{ role: 'user', content: 'Update the policy test.' }];
  for (let i = 0; i < calls; i++) {
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `toolu_${i}`, name: NATIVE, input: {} }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, is_error: true, content: 'no' }],
    });
  }
  return {
    model: 'coder',
    max_tokens: 1024,
    stream,
    messages,
    tools: ['Read', 'Edit'].map((name) => ({ name, input_schema: { type: 'object' } })),
  };
}

/** A stand-in for LiteLLM. `respond(req, res, body)` may be replaced per test. */
async function fakeLitellm(respond) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (respond) return respond(req, res, body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"id":"ok"}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    seen,
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const post = (url, body, headers = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...headers },
    body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });

function sseData(text) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => {
      const event = /^event: (.*)$/m.exec(frame)?.[1] || '';
      const data = /^data: (.*)$/m.exec(frame)?.[1] ?? '';
      return { event, data: data === '[DONE]' ? data : JSON.parse(data) };
    });
}

function coderClaim(baseUrl, model = 'coder') {
  return {
    id: '00000000-0000-0000-0000-000000000000',
    repo: 'example-org/example-repo',
    branch: 'runner/example',
    task: { kind: 'llm', brief: 'Update the policy test.' },
    llm: { baseUrl, key: KEY, model, budgetUsd: 5 },
    timeoutSeconds: 600,
  };
}

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-guard-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('the direct aliases are their own set and do not widen the coding alias', () => {
  assert.deepEqual(
    [...DIRECT_LITELLM_ALIASES],
    ['coder', 'litellm/coder', 'reviewer', 'litellm/reviewer', 'max', 'litellm/max'],
  );
  for (const alias of DIRECT_LITELLM_ALIASES) {
    assert.equal(isDirectLitellmAlias(alias), true);
    assert.equal(isDirectLitellmAlias(`  ${alias.toUpperCase()} `), true, 'trimmed, any case');
    assert.equal(isCodingAlias(alias), false, `${alias} is not the subscription alias`);
  }
  for (const other of ['coding', 'litellm/coding', 'default', 'coder2', 'openai/coder', '', null]) {
    assert.equal(isDirectLitellmAlias(other), false, String(other));
  }
  assert.equal(isCodingAlias('coder'), false);
  assert.deepEqual([...CODING_ALIASES], ['coding', 'litellm/coding']);
});

test('a coder claim on OpenClaw is prepared against the guard, and the third unavailable call never reaches LiteLLM', async (t) => {
  const litellm = await fakeLitellm();
  t.after(() => litellm.close());
  const claim = coderClaim(litellm.baseUrl);
  const prepare = {
    engine: 'openclaw',
    repoDir: '/tmp/repo',
    baseEnv: { PATH: '/usr/bin' },
    timeoutMs: 600_000,
  };

  // The wiring before this change: the coder is prepared against the claim, so
  // its model endpoint is LiteLLM itself and the loop is paid for.
  const before = prepareCoder({ ...prepare, home: tempHome(t), claim });
  assert.equal(before.env.OPENAI_BASE_URL, `${litellm.baseUrl}/v1`);
  await post(`${before.env.OPENAI_BASE_URL}/chat/completions`, openAiLoop(3));
  assert.equal(litellm.seen.length, 1, 'unguarded, the third call reaches LiteLLM');
  litellm.seen.length = 0;

  const reasons = [];
  const nudges = [];
  const route = await prepareCoderRoute({
    claim,
    prepare: { ...prepare, home: tempHome(t) },
    guard: {
      hasWork: () => false,
      onNudge: (_stats, nudge) => nudges.push(nudge),
      onUnfinishable: (reason) => reasons.push(reason),
    },
  });
  t.after(() => route.close());
  assert.ok(route.guard, 'alias coder starts the guard');
  assert.equal(route.gate, null);
  assert.match(route.guard.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(route.guard.baseUrl, litellm.baseUrl);
  assert.equal(claim.llm.baseUrl, litellm.baseUrl, 'spend reads keep the LiteLLM URL');

  const { env, vars } = route.prepared;
  assert.equal(route.prepared.engine, 'openclaw');
  assert.equal(env.OPENAI_BASE_URL, `${route.guard.baseUrl}/v1`);
  assert.equal(env.OPENAI_API_KEY, KEY, 'the coder still presents its own key');
  assert.equal(env.AXLE_CODER_MODEL, 'litellm/coder');
  const config = JSON.parse(fs.readFileSync(vars['config-file'], 'utf8'));
  assert.equal(config.models.providers.litellm.baseUrl, `${route.guard.baseUrl}/v1`);
  assert.equal(JSON.stringify(config).includes(KEY), false);

  const endpoint = `${config.models.providers.litellm.baseUrl}/chat/completions`;
  const first = await post(endpoint, openAiLoop(1));
  assert.equal(first.status, 200);
  await first.text();
  assert.equal(litellm.seen.length, 1, 'the first call is forwarded with a reminder');
  assert.match(litellm.seen[0].body.toString('utf8'), /is not available in this run/);
  assert.deepEqual(nudges, [{ kind: 'unavailable-tool', tool: NATIVE, count: 1 }]);

  const stopped = await post(endpoint, openAiLoop(3));
  assert.equal(stopped.status, 200);
  assert.match(stopped.headers.get('content-type'), /^text\/event-stream/);
  const frames = sseData(await stopped.text());
  assert.equal(litellm.seen.length, 1, 'the third call does not reach LiteLLM');
  assert.equal(frames.at(-1).data, '[DONE]');
  const chunks = frames.slice(0, -1).map((frame) => frame.data);
  assert.ok(chunks.every((chunk) => chunk.object === 'chat.completion.chunk'));
  assert.ok(chunks.every((chunk) => chunk.model === 'coder'));
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.match(
    chunks[0].choices[0].delta.content,
    /tool google:python_interpreter is not available/,
  );
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
  assert.equal(reasons.length, 1);
  assert.match(
    reasons[0],
    /tool google:python_interpreter is not available and was called 3 times/,
  );
  assert.match(reasons[0], /available tools: edit, read, exec/);

  await (await post(endpoint, openAiLoop(4))).text();
  assert.equal(reasons.length, 1, 'onUnfinishable fires once');
  assert.deepEqual(route.guard.stats, { forwarded: 1, nudged: 1, stopped: 2 });
  assert.equal(route.guard.requestTimeout, 0, 'no request deadline is added to the direct route');
});

test('the Claude engine and the other direct aliases get the guard; other models do not', async (t) => {
  const litellm = await fakeLitellm();
  t.after(() => litellm.close());
  const guard = { hasWork: () => false };
  const prepare = { engine: 'claude', repoDir: '/tmp/repo', baseEnv: { PATH: '/usr/bin' } };
  for (const model of ['litellm/coder', 'Reviewer', 'max']) {
    const route = await prepareCoderRoute({
      claim: coderClaim(litellm.baseUrl, model),
      prepare: { ...prepare, home: tempHome(t) },
      guard,
    });
    try {
      assert.ok(route.guard, model);
      assert.equal(route.prepared.env.ANTHROPIC_BASE_URL, route.guard.baseUrl);
      assert.equal(route.prepared.env.OPENAI_BASE_URL, `${route.guard.baseUrl}/v1`);
      assert.equal(route.prepared.env.ANTHROPIC_AUTH_TOKEN, KEY);
      assert.equal(route.prepared.env.ANTHROPIC_MODEL, model);
    } finally {
      await route.close();
    }
  }
  for (const model of ['default', 'planner']) {
    const route = await prepareCoderRoute({
      claim: coderClaim(litellm.baseUrl, model),
      prepare: { ...prepare, home: tempHome(t) },
      guard,
    });
    assert.equal(route.guard, null, `${model} is not a guarded alias`);
    assert.equal(route.prepared.env.ANTHROPIC_BASE_URL, litellm.baseUrl);
    await route.close();
  }
  // The subscription alias keeps its own proxy and never gets this one.
  const subscription = await prepareCoderRoute({
    claim: { ...coderClaim('', 'coding'), llm: { model: 'coding' } },
    prepare: { ...prepare, home: tempHome(t), codingTurnBaseUrl: 'http://127.0.0.1:9' },
    guard,
  });
  assert.equal(subscription.guard, null);
  assert.equal(subscription.prepared.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9');
  await subscription.close();
});

test('a stop is a valid answer for the caller: SSE when it asked to stream, JSON otherwise', async (t) => {
  const litellm = await fakeLitellm();
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({ upstream: litellm.baseUrl, hasWork: () => false });
  t.after(() => guard.close());

  const streamed = await post(`${guard.baseUrl}/v1/messages`, anthropicLoop(3), {
    'x-api-key': KEY,
  });
  assert.equal(streamed.status, 200);
  assert.match(streamed.headers.get('content-type'), /^text\/event-stream/);
  const events = sseData(await streamed.text());
  assert.deepEqual(
    events.map((frame) => frame.event),
    [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ],
  );
  for (const frame of events) assert.equal(frame.data.type, frame.event);
  assert.equal(events[0].data.message.role, 'assistant');
  assert.equal(events[0].data.message.model, 'coder');
  assert.deepEqual(events[0].data.message.content, []);
  assert.equal(events[2].data.delta.type, 'text_delta');
  assert.match(events[2].data.delta.text, /google:python_interpreter is not available/);
  assert.equal(events[4].data.delta.stop_reason, 'end_turn');

  const json = await post(`${guard.baseUrl}/messages`, anthropicLoop(3, { stream: false }));
  assert.match(json.headers.get('content-type'), /^application\/json/);
  const message = await json.json();
  assert.equal(message.type, 'message');
  assert.equal(message.stop_reason, 'end_turn');
  assert.match(message.content[0].text, /google:python_interpreter is not available/);

  const completion = await post(
    `${guard.baseUrl}/chat/completions`,
    openAiLoop(3, { stream: false }),
  );
  const body = await completion.json();
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.model, 'coder');
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.match(body.choices[0].message.content, /google:python_interpreter is not available/);

  const withUsage = await post(`${guard.baseUrl}/v1/chat/completions`, {
    ...openAiLoop(3),
    stream_options: { include_usage: true },
  });
  const frames = sseData(await withUsage.text());
  assert.deepEqual(frames.at(-2).data.choices, []);
  assert.equal(frames.at(-2).data.usage.total_tokens, 0);
  assert.equal(frames.at(-1).data, '[DONE]');
  assert.equal(litellm.seen.length, 0, 'no stop reached LiteLLM');
});

test('without a nudge the request is forwarded byte for byte, and the answer comes back as sent', async (t) => {
  const litellm = await fakeLitellm((req, res) => {
    if (req.url.startsWith('/v1/chat/completions')) {
      res.writeHead(429, 'Slow Down', {
        'content-type': 'application/json',
        'retry-after': '7',
        'x-litellm-call-id': 'call-0000',
        'set-cookie': ['a=1', 'b=2'],
      });
      return res.end('{"error":{"message":"rate limited"}}');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data":[]}');
  });
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({ upstream: litellm.baseUrl, hasWork: () => false });
  t.after(() => guard.close());

  // Spacing, key order, number spelling and an escaped character that a
  // JSON round trip would rewrite.
  const raw = `{ "stream":true,"model" : "coder", "temperature": 1.0, "max_tokens": 1e3,\n "tools": ${JSON.stringify(TOOLS)}, "messages":[{"role":"user","content":"caf\\u00e9"}] }`;
  const res = await post(`${guard.baseUrl}/v1/chat/completions?trace=1`, raw, {
    'x-api-key': KEY,
    'x-custom': 'kept',
  });
  assert.equal(res.status, 429);
  assert.equal(res.statusText, 'Slow Down');
  assert.equal(res.headers.get('retry-after'), '7');
  assert.equal(res.headers.get('x-litellm-call-id'), 'call-0000');
  assert.deepEqual(res.headers.getSetCookie(), ['a=1', 'b=2']);
  assert.equal(await res.text(), '{"error":{"message":"rate limited"}}');
  const sent = litellm.seen[0];
  assert.equal(sent.url, '/v1/chat/completions?trace=1');
  assert.equal(sent.body.toString('utf8'), raw, 'the body is the caller’s bytes');
  assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
  assert.equal(sent.headers['x-api-key'], KEY);
  assert.equal(sent.headers['x-custom'], 'kept');
  assert.equal(sent.headers.host, new URL(litellm.baseUrl).host);
  assert.equal(sent.headers['content-length'], String(Buffer.byteLength(raw)));

  // Not model turns, or not readable: untouched, whatever is in them.
  const loop = JSON.stringify(openAiLoop(5));
  const untouched = [
    ['POST', '/v1/messages/count_tokens', loop],
    ['POST', '/v1/responses', loop],
    ['POST', '/v1/completions', loop],
    ['POST', '/v1/chat/completions', '{"messages": [oops'],
    ['POST', '/v1/chat/completions', '[1,2,3]'],
    ['POST', '/v1/chat/completions', 'null'],
    ['GET', '/v1/models', null],
    ['GET', '/key/info', null],
  ];
  for (const [method, url, body] of untouched) {
    litellm.seen.length = 0;
    const out = await fetch(`${guard.baseUrl}${url}`, {
      method,
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      ...(body == null ? {} : { body }),
    });
    await out.text();
    assert.equal(litellm.seen.length, 1, `${method} ${url} is forwarded`);
    assert.equal(litellm.seen[0].method, method);
    assert.equal(litellm.seen[0].url, url);
    assert.equal(litellm.seen[0].body.toString('utf8'), body ?? '');
    assert.equal(litellm.seen[0].headers.authorization, `Bearer ${KEY}`);
  }
  assert.equal(guard.stats.stopped, 0);
  assert.equal(guard.stats.nudged, 0);
});

test('a nudge changes the latest tool result and content-length, and nothing else', async (t) => {
  const litellm = await fakeLitellm();
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({ upstream: litellm.baseUrl, hasWork: () => false });
  t.after(() => guard.close());

  const request = { ...openAiLoop(2), temperature: 0.2, tool_choice: 'auto', user: 'run' };
  await (await post(`${guard.baseUrl}/v1/chat/completions`, request)).text();
  const sent = litellm.seen[0];
  assert.equal(sent.headers['content-length'], String(sent.body.length));
  assert.equal(sent.headers['transfer-encoding'], undefined);
  const forwarded = JSON.parse(sent.body.toString('utf8'));
  assert.deepEqual(Object.keys(forwarded), Object.keys(request), 'no field added or dropped');
  const { messages, ...rest } = forwarded;
  const { messages: original, ...originalRest } = request;
  assert.deepEqual(rest, originalRest, 'model, stream, tools and the other fields are unchanged');
  assert.equal(messages.length, original.length);
  assert.deepEqual(messages.slice(0, -1), original.slice(0, -1));
  assert.equal(messages.at(-1).role, 'tool');
  assert.equal(messages.at(-1).tool_call_id, 'call_1');
  assert.ok(messages.at(-1).content.startsWith(`${original.at(-1).content}\n\nTool ${NATIVE}`));
  assert.equal(JSON.stringify(messages).includes('Coding pace'), false, 'no exploration nudge');

  // Twelve read-only turns of declared tools: the subscription path stops
  // this, the direct guard does not.
  litellm.seen.length = 0;
  const reading = openAiLoop(12, { name: 'read' });
  const raw = JSON.stringify(reading);
  await (await post(`${guard.baseUrl}/v1/chat/completions`, raw)).text();
  assert.equal(litellm.seen[0].body.toString('utf8'), raw);

  // Anthropic: a text block after the tool_result blocks, no extra message.
  litellm.seen.length = 0;
  await (await post(`${guard.baseUrl}/v1/messages`, anthropicLoop(1))).text();
  const anthropic = JSON.parse(litellm.seen[0].body.toString('utf8'));
  assert.equal(anthropic.messages.length, 3);
  assert.deepEqual(
    anthropic.messages.at(-1).content.map((part) => part.type),
    ['tool_result', 'text'],
  );
  assert.equal(anthropic.stream, true);
  assert.equal(anthropic.max_tokens, 1024);
});

test('the guard remembers declared tools for a request that omits them, and has-work lets a run continue', async (t) => {
  const litellm = await fakeLitellm();
  t.after(() => litellm.close());
  let working = false;
  let asked = 0;
  const guard = await startLitellmGuard({
    upstream: litellm.baseUrl,
    hasWork: () => {
      asked += 1;
      return working;
    },
  });
  t.after(() => guard.close());
  const url = `${guard.baseUrl}/v1/chat/completions`;

  await (await post(url, openAiLoop(1, { name: 'read', result: 'ok' }))).text();
  assert.equal(asked, 0, 'a clean request does not read the worktree');
  // The summary turn replays three read calls and declares no tools.
  const summary = JSON.stringify(openAiLoop(3, { name: 'read', result: 'ok', tools: null }));
  await (await post(url, summary)).text();
  assert.equal(litellm.seen.length, 2);
  assert.equal(litellm.seen[1].body.toString('utf8'), summary);
  // Nor does an empty or a narrowed list make the remembered tool unavailable,
  // with or without the compaction prompt after the last tool result.
  for (const tools of [[], TOOLS.slice(1)]) {
    const replay = openAiLoop(3, { name: 'read', result: 'ok', tools });
    await (await post(url, replay)).text();
    replay.messages.push({ role: 'user', content: 'Summarize the conversation so far.' });
    await (await post(url, replay)).text();
  }
  assert.equal(litellm.seen.length, 6);
  assert.deepEqual({ ...guard.stats }, { forwarded: 6, nudged: 0, stopped: 0 });
  assert.equal(asked, 0);
  // A tool the guard never saw declared is still stopped under an empty list.
  const stopped = await post(url, openAiLoop(3, { tools: [], stream: false }));
  assert.match((await stopped.json()).choices[0].message.content, /google:python_interpreter/);
  assert.equal(litellm.seen.length, 6);
  assert.equal(guard.stats.stopped, 1);

  working = true;
  const raw = JSON.stringify(openAiLoop(3));
  await (await post(url, raw)).text();
  assert.equal(litellm.seen.length, 7, 'a run with work is forwarded');
  assert.equal(litellm.seen[6].body.toString('utf8'), raw, 'and not nudged');
});

test('a streamed answer is passed on as it arrives', async (t) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const litellm = await fakeLitellm(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"n":1}\n\n');
    await held;
    res.end('data: [DONE]\n\n');
  });
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({ upstream: litellm.baseUrl });
  t.after(() => guard.close());

  const res = await post(`${guard.baseUrl}/v1/chat/completions`, openAiLoop(0));
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value).toString('utf8'), 'data: {"n":1}\n\n');
  // The first event was read while LiteLLM still holds the response open.
  release();
  let rest = '';
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    rest += Buffer.from(next.value).toString('utf8');
  }
  assert.equal(rest, 'data: [DONE]\n\n');
});

test('a coder that disconnects ends the upstream request', async (t) => {
  let upstreamClosed;
  const closed = new Promise((resolve) => {
    upstreamClosed = resolve;
  });
  const litellm = await fakeLitellm((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"n":1}\n\n');
    res.on('close', () => upstreamClosed(res.writableFinished));
  });
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({ upstream: litellm.baseUrl });
  t.after(() => guard.close());

  const abort = new AbortController();
  const res = await fetch(`${guard.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(openAiLoop(0)),
    signal: abort.signal,
  });
  await res.body.getReader().read();
  abort.abort();
  assert.equal(await closed, false, 'LiteLLM saw the connection close before it finished');
});

test('an upstream that is down answers 502 JSON and does not echo the key', async (t) => {
  const dead = await fakeLitellm();
  const { baseUrl } = dead;
  await dead.close();
  const guard = await startLitellmGuard({ upstream: baseUrl });
  t.after(() => guard.close());
  for (const [url, body] of [
    ['/v1/chat/completions', JSON.stringify(openAiLoop(1))],
    ['/v1/models', '{}'],
  ]) {
    const res = await post(`${guard.baseUrl}${url}`, body, { 'x-api-key': KEY });
    assert.equal(res.status, 502);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    const text = await res.text();
    assert.equal(text.includes(KEY), false);
    assert.equal(JSON.parse(text).error.type, 'upstream_unreachable');
    assert.match(JSON.parse(text).error.message, /ECONNREFUSED/);
  }
});

/** One request on `agent`. `chunks` are written and the body is left open unless `end`. */
function rawRequest(agent, url, { method = 'POST', chunks = [], end = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { agent, method }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, text: `${Buffer.concat(parts)}` }),
      );
      res.on('error', reject);
    });
    // The guard closes the socket under an unfinished upload: the answer is what matters.
    req.on('error', (err) => (req.res ? null : reject(err)));
    req.setTimeout(5000, () => req.destroy(new Error('no answer on the keep-alive socket')));
    for (const chunk of chunks) req.write(chunk);
    if (end) req.end();
  });
}

test('a 502 sent while the body is still uploading closes the socket instead of hanging it', async (t) => {
  const dead = await fakeLitellm();
  const { baseUrl } = dead;
  await dead.close();
  const guard = await startLitellmGuard({ upstream: baseUrl, maxInspectBytes: 1024 });
  t.after(() => guard.close());
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const unreachable = (answer) => {
    assert.equal(answer.status, 502);
    assert.equal(JSON.parse(answer.text).error.type, 'upstream_unreachable');
  };
  for (const [path, chunks] of [
    // Not a guarded path: piped from the first byte.
    ['/v1/responses', ['{"input":']],
    // Past the inspection size: piped after the prefix. Megabytes stay unread.
    ['/v1/chat/completions', Array(64).fill(Buffer.alloc(65_536, 0x20))],
  ]) {
    for (let round = 0; round < 3; round++) {
      const cut = await rawRequest(agent, `${guard.baseUrl}${path}`, { chunks, end: false });
      unreachable(cut);
      assert.equal(cut.headers.connection, 'close', `${path}: the socket cannot be reused`);
    }
  }
  // A body that was read in full leaves the socket open for the next turn.
  const whole = await rawRequest(agent, `${guard.baseUrl}/v1/chat/completions`, { chunks: ['{}'] });
  unreachable(whole);
  assert.notEqual(whole.headers.connection, 'close');
  unreachable(await rawRequest(agent, `${guard.baseUrl}/v1/models`, { method: 'GET' }));
});

test('readCapped drops its listeners and treats a request error as a caller that left', async () => {
  const listeners = (req) =>
    ['data', 'end', 'error', 'close'].map((event) => req.listenerCount(event));
  const over = new PassThrough();
  const overflow = readCapped(over, 4);
  over.write('12345678');
  const read = await overflow;
  assert.equal(read.overflow, true);
  assert.equal(`${Buffer.concat(read.chunks)}`, '12345678');
  assert.equal(over.isPaused(), true);
  assert.deepEqual(listeners(over), [0, 0, 0, 0]);

  const whole = new PassThrough();
  const complete = readCapped(whole, 64);
  whole.end('{"a":1}');
  assert.equal(`${(await complete).buffer}`, '{"a":1}');
  assert.deepEqual(listeners(whole), [0, 0, 0, 0]);

  const broken = new PassThrough();
  const aborted = readCapped(broken, 64);
  broken.write('{"a":');
  broken.destroy(new Error('aborted'));
  assert.deepEqual(await aborted, { aborted: true });
});

test('a compressed body is forwarded unread, and a prefix of several chunks arrives whole', async (t) => {
  const litellm = await fakeLitellm();
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({
    upstream: litellm.baseUrl,
    hasWork: () => false,
    maxInspectBytes: 300_000,
  });
  t.after(() => guard.close());
  const url = `${guard.baseUrl}/v1/chat/completions`;
  // A loop the guard would stop if it read the body.
  const gzip = zlib.gzipSync(JSON.stringify(openAiLoop(3)));
  const res = await post(url, gzip, { 'content-encoding': 'gzip' });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(litellm.seen[0].headers['content-encoding'], 'gzip');
  assert.ok(litellm.seen[0].body.equals(gzip));
  assert.equal(guard.stats.stopped, 0);

  const big = Buffer.from(JSON.stringify({ ...openAiLoop(3), padding: 'x'.repeat(2_000_000) }));
  const agent = new http.Agent();
  t.after(() => agent.destroy());
  const chunks = [];
  for (let at = 0; at < big.length; at += 50_000) chunks.push(big.subarray(at, at + 50_000));
  assert.equal((await rawRequest(agent, url, { chunks })).status, 200);
  assert.ok(litellm.seen[1].body.equals(big));
  assert.equal(guard.stats.stopped, 0);
});

test('an upstream that drops mid-body is a failed answer for the coder, not a short one', async (t) => {
  const litellm = await fakeLitellm((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"n":1}\n\n', () => res.socket.destroy());
  });
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({ upstream: litellm.baseUrl });
  t.after(() => guard.close());
  const res = await post(`${guard.baseUrl}/v1/chat/completions`, openAiLoop(0));
  assert.equal(res.status, 200);
  await assert.rejects(res.text(), 'the truncated stream does not end cleanly');
});

test('closing the guard during an active stream ends both sides', async (t) => {
  let upstreamClosed;
  const closed = new Promise((resolve) => {
    upstreamClosed = resolve;
  });
  const litellm = await fakeLitellm((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"n":1}\n\n');
    res.on('close', () => upstreamClosed(res.writableFinished));
  });
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({ upstream: litellm.baseUrl });
  const res = await post(`${guard.baseUrl}/v1/chat/completions`, openAiLoop(0));
  const reader = res.body.getReader();
  assert.match(`${Buffer.from((await reader.read()).value)}`, /"n":1/);
  await guard.close();
  assert.equal(await closed, false, 'LiteLLM saw the stream cut');
  await assert.rejects(
    (async () => {
      while (!(await reader.read()).done);
    })(),
    'the coder sees a broken stream, not a complete one',
  );
});

test('a body past the inspection size and a base path in the upstream URL pass through', async (t) => {
  const litellm = await fakeLitellm();
  t.after(() => litellm.close());
  const guard = await startLitellmGuard({
    upstream: `${litellm.baseUrl}/proxy/`,
    hasWork: () => false,
    maxInspectBytes: 1024,
  });
  t.after(() => guard.close());
  const big = JSON.stringify({ ...openAiLoop(3), padding: 'x'.repeat(200_000) });
  const res = await post(`${guard.baseUrl}/v1/chat/completions`, big);
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(litellm.seen.length, 1, 'too large to inspect, so it is LiteLLM’s to answer');
  assert.equal(litellm.seen[0].url, '/proxy/v1/chat/completions');
  assert.ok(litellm.seen[0].body.equals(Buffer.from(big)));
  await (await fetch(`${guard.baseUrl}/v1/models?limit=1`)).text();
  assert.equal(litellm.seen[1].url, '/proxy/v1/models?limit=1');
});

test('with the spend ceiling on the order is coder, guard, spend gate, LiteLLM', async (t) => {
  const litellm = await fakeLitellm();
  t.after(() => litellm.close());
  let spend = 1;
  let spendReads = 0;
  const reasons = [];
  const claim = coderClaim(litellm.baseUrl);
  const route = await prepareCoderRoute({
    claim,
    prepare: {
      engine: 'openclaw',
      repoDir: '/tmp/repo',
      baseEnv: { PATH: '/usr/bin' },
      home: tempHome(t),
    },
    gate: {
      budgetUsd: 5,
      ceilingUsd: 10,
      readSpend: async () => {
        spendReads += 1;
        return spend;
      },
      checkpoint: async () => null,
    },
    guard: { hasWork: () => false, onUnfinishable: (reason) => reasons.push(reason) },
  });
  t.after(() => route.close());
  assert.ok(route.gate && route.guard);
  const coderUrl = route.prepared.env.OPENAI_BASE_URL;
  assert.equal(coderUrl, `${route.guard.baseUrl}/v1`, 'the coder talks to the guard');
  assert.notEqual(route.guard.baseUrl, route.gate.baseUrl);

  await (await post(`${coderUrl}/chat/completions`, openAiLoop(0))).text();
  assert.equal(litellm.seen.length, 1);
  assert.equal(route.gate.stats.forwarded, 1, 'the call went through the spend gate');
  assert.equal(spendReads, 1);
  assert.equal(litellm.seen[0].headers.authorization, `Bearer ${KEY}`);

  await (await post(`${coderUrl}/chat/completions`, openAiLoop(3))).text();
  assert.equal(reasons.length, 1);
  assert.equal(spendReads, 1, 'a guard stop is not a model call for the gate');
  assert.equal(litellm.seen.length, 1);

  spend = 10;
  const refused = await post(`${coderUrl}/chat/completions`, openAiLoop(0));
  assert.equal(refused.status, 402, 'the gate’s refusal comes back through the guard');
  assert.equal((await refused.json()).error.message, 'spend ceiling reached');
  assert.equal(litellm.seen.length, 1);
  assert.equal(route.gate.stopped(), true);

  await route.close();
  await assert.rejects(fetch(`${route.guard.baseUrl}/v1/models`), 'the guard is closed');
  await assert.rejects(fetch(`${route.gate.baseUrl}/v1/models`), 'the gate is closed');
});

test('a failure while opening the route closes what was already open', async () => {
  const closed = [];
  const fake = (name) => async () => ({
    baseUrl: `http://127.0.0.1:1/${name}`,
    close: async () => closed.push(name),
  });
  const claim = coderClaim('http://litellm.example:4000');
  const base = { claim, gate: {}, guard: {}, startGate: fake('gate'), startGuard: fake('guard') };

  await assert.rejects(
    prepareCoderRoute({
      ...base,
      prepareImpl: () => {
        throw new Error('prepare failed');
      },
    }),
    /prepare failed/,
  );
  assert.deepEqual(closed, ['guard', 'gate'], 'prepareCoder failing closes both, outermost first');

  closed.length = 0;
  await assert.rejects(
    prepareCoderRoute({
      ...base,
      startGuard: async () => {
        throw new Error('guard failed');
      },
      prepareImpl: () => assert.fail('not reached'),
    }),
    /guard failed/,
  );
  assert.deepEqual(closed, ['gate'], 'the guard failing closes the gate');

  closed.length = 0;
  await assert.rejects(
    prepareCoderRoute({
      ...base,
      startGate: async () => {
        throw new Error('gate failed');
      },
      startGuard: () => assert.fail('not reached'),
    }),
    /gate failed/,
  );
  assert.deepEqual(closed, []);

  const seen = [];
  const route = await prepareCoderRoute({
    ...base,
    startGate: async (options) => {
      seen.push(['gate', options.upstream]);
      return fake('gate')();
    },
    startGuard: async (options) => {
      seen.push(['guard', options.upstream]);
      return fake('guard')();
    },
    prepareImpl: ({ claim: prepared }) => prepared.llm.baseUrl,
  });
  assert.deepEqual(seen, [
    ['gate', 'http://litellm.example:4000'],
    ['guard', 'http://127.0.0.1:1/gate'],
  ]);
  assert.equal(route.prepared, 'http://127.0.0.1:1/guard');
  await route.close();
  await route.close();
  assert.deepEqual(closed, ['guard', 'gate'], 'close is safe to call twice');
});

test('runLlmTask opens the route through prepareCoderRoute and closes it with the other proxies', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/runner.mjs', import.meta.url)), 'utf8');
  const task = src.slice(
    src.indexOf('async function runLlmTask'),
    src.indexOf('async function main'),
  );
  const routeAt = task.indexOf('prepareCoderRoute(');
  assert.ok(routeAt !== -1, 'the route helper is called');
  const routeCall = task.slice(routeAt, task.indexOf('const prepared = route.prepared'));
  assert.match(routeCall, /guard: \{ hasWork, onNudge, onUnfinishable \}/);
  assert.match(routeCall, /readSpend: \(\) => keySpend\(c\)/, 'spend reads use the claim URL');
  assert.match(
    routeCall,
    /await proxy\.close\(\);\s+if \(codingProxy\) await codingProxy\.close\(\);/,
  );
  assert.equal(task.includes('prepareCoder('), false, 'the coder is prepared by the route helper');
  assert.equal(task.includes('startSpendGate('), false, 'the gate is started by the route helper');

  const coding = task.slice(task.indexOf('startCodingTurnProxy('), routeAt);
  for (const shared of ['hasWork,', 'onNudge,', 'onUnfinishable,']) {
    assert.ok(coding.includes(shared), `the subscription proxy shares ${shared}`);
  }
  assert.match(task, /const onNudge = \(stats, nudge\) => log\(codingNudgeLog\(stats, nudge\)\)/);
  assert.equal(task.includes('still reading'), false, 'the log text comes from codingNudgeLog');

  const unfinishable = task.slice(
    task.indexOf('const onUnfinishable'),
    task.indexOf('let codingProxy'),
  );
  assert.match(unfinishable, /paceReason = reason;/);
  assert.match(unfinishable, /stopAbort\.abort\(\)/);

  const signal = task.split('\n').find((line) => line.includes('abortSignal:'));
  assert.match(signal, /route\.guard \? stopAbort\.signal/);
  const timerAt = task.indexOf('noWorkTimer = setTimeout(');
  assert.match(
    task.slice(task.lastIndexOf('\n    if (', timerAt), timerAt),
    /if \(codingProxy\) \{/,
    'the no-work timer stays a subscription-run timer',
  );
  const finallyAt = task.indexOf('} finally {', timerAt);
  assert.match(task.slice(finallyAt, finallyAt + 200), /await route\.close\(\);/);
  assert.match(task, /new Error\(`coding pace: \$\{paceReason\}; stopped/);
});
