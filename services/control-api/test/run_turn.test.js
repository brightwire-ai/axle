// Bounded agent turn (plan C21, PRD 5.6 (2)): the `run-turn` directive is validated on the way in.
// The gateway has no USD cap per run, so the bound is timeout + tool allowlist + budget model lane
// + spend read-back by correlation id; anything outside the caps is 400 before a directive exists.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DIRECTIVE_TYPES,
  MAX_SESSION_KEY,
  RUN_TURN_AGENT_CHAIN,
  RUN_TURN_DEFAULTS,
  runTurnAgentChainEnabled,
  runTurnLimits,
  runTurnModel,
  TICKET_RUN_TURN_RULES,
  validateChatTurnParams,
  validateDirectiveInput,
  validateRunTurnParams,
  validateRunTurnSessionKey,
} from '../src/directives.js';
import { stampTurnActor } from '../src/spoke-broker-identity-contract.js';
import { TURN_DEFAULTS } from '../src/sweep.js';

const LIMITS = {
  maxTimeoutSeconds: 600,
  minTimeoutSeconds: 30,
  toolsAllow: [
    'planka_get_card',
    'planka_create_comment',
    'planka_move_card',
    'planka_list_comments',
  ],
  models: ['litellm/default'],
};
const BASE = {
  agent: 'owner-persona',
  cardId: 'c1',
  boardId: 'b1',
  rule: 'NO_REPORT',
  message: 'Recover card C01: no report for 7h.\nbw_correlation_id: sweep:canary:c1:1700000000000',
  timeoutSeconds: 300,
  tools: ['planka_create_comment', 'planka_get_card', 'planka_get_card'],
  model: 'litellm/default',
  correlationId: 'sweep:canary:c1:1700000000000',
};
const is400 = (re) => (e) => e.status === 400 && re.test(e.message);

test('run-turn is a directive type and its defaults are a budget lane with a hard timeout cap', () => {
  assert.ok(DIRECTIVE_TYPES.includes('run-turn'));
  assert.equal(RUN_TURN_DEFAULTS.maxTimeoutSeconds, 600);
  assert.deepEqual(RUN_TURN_DEFAULTS.models, ['litellm/default']);
  assert.ok(
    RUN_TURN_DEFAULTS.toolsAllow.every((t) => /^planka_/.test(t)),
    'default tools are the board tools only',
  );
  assert.ok(
    !RUN_TURN_DEFAULTS.toolsAllow.includes('planka_delete_card'),
    'destructive tool never in the default allowlist',
  );
});

test('validateRunTurnParams: a well-formed turn is normalised (tools unique and sorted, integer timeout)', () => {
  const p = validateRunTurnParams(BASE, {
    limits: LIMITS,
    knownAgents: ['owner-persona', 'coding-agent'],
  });
  assert.equal(p.agent, 'owner-persona');
  assert.deepEqual(p.tools, ['planka_create_comment', 'planka_get_card']);
  assert.equal(p.timeoutSeconds, 300);
  assert.equal(p.model, 'litellm/default');
  assert.equal(p.correlationId, BASE.correlationId);
  assert.equal(p.sessionKey, 'agent:owner-persona:card:c1');
  assert.equal(
    validateRunTurnParams({ ...BASE, timeoutSeconds: '120' }, { limits: LIMITS }).timeoutSeconds,
    120,
    'numeric strings are accepted as integers',
  );
});

test('validateRunTurnParams: unknown agent, bad agent id and missing card are 400', () => {
  assert.throws(
    () =>
      validateRunTurnParams(
        { ...BASE, agent: 'ghost' },
        { limits: LIMITS, knownAgents: ['owner-persona'] },
      ),
    is400(/agent ghost is not on the board/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, agent: 'Bad Agent!' }, { limits: LIMITS }),
    is400(/agent/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, agent: '' }, { limits: LIMITS }),
    is400(/agent/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, cardId: '' }, { limits: LIMITS }),
    is400(/cardId/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, rule: 'YOLO' }, { limits: LIMITS }),
    is400(/rule/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, message: '' }, { limits: LIMITS }),
    is400(/message/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, message: 'x'.repeat(8001) }, { limits: LIMITS }),
    is400(/message/),
  );
  assert.throws(
    () =>
      validateRunTurnParams({ ...BASE, correlationId: 'not a correlation id' }, { limits: LIMITS }),
    is400(/correlationId/),
  );
});

