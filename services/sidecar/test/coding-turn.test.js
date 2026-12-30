// The spoke coding turn calls the local gateway with the subscription model.
// A matching LiteLLM name is not that call.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  authorizeCodingTurn,
  codingTurnRoute,
  runSpokeCodingTurn,
  verifyRunnerWithControlApi,
} from '../src/coding-turn.js';

const terra = 'openai/gpt-5.6-terra';
const grok = 'xai/grok-4.7';

test('sidecar status advertises coding-turn support', () => {
  const src = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const status = src.slice(src.indexOf("url.pathname === '/status'"));
  assert.match(status, /codingTurn:\s*true/);
});

test('the gateway request uses the claimed subscription chain and not a LiteLLM alias', async () => {
  const calls = [];
  const out = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-token',
    claimedChain: [grok, terra],
    body: { messages: [{ role: 'user', content: 'edit the file' }] },
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          }),
      };
    },
  });
  assert.equal(out.status, 200);
  assert.equal(out.body.model, grok);
  assert.equal(out.body.auth, 'gateway-oauth');
  assert.equal(out.body.apiCharge, false);
  assert.equal(out.body.billing, 'subscription');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:3737/v1/chat/completions');
  assert.equal(calls[0].headers['x-openclaw-model'], grok);
  assert.equal(calls[0].body.model, 'openclaw/coder');
  assert.deepEqual(calls[0].body.modelFallbacksOverride, [terra]);
  assert.equal(JSON.stringify(calls[0].body).includes('litellm/'), false);
  assert.equal(calls[0].headers.authorization, 'Bearer gw-token');
});

function okGateway(calls) {
  return async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
        }),
    };
  };
}

test('a spoke coding turn admits ordinary auth prose, quoted assignments, and schema keys', async () => {
  const calls = [];
  const out = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-token',
    claimedChain: [grok],
    body: {
      messages: [
        {
          role: 'system',
          content: 'Send a Bearer token in the Authorization header; Basic auth is not supported.',
        },
        {
          role: 'user',
          content: 'password: example-not-a-secret\nconst token = readHeader(req)',
        },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'list_items',
            parameters: {
              type: 'object',
              properties: {
                page_token: { type: 'string' },
                auth: { type: 'string' },
              },
            },
          },
        },
      ],
    },
    fetchImpl: okGateway(calls),
  });
  assert.equal(out.status, 200);
  assert.equal(calls.length, 1);
});

test('a spoke coding turn refuses an exact credential key and names the path', async () => {
  const calls = [];
  const secret = 'example-not-a-secret';
  const out = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-token',
    claimedChain: [grok],
    body: {
      messages: [{ role: 'user', content: 'edit', api_key: secret }],
    },
    fetchImpl: okGateway(calls),
  });
  assert.equal(out.status, 400);
  assert.equal(out.body.error, 'coding turn does not accept or return a credential');
  assert.equal(out.body.reason, 'request_key');
  assert.equal(out.body.path, 'messages[0].api_key');
  assert.equal(calls.length, 0);
  assert.equal(JSON.stringify(out).includes(secret), false);
});

test('a spoke coding turn refuses the configured gateway token without echoing it', async () => {
  const calls = [];
  const gatewayToken = 'gw-token-fixture';
  const out = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken,
    claimedChain: [grok],
    body: {
      messages: [{ role: 'user', content: `use ${gatewayToken} for the gateway` }],
    },
    fetchImpl: okGateway(calls),
  });
  assert.equal(out.status, 400);
  assert.equal(out.body.error, 'coding turn does not accept or return a credential');
  assert.equal(out.body.reason, 'configured_token');
  assert.equal('path' in out.body, false);
  assert.equal(calls.length, 0);
  assert.equal(JSON.stringify(out).includes(gatewayToken), false);
});

test('a credential refusal path never includes a sibling string value', async () => {
  const calls = [];
  const sibling = 'sibling-value-must-not-appear';
  const secret = 'nested-secret-must-not-appear';
  const out = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-token',
    claimedChain: [grok],
    body: {
      messages: [
        {
          role: 'user',
          content: sibling,
          metadata: { api_key: secret },
        },
      ],
    },
    fetchImpl: okGateway(calls),
  });
  assert.equal(out.status, 400);
  assert.equal(out.body.reason, 'request_key');
  assert.equal(out.body.path, 'messages[0].metadata.api_key');
  assert.equal(String(out.body.path).includes(sibling), false);
  assert.equal(String(out.body.path).includes(secret), false);
  assert.equal(JSON.stringify(out).includes(sibling), false);
  assert.equal(JSON.stringify(out).includes(secret), false);
  assert.equal(calls.length, 0);
});

test('a spoke coding turn refuses a request whose object key contains the gateway token', async () => {
  const calls = [];
  const gatewayToken = 'gw-token-fixture';
  const out = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken,
    claimedChain: [grok],
    body: {
      messages: [{ role: 'user', content: 'edit', [`meta-${gatewayToken}`]: 'ok' }],
    },
    fetchImpl: okGateway(calls),
  });
  assert.equal(out.status, 400);
  assert.equal(out.body.error, 'coding turn does not accept or return a credential');
  assert.equal(out.body.reason, 'configured_token');
  assert.equal('path' in out.body, false);
  assert.equal(calls.length, 0);
  assert.equal(JSON.stringify(out).includes(gatewayToken), false);
});

test('a spoke coding turn refuses a property name equal to the configured gateway token', async () => {
  const calls = [];
  const gatewayToken = 'gw-token-fixture';
  const out = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken,
    claimedChain: [grok],
    body: {
      messages: [{ role: 'user', content: 'edit', [gatewayToken]: 'ok' }],
    },
    fetchImpl: okGateway(calls),
  });
  assert.equal(out.status, 400);
  assert.equal(out.body.error, 'coding turn does not accept or return a credential');
  assert.equal(out.body.reason, 'configured_token');
  assert.equal('path' in out.body, false);
  assert.equal(calls.length, 0);
  assert.equal(JSON.stringify(out).includes(gatewayToken), false);
});