test('validateRunTurnParams: timeout over the cap or under the floor, tools outside the allowlist, model outside the lane are 400', () => {
  assert.throws(
    () => validateRunTurnParams({ ...BASE, timeoutSeconds: 601 }, { limits: LIMITS }),
    is400(/timeoutSeconds.*600/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, timeoutSeconds: 10 }, { limits: LIMITS }),
    is400(/timeoutSeconds/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, timeoutSeconds: 1.5 }, { limits: LIMITS }),
    is400(/timeoutSeconds/),
  );
  assert.throws(
    () =>
      validateRunTurnParams({ ...BASE, tools: ['planka_get_card', 'exec'] }, { limits: LIMITS }),
    is400(/tools.*exec/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, tools: ['planka_delete_card'] }, { limits: LIMITS }),
    is400(/tools/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, tools: 'planka_get_card' }, { limits: LIMITS }),
    is400(/tools/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, model: 'anthropic/claude-opus-4' }, { limits: LIMITS }),
    is400(/model.*litellm\/default/),
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, model: '' }, { limits: LIMITS }),
    is400(/model/),
  );
});

test('validateDirectiveInput applies the run-turn caps; other types are untouched', () => {
  const ok = validateDirectiveInput(
    { type: 'run-turn', reason: 'sweep NO_REPORT on C01', ticket: 'c1', params: BASE },
    { runTurn: { limits: LIMITS } },
  );
  assert.equal(ok.type, 'run-turn');
  assert.deepEqual(ok.params.tools, ['planka_create_comment', 'planka_get_card']);
  assert.throws(
    () =>
      validateDirectiveInput(
        { type: 'run-turn', reason: 'sweep', params: { ...BASE, tools: ['exec'] } },
        { runTurn: { limits: LIMITS } },
      ),
    is400(/tools/),
  );
  assert.throws(
    () =>
      validateDirectiveInput({
        type: 'run-turn',
        reason: 'sweep',
        params: { ...BASE, timeoutSeconds: 9999 },
      }),
    is400(/timeoutSeconds/),
    'defaults apply when no limits are passed',
  );
  assert.equal(
    validateDirectiveInput({ type: 'run-diagnostic', reason: 'probe', params: { anything: true } })
      .params.anything,
    true,
  );
});

// Tickets plan TK02 / PRD A.2: the resume turn is a run-turn with a TICKET_* rule, a ticket
// correlation and an optional sessionKey naming the parked session in the persona's own namespace.
const TICKET = {
  ...BASE,
  rule: 'TICKET_RESOLVED',
  correlationId: 'ticket:t_8f3a:resume:ev-0001',
  message:
    '## TICKET t_8f3a resolved\nVerify against your desired outcome.\nbw_correlation_id: ticket:t_8f3a:resume:ev-0001',
};

test('TK02: TICKET_RESOLVED and TICKET_QUESTION are accepted with a ticket correlation; default session stays the card session', () => {
  assert.deepEqual([...TICKET_RUN_TURN_RULES], ['TICKET_RESOLVED', 'TICKET_QUESTION']);
  const p = validateRunTurnParams(TICKET, { limits: LIMITS });
  assert.equal(p.rule, 'TICKET_RESOLVED');
  assert.equal(p.correlationId, 'ticket:t_8f3a:resume:ev-0001');
  assert.equal(p.sessionKey, 'agent:owner-persona:card:c1', 'no override: the card session');
  assert.equal(
    validateRunTurnParams({ ...TICKET, rule: 'TICKET_QUESTION' }, { limits: LIMITS }).rule,
    'TICKET_QUESTION',
  );
  assert.equal(
    validateRunTurnParams({ ...TICKET, correlationId: 'ticket:t_8f3a:resume' }, { limits: LIMITS })
      .correlationId,
    'ticket:t_8f3a:resume',
    'the event suffix is optional (PRD A.2)',
  );
  assert.equal(
    validateRunTurnParams({ ...TICKET, sessionKey: '' }, { limits: LIMITS }).sessionKey,
    'agent:owner-persona:card:c1',
    'empty string is no override',
  );
  assert.equal(
    validateRunTurnParams({ ...TICKET, sessionKey: null }, { limits: LIMITS }).sessionKey,
    'agent:owner-persona:card:c1',
    'null is no override',
  );
});