test('a credential refusal path redacts a key segment that contains the gateway token', async () => {
  const calls = [];
  const gatewayToken = 'gw-token-fixture';
  const secret = 'nested-secret-must-not-appear';
  const out = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken,
    claimedChain: [grok],
    body: {
      messages: [
        {
          role: 'user',
          content: 'edit',
          metadata: { [`wrap-${gatewayToken}`]: { api_key: secret } },
        },
      ],
    },
    fetchImpl: okGateway(calls),
  });
  assert.equal(out.status, 400);
  assert.equal(out.body.error, 'coding turn does not accept or return a credential');
  assert.equal(out.body.reason, 'request_key');
  assert.equal(out.body.path, 'messages[0].metadata.[redacted].api_key');
  assert.equal(String(out.body.path).includes(gatewayToken), false);
  assert.equal(calls.length, 0);
  assert.equal(JSON.stringify(out).includes(gatewayToken), false);
  assert.equal(JSON.stringify(out).includes(secret), false);
});

test('a credential refusal path never echoes a gateway token composed from path segments', async () => {
  const secret = 'nested-secret-must-not-appear';
  for (const [gatewayToken, body] of [
    ['foo.api_key', { foo: { api_key: secret } }],
    ['messages[0]', { messages: [{ role: 'user', content: 'edit', api_key: secret }] }],
  ]) {
    const calls = [];
    const out = await runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken,
      claimedChain: [grok],
      body,
      fetchImpl: okGateway(calls),
    });
    assert.equal(out.status, 400, gatewayToken);
    assert.equal(
      out.body.error,
      'coding turn does not accept or return a credential',
      gatewayToken,
    );
    assert.equal(out.body.reason, 'request_key', gatewayToken);
    assert.equal(typeof out.body.path, 'string', gatewayToken);
    assert.equal(String(out.body.path).includes(gatewayToken), false, gatewayToken);
    assert.match(String(out.body.path), /\[redacted\]/, gatewayToken);
    assert.equal(calls.length, 0, gatewayToken);
    assert.equal(JSON.stringify(out).includes(gatewayToken), false, gatewayToken);
    assert.equal(JSON.stringify(out).includes(secret), false, gatewayToken);
  }
});

test('a spoke coding turn restores the coder tool name before returning', async () => {
  const patch = '*** Begin Patch\n*** End Patch';
  const out = await codingTurnRoute({
    headers: {
      ...headers(),
      'x-axle-model': grok,
      'x-axle-chain': grok,
      'x-axle-custom-tools': 'apply_patch',
    },
    readBody: async () => ({
      messages: [{ role: 'user', content: 'edit the file' }],
      tools: [
        { type: 'function', function: { name: 'client__Bash' } },
        { type: 'function', function: { name: 'client__apply_patch' } },
      ],
    }),
    ctx: {
      slug: SLUG,
      verify: async () => subscriptionJob([grok]),
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      fetchImpl: async () => ({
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
                      function: { name: 'client__Bash', arguments: '{"command":"ls"}' },
                    },
                    {
                      id: 'call_patch',
                      type: 'function',
                      function: {
                        name: 'client__apply_patch',
                        arguments: JSON.stringify({ input: patch }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
      }),
    },
  });
  assert.equal(out.status, 200);
  assert.equal(out.body.choices[0].finish_reason, 'tool_calls');
  assert.equal(out.body.choices[0].message.tool_calls[0].function.name, 'Bash');
  assert.deepEqual(out.body.choices[0].message.tool_calls[1], {
    id: 'call_patch',
    type: 'custom',
    custom: { name: 'apply_patch', input: patch },
  });
});

test('a gateway answer that carries a credential key is refused', async () => {
  for (const key of [
    'access_token',
    'refresh_token',
    'id_token',
    'api_key',
    'apikey',
    'authorization',
    'auth_token',
    'oauth_token',
    'auth_profile',
    'authprofile',
    'client_secret',
    'private_key',
    'reveal',
  ]) {
    const secret = `secret-${key}`;
    const out = await runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'done' } }],
            usage: { [key]: secret },
          }),
      }),
    });
    assert.equal(out.status, 502, key);
    assert.equal(out.body.error, 'spoke gateway coding turn failed');
    assert.equal(JSON.stringify(out).includes(secret), false, key);
  }
});

test('a turn with no claimed chain does not read live auth status or call the gateway', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    throw new Error('should not be called');
  };
  const open = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-token',
    body: { messages: [{ role: 'user', content: 'x' }] },
    fetchImpl,
  });
  assert.equal(open.status, 409);
  assert.equal(open.body.error, 'coding turn requires a claimed subscription');
  assert.equal(calls.length, 0);
});

const JOB = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SLUG = 'spoke-a';

function boot(id, tail = 'a') {
  return `axr_${id.slice(0, 8)}_${tail.repeat(43)}`;
}

function headers({ token = boot(JOB), slug = SLUG, runnerId = JOB } = {}) {
  return {
    authorization: token ? `Bearer ${token}` : '',
    'x-axle-tenant': slug,
    'x-axle-runner': runnerId,
  };
}

function running(over = {}) {
  return { id: JOB, slug: SLUG, status: 'running', task: { kind: 'llm' }, ...over };
}

function subscriptionJob(chain = [terra, grok], model = chain[0]) {
  return running({
    task: { kind: 'llm', billing: { route: 'subscription', model, chain } },
  });
}