test('TK02: rule and correlation kinds cannot be mixed', () => {
  assert.throws(
    () =>
      validateRunTurnParams({ ...TICKET, correlationId: BASE.correlationId }, { limits: LIMITS }),
    is400(/ticket:<id>:resume/),
    'ticket rule with a sweep correlation',
  );
  assert.throws(
    () =>
      validateRunTurnParams({ ...BASE, correlationId: TICKET.correlationId }, { limits: LIMITS }),
    is400(/sweep:<slug>/),
    'sweep rule with a ticket correlation',
  );
  for (const bad of [
    'ticket:t1',
    'ticket:t1:close:ev1',
    'ticket::resume',
    'ticket:t1:resume:',
    'ticket:t 1:resume',
    'ticket:t1:resume:ev1:extra',
  ]) {
    assert.throws(
      () => validateRunTurnParams({ ...TICKET, correlationId: bad }, { limits: LIMITS }),
      is400(/correlationId/),
      bad,
    );
  }
  assert.throws(
    () => validateRunTurnParams({ ...TICKET, rule: 'TICKET_ANYTHING' }, { limits: LIMITS }),
    is400(/rule/),
  );
});

test('TK02: a sessionKey override in the persona namespace is kept as given', () => {
  for (const sk of [
    'agent:owner-persona:card:parked-42',
    'agent:owner-persona:main',
    'agent:owner-persona:mattermost:channel:abc123def',
    'agent:owner-persona:telegram:group:-1001234:topic:7',
    'agent:owner-persona:msteams:user@example.com',
  ]) {
    assert.equal(
      validateRunTurnParams({ ...TICKET, sessionKey: sk }, { limits: LIMITS }).sessionKey,
      sk,
      sk,
    );
  }
  assert.equal(
    validateRunTurnParams(
      { ...TICKET, sessionKey: '  agent:owner-persona:main  ' },
      { limits: LIMITS },
    ).sessionKey,
    'agent:owner-persona:main',
    'trimmed',
  );
});

test('TK02: a sessionKey outside the persona namespace or of the wrong shape is 400', () => {
  const bad400 = (sk, re, why) =>
    assert.throws(
      () => validateRunTurnParams({ ...TICKET, sessionKey: sk }, { limits: LIMITS }),
      is400(re),
      why,
    );
  bad400(
    'agent:other-persona:card:c1',
    /belongs to persona other-persona, not params.agent owner-persona/,
    'another persona',
  );
  bad400('agent:main:main', /belongs to persona main/, 'the hub main persona');
  bad400(
    'agent:owner-persona-x:main',
    /belongs to persona owner-persona-x/,
    'a persona id that only shares a prefix',
  );
  bad400('agent:owner-persona', /sessionKey must look like/, 'no rest segment');
  bad400('agent:owner-persona:', /sessionKey must look like/, 'empty rest');
  bad400('agent:owner-persona::main', /sessionKey must look like/, 'empty segment');
  bad400('agent:owner-persona:main:', /sessionKey must look like/, 'trailing colon');
  bad400('Agent:owner-persona:main', /sessionKey must look like/, 'prefix is case-sensitive');
  bad400('agent:Owner-Persona:main', /sessionKey must look like/, 'persona ids are lowercase');
  bad400('owner-persona:main', /sessionKey must look like/, 'no agent: prefix');
  bad400('global', /sessionKey must look like/, 'the global session');
  bad400('agent:owner-persona:../../etc/passwd', /sessionKey must look like/, 'slashes');
  bad400('agent:owner-persona:main extra', /sessionKey must look like/, 'whitespace inside');
  bad400(
    'agent:owner-persona:main\nagent:other-persona:main',
    /sessionKey must look like/,
    'newline',
  );
  bad400(
    `agent:owner-persona:${'a'.repeat(100)}:${'b'.repeat(100)}`,
    /max 200 chars/,
    'too long overall with valid segments',
  );
  bad400(
    `agent:owner-persona:${'a'.repeat(121)}`,
    /sessionKey must look like/,
    'one segment over 120 chars',
  );
  bad400(
    'agent:owner-persona:a:b:c:d:e:f:g:h:i',
    /sessionKey must look like/,
    'more than eight segments',
  );
  assert.equal(MAX_SESSION_KEY, 200);
  bad400(42, /sessionKey must be a string/, 'number');
  bad400(['agent:owner-persona:main'], /sessionKey must be a string/, 'array');
  bad400({ key: 'agent:owner-persona:main' }, /sessionKey must be a string/, 'object');
});