/** A healthy live sign-in that the route must not consult. */
async function turn(runner, { hdrs = headers() } = {}) {
  let read = false;
  let gateway = false;
  const out = await codingTurnRoute({
    headers: hdrs,
    readBody: async () => {
      read = true;
      return { messages: [{ role: 'user', content: 'edit the file' }] };
    },
    ctx: {
      slug: SLUG,
      verify: async () => runner,
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      fetchImpl: async () => {
        gateway = true;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            }),
        };
      },
    },
  });
  return { out, read, gateway };
}

test('coding turn admission refuses no credential, a wrong credential, and the wrong slug or job', async () => {
  const calls = [];
  const verify = async (presented) => {
    calls.push(presented);
    if (presented.token !== boot(JOB)) {
      const err = new Error('refused');
      err.status = 401;
      throw err;
    }
    return running();
  };
  const none = await authorizeCodingTurn({
    headers: { 'x-axle-tenant': SLUG, 'x-axle-runner': JOB },
    expectedSlug: SLUG,
    verify,
  });
  assert.equal(none.status, 401);
  assert.equal(none.body.error, 'coding turn credential required');

  const wrong = await authorizeCodingTurn({
    headers: headers({ token: 'not-a-runner-token' }),
    expectedSlug: SLUG,
    verify,
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error, 'coding turn credential refused');

  const otherJob = await authorizeCodingTurn({
    headers: headers({ token: boot(OTHER), runnerId: JOB }),
    expectedSlug: SLUG,
    verify,
  });
  assert.equal(otherJob.status, 403);
  assert.equal(otherJob.body.error, 'coding turn credential is not this job');

  const otherSlug = await authorizeCodingTurn({
    headers: headers({ slug: 'spoke-b' }),
    expectedSlug: SLUG,
    verify,
  });
  assert.equal(otherSlug.status, 403);
  assert.equal(otherSlug.body.error, 'coding turn is for this spoke only');

  const crossTenant = await authorizeCodingTurn({
    headers: headers(),
    expectedSlug: SLUG,
    verify: async () => running({ slug: 'spoke-b' }),
  });
  assert.equal(crossTenant.status, 403);

  const idle = await authorizeCodingTurn({
    headers: headers(),
    expectedSlug: SLUG,
    verify: async () => running({ status: 'queued' }),
  });
  assert.equal(idle.status, 403);

  assert.equal(calls.length, 0);

  const mismatched = await authorizeCodingTurn({
    headers: headers({ token: boot(JOB, 'b') }),
    expectedSlug: SLUG,
    verify: async () => {
      const err = new Error('refused');
      err.status = 401;
      throw err;
    },
  });
  assert.equal(mismatched.status, 401);
  assert.equal(mismatched.body.error, 'coding turn credential refused');
});

test('a matching runner bootstrap for this slug and job is admitted and can spend the gateway', async () => {
  const seen = [];
  const gateway = [];
  const admitted = await authorizeCodingTurn({
    headers: headers(),
    expectedSlug: SLUG,
    verify: async (presented) => {
      seen.push(presented);
      return running();
    },
  });
  assert.equal(admitted, null);
  assert.deepEqual(seen, [{ token: boot(JOB), runnerId: JOB }]);

  let read = false;
  const out = await codingTurnRoute({
    headers: headers(),
    readBody: async () => {
      read = true;
      return { messages: [{ role: 'user', content: 'edit the file' }] };
    },
    ctx: {
      slug: SLUG,
      verify: async () => subscriptionJob([grok, terra]),
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      fetchImpl: async (url, init) => {
        gateway.push({ url, authorization: init.headers.authorization });
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            }),
        };
      },
    },
  });
  assert.equal(read, true);
  assert.equal(out.status, 200);
  assert.equal(out.body.model, grok);
  assert.deepEqual(out.body.chain, [grok, terra]);
  assert.equal(out.body.auth, 'gateway-oauth');
  assert.equal(out.body.apiCharge, false);
  assert.equal(gateway.length, 1);
  assert.equal(gateway[0].url, 'http://127.0.0.1:3737/v1/chat/completions');
  assert.equal(gateway[0].authorization, 'Bearer gw-token');
});

test('a claimed chain is used even when a fresh auth status would pick another model', async () => {
  let read = false;
  const gateway = [];
  const out = await codingTurnRoute({
    headers: {
      ...headers(),
      'x-axle-model': terra,
      'x-axle-chain': `${terra},${grok}`,
    },
    readBody: async () => {
      read = true;
      return { messages: [{ role: 'user', content: 'edit the file' }] };
    },
    ctx: {
      slug: SLUG,
      verify: async () => ({
        ...running(),
        task: {
          kind: 'llm',
          billing: { route: 'subscription', model: terra, chain: [terra, grok] },
        },
      }),
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      fetchImpl: async (_url, init) => {
        gateway.push(init.headers['x-openclaw-model']);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            }),
        };
      },
    },
  });
  assert.equal(read, true);
  assert.equal(out.status, 200);
  assert.equal(out.body.model, terra);
  assert.deepEqual(out.body.chain, [terra, grok]);
  assert.deepEqual(gateway, [terra]);
});

test('a runner that names a different subscription ref is refused', async () => {
  let read = false;
  let gateway = false;
  const out = await codingTurnRoute({
    headers: { ...headers(), 'x-axle-model': grok, 'x-axle-chain': grok },
    readBody: async () => {
      read = true;
      return { messages: [{ role: 'user', content: 'edit the file' }] };
    },
    ctx: {
      slug: SLUG,
      verify: async () => ({
        ...running(),
        task: { kind: 'llm', billing: { route: 'subscription', model: terra, chain: [terra] } },
      }),
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      fetchImpl: async () => {
        gateway = true;
        throw new Error('gateway must not be called');
      },
    },
  });
  assert.equal(out.status, 403);
  assert.equal(out.body.error, 'coding turn chain is not this job');
  assert.equal(read, false);
  assert.equal(gateway, false);
});