test('TK02: validateDirectiveInput carries the sessionKey override through; the helper is exported for reuse', () => {
  const sk = 'agent:owner-persona:mattermost:channel:abc123def';
  const d = validateDirectiveInput(
    {
      type: 'run-turn',
      reason: 'ticket t_8f3a resolved: resume the parked session',
      ticket: 't_8f3a',
      params: { ...TICKET, sessionKey: sk },
    },
    { runTurn: { limits: LIMITS, knownAgents: ['owner-persona'] } },
  );
  assert.equal(d.params.sessionKey, sk);
  assert.equal(d.params.rule, 'TICKET_RESOLVED');
  assert.equal(d.ticket, 't_8f3a');
  assert.throws(
    () =>
      validateDirectiveInput(
        {
          type: 'run-turn',
          reason: 'ticket t_8f3a resolved: resume the parked session',
          params: { ...TICKET, sessionKey: 'agent:coding-agent:main' },
        },
        { runTurn: { limits: LIMITS, knownAgents: ['owner-persona', 'coding-agent'] } },
      ),
    is400(/belongs to persona coding-agent/),
    'a known persona on the board is still not the target persona',
  );
  assert.equal(
    validateRunTurnSessionKey('agent:reviewer:card:H42', 'reviewer'),
    'agent:reviewer:card:H42',
  );
});

test('runTurnLimits: environment overrides never widen past the hard ceiling', () => {
  const d = runTurnLimits({});
  assert.equal(d.maxTimeoutSeconds, 600);
  const e = runTurnLimits({
    RUN_TURN_MAX_TIMEOUT_SECONDS: '300',
    RUN_TURN_TOOLS_ALLOW: 'planka_get_card, planka_create_comment',
    RUN_TURN_MODELS: 'litellm/default,litellm/mini',
  });
  assert.equal(e.maxTimeoutSeconds, 300);
  assert.deepEqual(e.toolsAllow, ['planka_get_card', 'planka_create_comment']);
  assert.deepEqual(e.models, ['litellm/default', 'litellm/mini']);
  assert.equal(
    runTurnLimits({ RUN_TURN_MAX_TIMEOUT_SECONDS: '99999' }).maxTimeoutSeconds,
    3600,
    'ceiling is one hour',
  );
  assert.throws(() => runTurnLimits({ RUN_TURN_TOOLS_ALLOW: 'planka_delete_card' }), /destructive/);
  for (const peer of ['sessions_send', 'sessions_spawn']) {
    assert.throws(
      () => runTurnLimits({ RUN_TURN_TOOLS_ALLOW: peer }),
      /never runs in a bounded turn/,
      `${peer} is delegation, never a turn tool`,
    );
  }
});

// A hub-started conversation turn (rule CONVERSATION) runs on the target persona's own gateway,
// where the persona's pack tool allowlist is the bound (the spoke sidecar scopes it in
// services/sidecar/src/handlers.js). RUN_TURN_DEFAULTS.toolsAllow is therefore not that turn's
// ceiling: pack tools the board turns refuse are kept. Destructive and peer/delegation tools stay
// refused for every rule.
test('a hub-started conversation turn is not ceilinged by the Planka run-turn defaults; destructive and peer tools stay 400', () => {
  const conversation = {
    ...BASE,
    rule: 'CONVERSATION',
    correlationId: 'conversation:brief-1',
    tools: ['planka_get_card', 'control_api_request', 'planka-quinton-quality/*'],
  };
  const p = validateRunTurnParams(conversation, { limits: LIMITS });
  assert.equal(p.rule, 'CONVERSATION');
  assert.deepEqual(
    p.tools,
    ['control_api_request', 'planka-quinton-quality/*', 'planka_get_card'],
    'pack tools a board turn would refuse are kept on a conversation turn',
  );
  assert.ok(
    !RUN_TURN_DEFAULTS.toolsAllow.includes('control_api_request'),
    'control_api_request is not one of the Planka defaults',
  );
  // the same list on a board turn (sweep, fast path, ticket, kickback) is still outside the allowlist
  assert.throws(
    () => validateRunTurnParams({ ...BASE, tools: conversation.tools }, { limits: LIMITS }),
    is400(/outside the allowlist/),
  );
  // destructive and peer/delegation tools never run in a bounded turn, either kind of turn
  for (const bad of [
    'planka_delete_card',
    'destroy_workspace',
    'sessions_send',
    'sessions_spawn',
  ]) {
    assert.throws(
      () => validateRunTurnParams({ ...conversation, tools: [bad] }, { limits: LIMITS }),
      is400(/never run in a bounded turn/),
      bad,
    );
    assert.throws(
      () => validateRunTurnParams({ ...BASE, tools: [bad] }, { limits: LIMITS }),
      is400(/never run in a bounded turn/),
      bad,
    );
  }
});

// Chat mode carries no tool allowlist in the directive: the turn is the persona's own channel turn
// on the spoke gateway, where the persona's pack policy is the bound, and the bot username arrives
// already resolved from gateway.channels.mattermost.hubAgent.personaBots (the spoke never re-derives it).
test('chat-turn params carry the personaBots-resolved bot username and no tool allowlist; the spoke pack policy is the bound', () => {
  const kept = validateChatTurnParams(
    {
      persona: 'billing-bot',
      agent: 'billing',
      message: 'Put the photo in the dev site.',
      attribution: '[assistant] [hub admin casey@brightwire.ai]',
      correlationId: 'conversation:brief-1',
    },
    { allowHubAgentStamp: true },
  );
  assert.equal(
    kept.persona,
    'billing-bot',
    'the bot username personaBots mapped, not the persona id',
  );
  assert.equal(kept.agent, 'billing', 'the spoke persona id travels for the spoke-side pack read');
  assert.equal(
    'tools' in kept,
    false,
    'no tool allowlist travels in a chat-turn; the pack policy on the spoke is the bound',
  );
});