test('a LiteLLM claim with no chain headers does not read live auth status or call the gateway', async () => {
  const { out, read, gateway } = await turn(
    running({
      task: {
        kind: 'llm',
        billing: { route: 'litellm', model: 'coder', chain: [], auth: 'litellm-api' },
      },
    }),
  );
  assert.equal(out.status, 409);
  assert.equal(out.body.error, 'coding turn requires a claimed subscription');
  assert.equal(read, false);
  assert.equal(gateway, false);
});

test('a review-tier job does not run a subscription turn', async () => {
  const { out, read, gateway } = await turn(
    running({ task: { kind: 'llm', modelTier: 'review' } }),
  );
  assert.equal(out.status, 409);
  assert.equal(out.body.error, 'coding turn requires a claimed subscription');
  assert.equal(read, false);
  assert.equal(gateway, false);
});

test('a max-tier job does not run a subscription turn', async () => {
  const { out, read, gateway } = await turn(running({ task: { kind: 'llm', modelTier: 'max' } }));
  assert.equal(out.status, 409);
  assert.equal(out.body.error, 'coding turn requires a claimed subscription');
  assert.equal(read, false);
  assert.equal(gateway, false);
});

test('a job with no task.billing does not run a subscription turn', async () => {
  const { out, read, gateway } = await turn(running());
  assert.equal(out.status, 409);
  assert.equal(out.body.error, 'coding turn requires a claimed subscription');
  assert.equal(read, false);
  assert.equal(gateway, false);
});

test('a refused coding turn does not read the body or call the gateway', async () => {
  let read = false;
  let gateway = false;
  const out = await codingTurnRoute({
    headers: {},
    readBody: async () => {
      read = true;
      return { messages: [] };
    },
    ctx: {
      slug: SLUG,
      verify: async () => running(),
      fetchImpl: async () => {
        gateway = true;
        throw new Error('should not be called');
      },
    },
  });
  assert.equal(out.status, 401);
  assert.equal(read, false);
  assert.equal(gateway, false);
});

test('the control API check keeps only the job binding and fails closed', async () => {
  const calls = [];
  const runner = await verifyRunnerWithControlApi({
    baseUrl: 'http://control-api.example',
    token: boot(JOB),
    runnerId: JOB,
    fetchImpl: async (url, init) => {
      calls.push({ url, authorization: init.headers.authorization, redirect: init.redirect });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            id: JOB,
            slug: SLUG,
            status: 'running',
            task: { kind: 'llm', brief: 'secret brief' },
            body: 'secret body',
            llmKeyAlias: 'sk-alias',
          }),
      };
    },
  });
  assert.deepEqual(runner, {
    id: JOB,
    slug: SLUG,
    status: 'running',
    task: { kind: 'llm', billing: null },
  });
  assert.equal(calls[0].url, `http://control-api.example/api/runners/${JOB}`);
  assert.equal(calls[0].authorization, `Bearer ${boot(JOB)}`);
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(JSON.stringify(runner).includes('secret'), false);

  await assert.rejects(
    () =>
      verifyRunnerWithControlApi({
        baseUrl: 'http://control-api.example',
        token: 'wrong',
        runnerId: JOB,
        fetchImpl: async () => ({ ok: false, status: 401, text: async () => '' }),
      }),
    (err) => err.status === 401,
  );
  await assert.rejects(
    () =>
      verifyRunnerWithControlApi({
        baseUrl: 'http://control-api.example',
        token: boot(OTHER),
        runnerId: JOB,
        fetchImpl: async () => ({ ok: false, status: 403, text: async () => '' }),
      }),
    (err) => err.status === 403,
  );
});

test('non-ok, non-JSON, and failed local gateway responses preserve redacted error detail without leaking credentials', async () => {
  const synthSk = ['sk', 'unit', 'test', '12345'].join('-');
  const synthGhp = ['ghp', 'unittesttoken12345'].join('_');
  const apiKeyPair = ['apiKey', 'plainsecretval'].join('=');
  const authPair = ['authorization', 'authsecretval'].join('=');
  const tokenPair = ['token', 'tokensecretval'].join('=');
  const bearerPair = ['Bearer', 'bearersecretval'].join(' ');
  const basicPair = ['Basic', 'basicsecretval'].join(' ');
  const sent = [];

  const jsonErr = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-secret-token',
    claimedChain: [terra, grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async (_url, init) => {
      sent.push({
        model: init.headers['x-openclaw-model'],
        body: JSON.parse(init.body),
      });
      return {
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            error: { message: 'unknown model ref; gw-secret-token' },
          }),
      };
    },
  });
  assert.equal(sent[0].model, terra);
  assert.deepEqual(sent[0].body.modelFallbacksOverride, [grok]);
  assert.equal(jsonErr.status, 502);
  assert.match(jsonErr.body.error, /HTTP 400/);
  assert.match(jsonErr.body.error, /unknown model ref/);
  assert.equal(jsonErr.body.error.includes('gw-secret-token'), false);

  const shortTokenErr = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'dev',
    claimedChain: [terra, grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: { message: 'rejected dev credential' } }),
    }),
  });
  assert.equal(shortTokenErr.status, 502);
  assert.equal(shortTokenErr.body.error, 'spoke gateway coding turn failed (HTTP 400)');
  assert.equal(shortTokenErr.body.error.includes('dev'), false);

  const shortTokenThrown = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'dev',
    claimedChain: [terra, grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async () => {
      throw new Error('upstream dev error');
    },
  });
  assert.equal(shortTokenThrown.status, 502);
  assert.equal(shortTokenThrown.body.error, 'spoke gateway coding turn failed');
  assert.equal(shortTokenThrown.body.error.includes('dev'), false);

  const plainErr = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-secret-token',
    claimedChain: [terra, grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      text: async () =>
        `upstream unavailable gw-secret-token ${bearerPair} ${basicPair} ${apiKeyPair} ${authPair} ${tokenPair} ${synthSk} ${synthGhp}`,
    }),
  });
  assert.equal(plainErr.status, 502);
  assert.match(plainErr.body.error, /HTTP 503/);
  assert.match(plainErr.body.error, /upstream unavailable/);
  for (const secret of [
    'gw-secret-token',
    'bearersecretval',
    'basicsecretval',
    'plainsecretval',
    'authsecretval',
    'tokensecretval',
    synthSk,
    synthGhp,
  ]) {
    assert.equal(plainErr.body.error.includes(secret), false, `leaked ${secret}`);
  }

  for (const key of ['apiKey', 'api_key', 'token']) {
    const val = ['hidden', 'cred', key].join('-');
    const credErr = await runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-secret-token',
      claimedChain: [terra, grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        text: async () => JSON.stringify({ error: { message: 'failed', [key]: val } }),
      }),
    });
    assert.equal(credErr.status, 502);
    assert.equal(credErr.body.error.includes(val), false, key);
  }

  const badJson = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-secret-token',
    claimedChain: [terra, grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => '<html>gateway error</html>',
    }),
  });
  assert.equal(badJson.status, 502);
  assert.match(badJson.body.error, /HTTP 200/);
  assert.match(badJson.body.error, /<html>gateway error<\/html>/);

  const thrown = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-secret-token',
    claimedChain: [terra, grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:3737 gw-secret-token');
    },
  });
  assert.equal(thrown.status, 502);
  assert.match(thrown.body.error, /ECONNREFUSED/);
  assert.equal(thrown.body.error.includes('gw-secret-token'), false);
});

test('200 OK gateway response refuses camelCase, hyphenated, and plural credential keys while allowing usage counts', async () => {
  for (const key of [
    'apiKey',
    'accessToken',
    'clientSecret',
    'refreshToken',
    'authProfile',
    'api-key',
    'access-token',
    'secrets',
    'tokens',
    'credentials',
    'passwords',
    'gatewayToken',
    'accessTokenValue',
    'x-api-key',
    'access_token_value',
    'signingKey',
    'authorizationHeader',
    'webhookSecretKey',
    'bearer_token_raw',
  ]) {
    const val = ['hidden', 'val', key].join('-');
    const out = await runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'done' } }],
            usage: { [key]: val },
          }),
      }),
    });
    assert.equal(out.status, 502, key);
    assert.equal(out.body.error, 'spoke gateway coding turn failed', key);
    assert.equal(JSON.stringify(out).includes(val), false, key);
  }

  const ok = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-token',
    claimedChain: [grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'done' } }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 50,
            cache_creation_input_tokens: 10,
            reasoning_tokens: 5,
            max_tokens: 4096,
            totalTokens: 120,
            tokenCount: 120,
            prompt_tokens_details: { cached_tokens: 50 },
            completion_tokens_details: { reasoning_tokens: 5 },
          },
        }),
    }),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.usage.total_tokens, 120);
  assert.equal(ok.body.usage.cache_read_input_tokens, 50);
});

test('non-ok gateway responses scrub embedded JSON and quoted key/value credentials while preserving benign usage fields', async () => {
  const secretA = ['secret', 'json', 'alpha'].join('-');
  const secretB = ['secret', 'trunc', 'beta'].join('-');
  const secretC = ['secret', 'esc', 'gamma'].join('-');
  const secretD = ['secret', 'single', 'delta'].join('-');
  const secretE = ['secret', 'nested', 'epsilon'].join('-');

  const cases = [
    {
      name: 'embedded valid JSON object',
      text: `upstream returned {"apiKey":"${secretA}"}`,
      secret: secretA,
    },
    {
      name: 'truncated quoted JSON-like snippet',
      text: `upstream returned {"gatewayToken":"${secretB}"`,
      secret: secretB,
    },
    {
      name: 'escaped-quote JSON snippet',
      text: `upstream returned {\\"accessTokenValue\\":\\"${secretC}\\"}`,
      secret: secretC,
    },
    {
      name: 'single-quoted key and value',
      text: `upstream error: 'x-api-key': '${secretD}'`,
      secret: secretD,
    },
    {
      name: 'JSON error.message containing quoted JSON-like credential',
      text: JSON.stringify({ error: { message: `upstream returned {"apiKey":"${secretE}"}` } }),
      secret: secretE,
    },
  ];

  for (const tc of cases) {
    const out = await runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        text: async () => tc.text,
      }),
    });
    assert.equal(out.status, 502, tc.name);
    assert.equal(out.body.error.includes(tc.secret), false, `${tc.name}: ${out.body.error}`);
  }

  const benign = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-token',
    claimedChain: [grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      text: async () => 'rate limit {"prompt_tokens":100,"total_tokens":120}',
    }),
  });
  assert.equal(benign.status, 502);
  assert.match(benign.body.error, /prompt_tokens/);
  assert.match(benign.body.error, /total_tokens/);
});