test('runTurnModel: card turns use the persona chain unless the flag or an explicit pin says otherwise', () => {
  assert.equal(runTurnAgentChainEnabled({}), true);
  assert.equal(runTurnModel({}), 'agent');
  assert.deepEqual(runTurnLimits({}).models, [...RUN_TURN_AGENT_CHAIN]);
  assert.deepEqual(
    [...RUN_TURN_AGENT_CHAIN],
    ['agent', 'xai/grok-4.7', 'openai/gpt-5.6-sol', 'litellm/default'],
  );
  assert.equal(
    TURN_DEFAULTS.model,
    runTurnModel({}),
    'the sweep/fast-path default is the issued model',
  );
  assert.ok(
    !RUN_TURN_DEFAULTS.models.includes('litellm/budget'),
    'no gateway or proxy serves a budget model',
  );
  assert.equal(runTurnModel({ RUN_TURN_AGENT_CHAIN: '0' }), 'litellm/default');
  assert.equal(runTurnAgentChainEnabled({ RUN_TURN_AGENT_CHAIN: 'false' }), false);
  assert.deepEqual(runTurnLimits({ RUN_TURN_AGENT_CHAIN: 'off' }).models, ['litellm/default']);
  assert.equal(runTurnModel({ RUN_TURN_AGENT_CHAIN: 'no' }), 'litellm/default');
  assert.equal(
    runTurnModel({ RUN_TURN_MODEL: 'litellm/default' }),
    'litellm/default',
    'explicit pin stays on the proxy',
  );
  assert.equal(runTurnModel({ RUN_TURN_MODEL: 'xai/grok-4.7' }), 'xai/grok-4.7');
  assert.equal(runTurnModel({ RUN_TURN_MODEL: 'openai/gpt-5.6-sol' }), 'openai/gpt-5.6-sol');
  assert.equal(validateRunTurnParams({ ...BASE, model: 'agent' }).model, 'agent');
  assert.equal(validateRunTurnParams({ ...BASE, model: 'xai/grok-4.7' }).model, 'xai/grok-4.7');
  assert.equal(
    validateRunTurnParams({ ...BASE, model: 'openai/gpt-5.6-sol' }).model,
    'openai/gpt-5.6-sol',
  );
  assert.equal(
    runTurnModel({ RUN_TURN_MODELS: 'litellm/gemini-2.5-flash,litellm/default' }),
    'litellm/gemini-2.5-flash',
    'RUN_TURN_MODELS still wins',
  );
  assert.equal(
    runTurnModel({
      RUN_TURN_MODEL: 'litellm/default',
      RUN_TURN_MODELS: 'litellm/gemini-2.5-flash,litellm/default',
    }),
    'litellm/default',
  );
  assert.throws(
    () => runTurnModel({ RUN_TURN_MODEL: 'litellm/claude-opus-5-max' }),
    /not one of the budget lane models/,
  );
  assert.throws(
    () => validateRunTurnParams({ ...BASE, model: 'anthropic/claude-opus-4' }),
    is400(/model/),
  );
});

test('validateRunTurnParams keeps a hub agent stamp only on a conversation turn that opts in', () => {
  const stamp = stampTurnActor({
    spoke: 'tenant-d',
    hubAgent: 'carlos',
    person: 'Casey',
  }).value;
  assert.throws(
    () => validateRunTurnParams({ ...BASE, hubAgent: stamp }, { limits: LIMITS }),
    is400(/spoke hub conversation/),
  );
  const conversation = {
    ...BASE,
    rule: 'CONVERSATION',
    correlationId: 'conversation:brief-1',
    hubAgent: stamp,
  };
  assert.throws(
    () => validateRunTurnParams(conversation, { limits: LIMITS }),
    is400(/spoke hub conversation/),
  );
  const kept = validateRunTurnParams(conversation, { limits: LIMITS, allowHubAgentStamp: true });
  assert.equal(kept.hubAgent.audit, 'Hub agent (Carlos) for Casey');
  assert.equal(kept.hubAgent.actor, 'hub-agent');
});

test('validateChatTurnParams keeps a hub agent stamp only when the spoke conversation opts in', () => {
  const stamp = stampTurnActor({
    spoke: 'tenant-d',
    hubAgent: 'carlos',
    person: 'Casey',
  }).value;
  const params = {
    persona: 'billing-bot',
    agent: 'billing',
    message: 'Put the photo in the dev site.',
    attribution: stamp.audit,
    correlationId: 'conversation:brief-1',
    hubAgent: stamp,
  };
  assert.throws(() => validateChatTurnParams(params), is400(/spoke hub conversation/));
  assert.throws(
    () =>
      validateDirectiveInput({
        type: 'chat-turn',
        reason: 'hub conversation',
        ticket: 'brief-1',
        params,
      }),
    is400(/spoke hub conversation/),
  );
  const kept = validateChatTurnParams(params, { allowHubAgentStamp: true });
  assert.equal(kept.hubAgent.audit, 'Hub agent (Carlos) for Casey');
  assert.equal(kept.agent, 'billing');
  assert.equal(kept.persona, 'billing-bot');
});