test('structured or unterminated credential assignments fail closed and 200 OK responses refuse credential-shaped string values', async () => {
  for (const tc of [
    {
      name: 'array-valued apiKey',
      text: 'upstream error apiKey: [plain-secret]',
      secret: 'plain-secret',
    },
    {
      name: 'object-valued gatewayToken',
      text: 'upstream error gatewayToken: {nested: hidden-val}',
      secret: 'hidden-val',
    },
    {
      name: 'unterminated quoted access_token',
      text: 'upstream error access_token: "unterminated secret value',
      secret: 'unterminated secret value',
    },
  ]) {
    const out = await runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        text: async () => tc.text,
      }),
    });
    assert.equal(out.status, 502, tc.name);
    assert.equal(out.body.error, 'spoke gateway coding turn failed (HTTP 502)', tc.name);
    assert.equal(out.body.error.includes(tc.secret), false, `${tc.name}: ${out.body.error}`);
  }

  const synthBearer = ['Bearer', 'arbitrary-secret'].join(' ');
  const synthBasic = ['Basic', 'dXNlcjpwYXNz'].join(' ');
  const synthJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'sig12345678'].join('.');
  const synthSk = ['sk', 'unit', 'test', '99999'].join('-');
  const synthGhp = ['ghp', 'unittest99999'].join('_');
  const synthYa29 = ['ya29', 'unittest99999'].join('.');
  const gwToken = 'gw-secret-token';

  for (const [name, content] of [
    ['bearer', synthBearer],
    ['basic', synthBasic],
    ['jwt', synthJwt],
    ['sk prefix', synthSk],
    ['ghp prefix', synthGhp],
    ['ya29 prefix', synthYa29],
    ['configured gateway token', `response echoed ${gwToken}`],
  ]) {
    const out = await runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: gwToken,
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content } }],
          }),
      }),
    });
    assert.equal(out.status, 502, name);
    assert.equal(JSON.stringify(out).includes(content), false, name);
    assert.equal(JSON.stringify(out).includes(gwToken), false, name);
  }
});

test('200 OK gateway responses refuse credential assignments inside message content and tool call arguments while allowing benign strings', async () => {
  const synthApiKey = ['apiKey', 'plainsecret'].join('=');
  const synthAuth = ['authorization', 'secretval'].join(': ');
  const synthAccess = ['accessToken', 'tokval'].join(': ');
  const synthJsonGw = `{"${'gatewayToken'}":"${['gw', 'val', '1'].join('-')}"}`;
  const synthToolNote = JSON.stringify({ note: ['apiKey', 'argsecret'].join('=') });
  const synthToolKey = JSON.stringify({ accessToken: ['hidden', 'arg', 'val'].join('-') });

  for (const [name, message] of [
    ['content apiKey=', { role: 'assistant', content: `output ${synthApiKey}` }],
    ['content authorization:', { role: 'assistant', content: `header ${synthAuth}` }],
    ['content accessToken:', { role: 'assistant', content: `value ${synthAccess}` }],
    ['content json gatewayToken', { role: 'assistant', content: `body ${synthJsonGw}` }],
    [
      'tool_calls arguments note',
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'Read', arguments: synthToolNote } },
        ],
      },
    ],
    [
      'tool_calls arguments key',
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c2', type: 'function', function: { name: 'Read', arguments: synthToolKey } },
        ],
      },
    ],
  ]) {
    const out = await runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message }] }),
      }),
    });
    assert.equal(out.status, 502, name);
    assert.equal(out.body.error, 'spoke gateway coding turn failed', name);
    for (const secret of [
      'plainsecret',
      'secretval',
      'tokval',
      'gw-val-1',
      'argsecret',
      'hidden-arg-val',
    ]) {
      assert.equal(JSON.stringify(out).includes(secret), false, `${name}: leaked ${secret}`);
    }
  }

  const benign = await runSpokeCodingTurn({
    gatewayUrl: 'http://127.0.0.1:3737',
    gatewayToken: 'gw-token',
    claimedChain: [grok],
    body: { messages: [{ role: 'user', content: 'edit' }] },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'role: assistant, status: ok',
                tool_calls: [
                  {
                    id: 'c3',
                    type: 'function',
                    function: {
                      name: 'Read',
                      arguments: JSON.stringify({
                        path: 'src/app.js',
                        prompt_tokens: 10,
                        total_tokens: 20,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
    }),
  });
  assert.equal(benign.status, 200);
});

test('vendor credential token prefixes are redacted from non-ok details and refused in 200 OK responses', async () => {
  const tail = 'unittest1234567890';
  const awsTail = 'UNITTEST12345678';
  const tokens = [
    ['sk_live_', ['sk', 'live', tail].join('_')],
    ['pk_live_', ['pk', 'live', tail].join('_')],
    ['sk_test_', ['sk', 'test', tail].join('_')],
    ['pk_test_', ['pk', 'test', tail].join('_')],
    ['rk_live_', ['rk', 'live', tail].join('_')],
    ['rk_test_', ['rk', 'test', tail].join('_')],
    ['glpat-', ['glpat', tail].join('-')],
    ['npm_', ['npm', tail].join('_')],
    ['hf_', ['hf', tail].join('_')],
    ['AKIA', ['AKIA', awsTail].join('')],
    ['ASIA', ['ASIA', awsTail].join('')],
  ];
  const run = (res) =>
    runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-secret-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => res,
    });
  const ok = (content) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
  });

  for (const [name, token] of tokens) {
    const plain = await run({
      ok: false,
      status: 502,
      text: async () => `upstream failed ${token}`,
    });
    assert.equal(plain.status, 502, name);
    assert.equal(JSON.stringify(plain).includes(token), false, `${name} plain text non-ok`);
    assert.equal(JSON.stringify(plain).includes(tail), false, `${name} plain text non-ok tail`);
    assert.match(plain.body.error, /^spoke gateway coding turn failed \(HTTP 502\)/, name);

    const nested = await run({
      ok: false,
      status: 502,
      text: async () => JSON.stringify({ error: { message: `upstream failed ${token}` } }),
    });
    assert.equal(nested.status, 502, name);
    assert.equal(nested.body.error, 'spoke gateway coding turn failed (HTTP 502)', name);

    const refused = await run(ok(`the key is ${token} as configured`));
    assert.equal(refused.status, 502, `${name} 200 OK`);
    assert.equal(refused.body.error, 'spoke gateway coding turn failed', `${name} 200 OK`);
    assert.equal(JSON.stringify(refused).includes(token), false, `${name} 200 OK`);
  }

  for (const content of [
    'Ran npm_config_registry and npm_lifecycle_event checks; hf_ and glpat- are only prefixes.',
    'Stripe keys start with sk_live_ or pk_test_; short ids like hf_abc, npm_run, sk_test_x pass.',
    'akiaunittest12345678 and asiaunittest12345678 are lowercase words; AKIA and ASIA are short.',
    'Updated src/app.js: renamed the task_live_handler and risk_test_helper12345 functions.',
  ]) {
    const benign = await run(ok(content));
    assert.equal(benign.status, 200, content);
  }
});

test('provider credential prefixes outside the original allowlist are redacted from non-ok details and refused in 200 OK responses', async () => {
  const tail = 'unittest0123456789abcdef';
  const tokens = [
    ['xai-', ['xai', tail].join('-')],
    ['pplx-', ['pplx', tail].join('-')],
    ['r8_', ['r8', tail].join('_')],
  ];
  const run = (res) =>
    runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-secret-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => res,
    });

  for (const [name, token] of tokens) {
    const plain = await run({
      ok: false,
      status: 502,
      text: async () => `upstream rejected ${token}`,
    });
    assert.equal(plain.status, 502, name);
    assert.equal(JSON.stringify(plain).includes(token), false, `${name} plain text non-ok`);
    assert.equal(JSON.stringify(plain).includes(tail), false, `${name} plain text non-ok tail`);

    const nested = await run({
      ok: false,
      status: 502,
      text: async () => JSON.stringify({ error: { message: `upstream rejected ${token}` } }),
    });
    assert.equal(nested.status, 502, name);
    assert.equal(JSON.stringify(nested).includes(token), false, `${name} json non-ok`);
    assert.equal(JSON.stringify(nested).includes(tail), false, `${name} json non-ok tail`);

    const refused = await run({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `the key is ${token}` } }],
        }),
    });
    assert.equal(refused.status, 502, `${name} 200 OK`);
    assert.equal(refused.body.error, 'spoke gateway coding turn failed', `${name} 200 OK`);
    assert.equal(JSON.stringify(refused).includes(token), false, `${name} 200 OK`);
  }

  for (const content of [
    'Use the xai-usage-failover patch and the pplx- style prefix only; r8_ is short.',
    'Model refs xai/grok-4.7 and xai-oauth are not credentials.',
  ]) {
    const benign = await run({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }),
    });
    assert.equal(benign.status, 200, content);
  }
});

test('a 200 OK non-JSON gateway body keeps redacted upstream detail and drops credentials', async () => {
  const run = (text, gatewayToken = 'gw-secret-token') =>
    runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken,
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => text }),
    });

  const plain = await run('upstream unavailable: model overloaded');
  assert.equal(plain.status, 502);
  assert.equal(
    plain.body.error,
    'spoke gateway coding turn failed (HTTP 200): upstream unavailable: model overloaded',
  );

  const synthXai = ['xai', 'unittest0123456789abcdef'].join('-');
  const mixed = await run(`upstream unavailable: rejected ${synthXai}`);
  assert.equal(mixed.status, 502);
  assert.match(mixed.body.error, /HTTP 200/);
  assert.match(mixed.body.error, /upstream unavailable: rejected/);
  assert.equal(mixed.body.error.includes(synthXai), false);

  // A body echoing the configured gateway token is refused earlier, fail closed.
  const echoed = await run('upstream unavailable: gw-secret-token');
  assert.equal(echoed.status, 502);
  assert.equal(echoed.body.error, 'coding turn refused: result would include a credential');

  const assigned = await run(`upstream error ${['apiKey', '[plain-secret]'].join(': ')}`);
  assert.equal(assigned.status, 502);
  assert.equal(assigned.body.error.includes('plain-secret'), false);

  const empty = await run('   ');
  assert.equal(empty.status, 502);
  assert.equal(
    empty.body.error,
    'spoke gateway coding turn failed (HTTP 200): invalid JSON response',
  );
});

test('unquoted credential assignments with spaces are fully redacted or fail closed in failure details', async () => {
  const run = (text, ok = false) =>
    runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-secret-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({ ok, status: ok ? 200 : 502, text: async () => text }),
    });
  const spaced = ['secret', 'value'].join(' ');
  const phrase = ['a', 'password', 'with', 'spaces'].join(' ');

  for (const [name, text, leaks] of [
    ['spaced apiKey', ['upstream', ['apiKey', spaced].join(': ')].join(' '), ['secret', 'value']],
    [
      'spaced password',
      ['upstream', ['password', phrase].join(': ')].join(' '),
      ['with', 'spaces'],
    ],
    [
      'spaced then comma field',
      ['upstream', ['apiKey', spaced].join(': ')].join(' ') + ', retry later',
      ['secret', 'value'],
    ],
    [
      'json message spaced',
      JSON.stringify({ error: { message: ['upstream', ['apiKey', spaced].join(': ')].join(' ') } }),
      ['secret', 'value'],
    ],
  ]) {
    const out = await run(text);
    assert.equal(out.status, 502, name);
    for (const leak of leaks) {
      assert.equal(out.body.error.includes(leak), false, name + ' leaked ' + leak);
    }
  }

  const kept = await run('upstream ' + ['apiKey', spaced].join(': ') + ', retry later');
  assert.match(kept.body.error, /retry later/);

  const benign = await run('upstream unavailable: model overloaded, retry later');
  assert.match(benign.body.error, /model overloaded, retry later/);

  const okSpaced = await run(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: ['apiKey', spaced].join(': ') } }],
    }),
    true,
  );
  assert.equal(okSpaced.status, 502);
  assert.equal(JSON.stringify(okSpaced).includes('secret value'), false);
});

test('short configured gateway tokens and standalone auth keys fail closed in 200 OK responses and failure details', async () => {
  const run = (text, gatewayToken, ok = true, status = ok ? 200 : 500) =>
    runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken,
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({ ok, status, text: async () => text }),
    });
  const shortToken = ['d', 'ev'].join('');
  const escapedShort = '\\u' + '0064' + 'ev';

  // A short configured token written as a JSON escape is decoded by JSON.parse,
  // so the parsed 200 response must still be refused.
  for (const [name, raw] of [
    [
      'escaped short token in content',
      '{"choices":[{"message":{"role":"assistant","content":"token ' + escapedShort + '"}}]}',
    ],
    [
      'escaped short token as field value',
      '{"choices":[{"message":{"role":"assistant","content":"done"}}],"echo":"' +
        escapedShort +
        '"}',
    ],
    [
      'literal short token in content',
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'token ' + shortToken } }],
      }),
    ],
  ]) {
    const out = await run(raw, shortToken);
    assert.equal(out.status, 502, name);
    assert.equal(JSON.stringify(out.body).includes(shortToken), false, name + ' leaked token');
  }
  // Short configured tokens fail closed even when they appear inside longer words.
  for (const [name, content] of [
    [
      'short token inside development/device',
      'Run the development server on the device and check developer docs.',
    ],
  ]) {
    const out = await run(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 10, total_tokens: 20 },
      }),
      shortToken,
    );
    assert.equal(out.status, 502, name);
    assert.equal(JSON.stringify(out.body).includes(shortToken), false, name + ' leaked token');
  }

  // Prose that does not contain the configured short token still returns 200.
  const benignShort = await run(
    JSON.stringify({
      choices: [
        { message: { role: 'assistant', content: 'Run the local server and check docs.' } },
      ],
      usage: { prompt_tokens: 10, total_tokens: 20 },
    }),
    shortToken,
  );
  assert.equal(benignShort.status, 200);
  assert.match(benignShort.body.choices[0].message.content, /local server/);

  // A one-character configured token also fails closed as a substring.
  const oneChar = ['q'].join('');
  const oneCharSubstring = await run(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'quick query queue' } }],
    }),
    oneChar,
  );
  assert.equal(oneCharSubstring.status, 502);
  const oneCharLeak = await run(
    JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'value ' + oneChar } }] }),
    oneChar,
  );
  assert.equal(oneCharLeak.status, 502);

  // Standalone auth keys are credential keys.
  const authSecret = ['top', 'secret'].join('');
  for (const [name, payload] of [
    [
      'auth key',
      { choices: [{ message: { role: 'assistant', content: 'done' } }], auth: authSecret },
    ],
    [
      'auth key in content json',
      {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'upstream ' + JSON.stringify({ auth: authSecret }),
            },
          },
        ],
      },
    ],
    [
      'auth assignment in content',
      { choices: [{ message: { role: 'assistant', content: ['auth', authSecret].join(': ') } }] },
    ],
    [
      'Auth header-style key',
      { choices: [{ message: { role: 'assistant', content: 'done' } }], Auth: authSecret },
    ],
  ]) {
    const out = await run(JSON.stringify(payload), 'gw-secret-token');
    assert.equal(out.status, 502, name);
    assert.equal(JSON.stringify(out).includes(authSecret), false, name + ' leaked');
  }

  for (const [name, text] of [
    ['plain auth assignment', 'upstream failed ' + ['auth', authSecret].join(': ')],
    ['json auth field', 'upstream returned ' + JSON.stringify({ auth: authSecret })],
  ]) {
    const out = await run(text, 'gw-secret-token', false, 500);
    assert.equal(out.status, 502, name);
    assert.equal(out.body.error.includes(authSecret), false, name + ' leaked');
  }

  // Words that merely start with auth are not credential keys.
  const benignAuth = await run(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'done' } }],
      author: 'docs',
      authority: 'local',
    }),
    'gw-secret-token',
  );
  assert.equal(benignAuth.status, 200);
});

test('escaped credential keys in malformed JSON-like text fail closed in failure details and 200 OK responses', async () => {
  const run = (text, ok = false) =>
    runSpokeCodingTurn({
      gatewayUrl: 'http://127.0.0.1:3737',
      gatewayToken: 'gw-secret-token',
      claimedChain: [grok],
      body: { messages: [{ role: 'user', content: 'edit' }] },
      fetchImpl: async () => ({ ok, status: ok ? 200 : 500, text: async () => text }),
    });
  const secret = ['plain', 'secret'].join('');
  const escApiKey = '\\u' + '0061' + 'piKey';
  const escAuth = '\\u' + '0061uth';
  for (const [name, text] of [
    ['truncated escaped apiKey', 'upstream returned {"' + escApiKey + '":"' + secret + '"'],
    ['closed escaped apiKey', 'upstream returned {"' + escApiKey + '":"' + secret + '"}'],
    ['escaped auth assignment', 'upstream ' + escAuth + ': ' + secret],
  ]) {
    const out = await run(text);
    assert.equal(out.status, 502, name);
    assert.equal(out.body.error.includes(secret), false, name + ' leaked');
    const ok = await run(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] }),
      true,
    );
    assert.equal(ok.status, 502, name + ' 200 OK');
    assert.equal(JSON.stringify(ok.body).includes(secret), false, name + ' 200 OK leaked');
  }

  const benign = await run('upstream returned caf\\u00e9 unavailable');
  assert.equal(benign.status, 502);
  assert.match(benign.body.error, /unavailable/);
  const benignOk = await run(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'upstream returned caf\\u00e9' } }],
    }),
    true,
  );
  assert.equal(benignOk.status, 200);
});
