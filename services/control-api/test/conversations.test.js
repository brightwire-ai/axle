// Hub-admin MCP conversations (HC1–HC4): one known hub or spoke persona, a Mattermost
// thread authored as the Hub Admin Assistant on the hub, and the reply in that thread.
// A hub persona with a configured hub account posts as that account. A persona with
// no hub account, including a spoke persona, is an attributed assistant relay.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireHumanRoute } from '../src/app.js';
import { MattermostNotifier } from '../src/chat.js';
import {
  ASSISTANT_MARKER,
  Conversations,
  chatEnabledFromSpokeValues,
  chatSpokeLoader,
  chatTurnLinks,
  hubNoticeMessage,
  hubNoticeTargetFromSpokeValues,
  hubNoticeTargetLoader,
  mentionTurnMessage,
  noticeLine,
  personaBotsFromSpokeValues,
  personaRelayMessage,
  personasFromHubValues,
  spokeIdentityLoader,
  spokePersonaLoader,
} from '../src/conversations.js';
import { Directives } from '../src/directives.js';
import { declareIdentity } from '../src/spoke-broker-identity-contract.js';
import { FakeAudit, FakeGitHub, FakePool, MemPool } from './fakes.js';

const USER_TOKEN = 'mm-user-token-casey-0123456789';
const ASSISTANT_TOKEN = 'mm-assistant-token-0123456789';
const BOT_TOKEN = 'mm-persona-bot-token-0123456789';
const NOTICE_TOKEN = 'mm-platform-bot-token-0123456789';
const USER_ID = 'user-casey';
const ASSISTANT_ID = 'user-assistant';
const BOT_ID = 'bot-reliability';
const NOTICE_ID = 'bot-platform';
const CHANNEL_ID = 'chan-town';

const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'Casey@Example.test',
  subject: 'sub-casey',
  client: 'cursor',
  scopes: [],
};

function httpResult(status, body) {
  const raw = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => raw,
    json: async () => body,
  };
}

function readyIdentity(slug) {
  const declared = declareIdentity(slug);
  if (!declared.ok) throw new Error(declared.detail);
  return { ...declared.value, state: 'ready', killSwitch: false };
}

function setup({
  failBot = false,
  authorAsAdmin = false,
  postedAsAssistant = false,
  throwWithToken = false,
  spokePersonas = async () => ['billing'],
  assistantToken = ASSISTANT_TOKEN,
  personaAccounts,
  notMember = false,
  joinFails = false,
  chatSpokes = null,
  mattermostUsernames = null,
  hubNoticeTarget = null,
  spokeIdentities,
} = {}) {
  const pool = new MemPool();
  const directivePool = new FakePool();
  const audit = new FakeAudit();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const auth = init.headers?.authorization || '';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method, auth, body });
    if (throwWithToken) throw new Error(`socket hang up ${auth.replace(/^Bearer\s+/i, '')}`);
    if (init.method === 'GET' && url.endsWith('/api/v4/users/me')) {
      if (auth.includes(ASSISTANT_TOKEN))
        return httpResult(200, { id: ASSISTANT_ID, username: 'hub-admin-assistant' });
      if (auth.includes(BOT_TOKEN))
        return httpResult(200, {
          id: authorAsAdmin ? ASSISTANT_ID : BOT_ID,
          username: 'carlos-admin',
        });
      return httpResult(401, { message: 'unauthorized' });
    }
    if (init.method === 'GET' && url.includes('/channels/name/'))
      return httpResult(200, { id: CHANNEL_ID });
    if (init.method === 'GET' && /\/channels\/[^/]+\/members\/[^/]+$/.test(url)) {
      if (notMember) return httpResult(404, { message: 'not a member' });
      return httpResult(200, { user_id: BOT_ID, channel_id: CHANNEL_ID });
    }
    if (init.method === 'POST' && /\/channels\/[^/]+\/members$/.test(url)) {
      if (joinFails) return httpResult(403, { message: 'cannot join' });
      return httpResult(201, { user_id: body.user_id, channel_id: CHANNEL_ID });
    }
    if (init.method === 'POST' && url.endsWith('/api/v4/posts')) {
      if (failBot && auth.includes(BOT_TOKEN)) return httpResult(403, { message: 'cannot post' });
      let userId = 'stranger';
      if (auth.includes(ASSISTANT_TOKEN)) userId = ASSISTANT_ID;
      else if (auth.includes(USER_TOKEN)) userId = USER_ID;
      else if (auth.includes(BOT_TOKEN)) userId = postedAsAssistant ? ASSISTANT_ID : BOT_ID;
      else if (auth.includes(NOTICE_TOKEN)) userId = NOTICE_ID;
      return httpResult(200, {
        id: `post-${calls.length}`,
        user_id: userId,
        channel_id: body.channel_id,
        root_id: body.root_id || '',
        message: body.message,
      });
    }
    if (init.method === 'DELETE') return httpResult(200, {});
    return httpResult(500, { message: 'unexpected' });
  };
  const directives = new Directives({
    pool: directivePool,
    kube: null,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const notifier = new MattermostNotifier({
    url: 'https://chat.example.test',
    token: NOTICE_TOKEN,
    team: 'brightwire',
    channel: 'town-square',
    fetchImpl,
  });
  const conversations = new Conversations({
    pool,
    audit,
    directives,
    hubSlug: 'hub',
    chat: { url: 'https://chat.example.test', team: 'brightwire', channel: 'town-square' },
    assistantToken,
    personaAccounts:
      personaAccounts === undefined
        ? [{ persona: 'reliability', token: BOT_TOKEN }]
        : personaAccounts,
    fetchImpl,
    notifier,
    spokePersonas,
    chatSpokes,
    mattermostUsernames,
    hubNoticeTarget,
    spokeIdentities:
      spokeIdentities === undefined ? async (slug) => readyIdentity(slug) : spokeIdentities,
  });
  directives.onComplete = (directive) => conversations.onDirectiveComplete(directive);
  return { pool, directivePool, audit, calls, directives, conversations };
}

async function seed(conversations, pool) {
  await pool.query(`INSERT INTO tokens (persona, kind, slug, revoked_at) VALUES ($1,$2,$3,$4)`, [
    'reliability',
    'hub-agent',
    'hub',
    null,
  ]);
  await conversations.connectChat('sub-casey', { token: USER_TOKEN, userId: USER_ID });
  await conversations.savePersonaBot('reliability', { token: BOT_TOKEN, userId: BOT_ID });
}

function postsAs(calls, token) {
  return calls.filter(
    (c) => c.method === 'POST' && c.url.endsWith('/api/v4/posts') && c.auth.includes(token),
  );
}

test('a hub-admin caller refuses an unknown persona and a missing message, and does not issue run-turn', async () => {
  const { conversations, directivePool, calls, pool } = setup();
  await pool.query(`INSERT INTO tokens (persona, kind, slug, revoked_at) VALUES ($1,$2,$3,$4)`, [
    'reliability',
    'hub-agent',
    'hub',
    null,
  ]);
  await assert.rejects(
    () => conversations.assign(admin, { persona: 'ghost', message: 'Ship the migration.' }),
    (e) => e.status === 400 && e.details.code === 'unknown_persona',
  );
  await assert.rejects(
    () => conversations.assign(admin, { persona: 'reliability', message: '   ' }),
    (e) => e.status === 400 && e.details.code === 'missing_message',
  );
  await assert.rejects(
    () => conversations.assign(admin, { persona: 'reliability' }),
    (e) => e.status === 400 && e.details.code === 'missing_message',
  );
  assert.equal(directivePool.directives.length, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
});

test('a missing assistant credential fails closed and does not post as the hub admin', async () => {
  const { conversations, directivePool, calls, pool } = setup({ assistantToken: '' });
  await seed(conversations, pool);
  await assert.rejects(
    () => conversations.assign(admin, { persona: 'reliability', message: 'Ship the migration.' }),
    (e) =>
      e.status === 403 &&
      e.details.code === 'assistant_credential_missing' &&
      /HUB_MATTERMOST_ASSISTANT_TOKEN/.test(e.message) &&
      /nothing was modified/.test(e.message),
  );
  assert.equal(directivePool.directives.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(
    calls.some((c) => String(c.auth || '').includes(USER_TOKEN)),
    false,
  );
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
});

test('the conversation row stores the person, client, persona, session key, correlation id and thread id', async () => {
  const { conversations, pool, directivePool, audit, calls, directives } = setup();
  await seed(conversations, pool);
  const view = await conversations.assign(admin, {
    persona: 'reliability',
    message: 'Ship the migration.',
  });
  const row = (
    await pool.query(
      'SELECT id, person, client, persona, session_key, correlation_id, thread_id, directive_id, gateway FROM conversations',
    )
  ).rows[0];
  assert.equal(row.person, 'casey@example.test');
  assert.equal(row.client, 'cursor');
  assert.equal(row.persona, 'reliability');
  assert.equal(row.gateway, 'hub');
  assert.equal(row.session_key, `agent:reliability:conversation:${row.id}`);
  assert.equal(row.correlation_id, `conversation:${row.id}`);
  assert.ok(row.thread_id);
  assert.equal(view.conversationId, row.id);
  assert.equal(view.threadId, row.thread_id);
  assert.equal(view.sessionKey, row.session_key);
  assert.equal(view.correlationId, row.correlation_id);
  assert.equal(JSON.stringify(view).includes(USER_TOKEN), false);
  assert.equal(JSON.stringify(audit.events).includes(USER_TOKEN), false);
  assert.equal(JSON.stringify(audit.events).includes(BOT_TOKEN), false);

  const opened = audit.events.find((e) => e.event === 'conversation.opened');
  assert.equal(opened.data.person, 'casey@example.test');
  assert.equal(opened.data.client, 'cursor');
  assert.equal(opened.data.persona, 'reliability');
  assert.equal(opened.data.conversationId, row.id);
  assert.equal(opened.data.threadId, row.thread_id);

  const directive = directivePool.directives[0];
  assert.equal(directive.type, 'run-turn');
  assert.equal(directive.slug, 'hub');
  assert.equal(directive.requester, 'human:Casey@Example.test via cursor');
  assert.equal(directive.params.rule, 'CONVERSATION');
  assert.equal(directive.params.sessionKey, row.session_key);
  assert.equal(directive.params.correlationId, row.correlation_id);
  assert.equal(directive.params.agent, 'reliability');
  assert.equal(row.directive_id, directive.id);

  const brief = postsAs(calls, ASSISTANT_TOKEN);
  assert.equal(brief.length, 1);
  assert.equal(brief[0].body.root_id, undefined);
  assert.equal(brief[0].body.message, `${ASSISTANT_MARKER} Ship the migration.`);
  assert.equal(brief[0].body.message.includes('From the Hub Admin Assistant'), false);
  assert.equal(directive.params.message.includes('From the Hub Admin Assistant'), false);
  assert.equal(postsAs(calls, USER_TOKEN).length, 0);
  assert.equal(postsAs(calls, BOT_TOKEN).length, 0);
  assert.equal(
    calls.some((c) => String(c.auth || '').includes(USER_TOKEN)),
    false,
  );
  const stored = (
    await pool.query('SELECT person_user_id FROM conversations WHERE id = $1', [row.id])
  ).rows[0];
  assert.equal(stored.person_user_id, ASSISTANT_ID);

  const done = await directives.complete(
    'hub',
    directive.id,
    { status: 'done', result: { reply: 'On it.' } },
    { kind: 'tenant', slug: 'hub' },
  );
  assert.equal(done.status, 'done');
  const after = (
    await pool.query(
      'SELECT reply, reply_post_id, reply_error, thread_id FROM conversations WHERE id = $1',
      [row.id],
    )
  ).rows[0];
  assert.equal(after.reply, 'On it.');
  assert.ok(after.reply_post_id);
  assert.equal(after.reply_error, null);
  const reply = postsAs(calls, BOT_TOKEN);
  assert.equal(reply.length, 1);
  assert.equal(reply[0].body.root_id, after.thread_id);
  assert.equal(reply[0].body.message, 'On it.');
  const memberCheck = calls.filter(
    (c) => c.method === 'GET' && /\/members\//.test(c.url) && c.auth.includes(BOT_TOKEN),
  );
  assert.equal(memberCheck.length, 1);
  assert.ok(calls.indexOf(memberCheck[0]) < calls.indexOf(reply[0]));
  assert.equal(reply[0].auth.includes(USER_TOKEN), false);
  assert.equal(
    postsAs(calls, ASSISTANT_TOKEN).every((p) => p.body.message !== 'On it.'),
    true,
  );
  assert.equal(postsAs(calls, USER_TOKEN).length, 0);
  assert.equal(JSON.stringify(audit.events).includes(USER_TOKEN), false);
  assert.equal(JSON.stringify(audit.events).includes(ASSISTANT_TOKEN), false);
  assert.equal(JSON.stringify(audit.events).includes(BOT_TOKEN), false);
});

test('a timed-out conversation turn posts the existing timeout error and refuses a late result', async () => {
  const { conversations, directives, directivePool, calls, pool } = setup();
  await seed(conversations, pool);
  await conversations.assign(admin, {
    persona: 'reliability',
    message: 'Ship the migration.',
  });
  const directive = directivePool.directives[0];
  directive.dispatchedAt = new Date(Date.now() - 901_000);

  assert.equal(await directives.sweep(), 1);
  const replies = postsAs(calls, BOT_TOKEN);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].body.message, 'no result within timeout');
  await assert.rejects(
    directives.complete(
      'hub',
      directive.id,
      { status: 'done', result: { reply: 'Too late.' } },
      { kind: 'tenant', slug: 'hub' },
    ),
    (e) => e.status === 409,
  );
  assert.equal(postsAs(calls, BOT_TOKEN).length, 1);
});

test('a sweep or hub-agent run-turn creates no conversation row and opens no thread', async () => {
  const { conversations, directives, pool, calls } = setup();
  await seed(conversations, pool);
  const sweep = await directives.create(
    'hub',
    {
      type: 'run-turn',
      reason: 'sweep NO_REPORT on C01',
      ticket: 'c1',
      params: {
        agent: 'reliability',
        rule: 'NO_REPORT',
        message: 'wake the card',
        correlationId: 'sweep:hub:c1:1',
      },
    },
    { requester: 'control-api' },
  );
  await directives.complete(
    'hub',
    sweep.id,
    { status: 'done', result: { reply: 'sweep reply' } },
    { kind: 'tenant', slug: 'hub' },
  );
  const agent = await directives.create(
    'hub',
    {
      type: 'run-turn',
      reason: 'hub agent wakes the persona',
      ticket: 'c2',
      params: {
        agent: 'reliability',
        rule: 'NO_REPORT',
        message: 'check the deploy',
        correlationId: 'sweep:hub:c2:2',
      },
    },
    { kind: 'hub-agent', persona: 'reliability', slug: 'hub' },
  );
  await directives.complete(
    'hub',
    agent.id,
    { status: 'done', result: { reply: 'agent reply' } },
    { kind: 'tenant', slug: 'hub' },
  );
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
  assert.equal(calls.length, 0);
  await assert.rejects(
    () =>
      conversations.assign(
        { kind: 'hub-agent', persona: 'reliability', slug: 'hub' },
        { persona: 'reliability', message: 'Ship the migration.' },
      ),
    (e) => e.details.code === 'not_hub_admin',
  );
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
});

test('a persona bot that cannot post stores the reply and does not post it as the hub admin', async () => {
  const { conversations, pool, directives, calls } = setup({ failBot: true });
  await seed(conversations, pool);
  await conversations.assign(admin, { persona: 'reliability', message: 'Ship the migration.' });
  const directiveId = (await pool.query('SELECT directive_id, thread_id FROM conversations'))
    .rows[0];
  await directives.complete(
    'hub',
    directiveId.directive_id,
    { status: 'done', result: { reply: 'On it.' } },
    { kind: 'tenant', slug: 'hub' },
  );
  const row = (await pool.query('SELECT reply, reply_post_id, reply_error FROM conversations'))
    .rows[0];
  assert.equal(row.reply, 'On it.');
  assert.equal(row.reply_post_id, null);
  assert.match(row.reply_error, /403/);
  assert.equal(
    postsAs(calls, USER_TOKEN).some((p) => p.body.message === 'On it.'),
    false,
  );
  assert.equal(
    postsAs(calls, ASSISTANT_TOKEN).some(
      (p) => p.body.message === 'On it.' || p.body.message.includes('**reliability**'),
    ),
    false,
  );
  const notice = postsAs(calls, NOTICE_TOKEN);
  assert.equal(notice.length, 1);
  assert.equal(notice[0].body.root_id, directiveId.thread_id);
  assert.equal(notice[0].body.message.includes('On it.'), false);
  assert.match(notice[0].body.message, /could not be posted/);
});

test('a persona reply authored as the Hub Admin Assistant is removed and stored on the row', async () => {
  const { conversations, pool, directives, calls } = setup({ postedAsAssistant: true });
  await seed(conversations, pool);
  await conversations.assign(admin, { persona: 'reliability', message: 'Ship the migration.' });
  const before = calls.length;
  await directives.complete(
    'hub',
    (await pool.query('SELECT directive_id FROM conversations')).rows[0].directive_id,
    { status: 'done', result: { reply: 'On it.' } },
    { kind: 'tenant', slug: 'hub' },
  );
  const row = (await pool.query('SELECT reply, reply_post_id, reply_error FROM conversations'))
    .rows[0];
  assert.equal(row.reply, 'On it.');
  assert.equal(row.reply_post_id, null);
  assert.match(row.reply_error, /not authored by the persona hub account/);
  const late = calls.slice(before);
  assert.equal(
    late.some(
      (c) => c.method === 'POST' && c.auth.includes(USER_TOKEN) && c.body?.message === 'On it.',
    ),
    false,
  );
  assert.equal(
    late.some(
      (c) =>
        c.method === 'POST' && c.auth.includes(ASSISTANT_TOKEN) && c.body?.message === 'On it.',
    ),
    false,
  );
  assert.equal(
    late.some((c) => c.method === 'DELETE' && c.auth.includes(BOT_TOKEN)),
    true,
  );
});

test('a Mattermost failure that echoes the credential does not return it, and does not issue run-turn', async () => {
  const { conversations, pool, directivePool } = setup({ throwWithToken: true });
  await seed(conversations, pool);
  await assert.rejects(
    () => conversations.assign(admin, { persona: 'reliability', message: 'Ship the migration.' }),
    (e) =>
      e.details.code === 'chat_post_failed' &&
      !e.message.includes(ASSISTANT_TOKEN) &&
      !e.message.includes(USER_TOKEN) &&
      e.message.includes('[REDACTED]'),
  );
  assert.equal(directivePool.directives.length, 0);
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
});

test('a hub admin names one spoke persona: the spoke gateway receives run-turn and the thread id is the hub thread', async () => {
  const { conversations, pool, directivePool, calls, directives, audit } = setup();
  await seed(conversations, pool);
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['canary']);
  await conversations.savePersonaBot('billing', { token: BOT_TOKEN, userId: BOT_ID });
  const view = await conversations.assign(admin, {
    persona: 'billing',
    slug: 'canary',
    message: 'Check the spoke invoice.',
  });
  const row = (
    await pool.query(
      'SELECT id, person, client, persona, gateway, slug, session_key, thread_id, directive_id FROM conversations',
    )
  ).rows[0];
  assert.equal(row.persona, 'billing');
  assert.equal(row.gateway, 'spoke');
  assert.equal(row.slug, 'canary');
  assert.equal(row.person, 'casey@example.test');
  assert.equal(row.client, 'cursor');
  assert.equal(row.session_key, `agent:billing:conversation:${row.id}`);
  assert.equal(view.threadId, row.thread_id);
  assert.equal(view.persona, 'billing');
  assert.equal(JSON.stringify(view).includes(USER_TOKEN), false);

  const directive = directivePool.directives[0];
  assert.equal(directive.slug, 'canary');
  assert.equal(directive.type, 'run-turn');
  assert.equal(directive.params.agent, 'billing');
  assert.equal(directive.params.rule, 'CONVERSATION');
  assert.equal(directive.params.sessionKey, row.session_key);
  assert.equal(directive.params.hubAgent.audit, 'Hub agent (Assistant) for Casey');
  assert.equal(directive.params.hubAgent.actor, 'hub-agent');
  assert.equal(directive.params.hubAgent.identity, 'hub-agent-canary');
  assert.equal(directive.reason, 'Hub agent (Assistant) for Casey');
  assert.equal(
    audit.events.find((e) => e.event === 'conversation.opened').data.hubAgentAudit,
    'Hub agent (Assistant) for Casey',
  );
  assert.equal(row.directive_id, directive.id);
  assert.equal(directivePool.directives.filter((d) => d.slug === 'hub').length, 0);

  const brief = postsAs(calls, ASSISTANT_TOKEN);
  assert.equal(brief.length, 1);
  assert.equal(brief[0].body.root_id, undefined);
  assert.equal(brief[0].body.message, `${ASSISTANT_MARKER} Check the spoke invoice.`);
  assert.equal(brief[0].body.message.includes('From the Hub Admin Assistant'), false);
  assert.equal(directive.params.message.includes('From the Hub Admin Assistant'), false);
  assert.equal(postsAs(calls, USER_TOKEN).length, 0);
  assert.equal(
    calls.some(
      (c) =>
        c.method === 'GET' && c.url.includes('/teams/name/brightwire/channels/name/town-square'),
    ),
    true,
  );

  const opened = audit.events.find((e) => e.event === 'conversation.opened');
  assert.equal(opened.slug, 'hub');
  assert.equal(opened.data.threadId, row.thread_id);
  assert.equal(opened.data.gateway, 'spoke');
  assert.equal(opened.data.slug, 'canary');
  assert.equal(JSON.stringify(audit.events).includes(USER_TOKEN), false);

  await directives.complete(
    'canary',
    directive.id,
    { status: 'done', result: { reply: 'Invoice checked.' } },
    { kind: 'tenant', slug: 'canary' },
  );
  assert.equal(postsAs(calls, BOT_TOKEN).length, 0);
  const relay = postsAs(calls, ASSISTANT_TOKEN).filter((p) => p.body.root_id === row.thread_id);
  assert.equal(relay.length, 1);
  assert.equal(
    relay[0].body.message,
    personaRelayMessage({
      persona: 'billing',
      gateway: 'spoke',
      slug: 'canary',
      hubSlug: 'hub',
      reply: 'Invoice checked.',
    }),
  );
  assert.equal(relay[0].body.message.includes(ASSISTANT_MARKER), false);
  assert.equal(postsAs(calls, USER_TOKEN).length, 0);
  assert.equal(postsAs(calls, NOTICE_TOKEN).length, 0);
  const stored = (
    await pool.query('SELECT reply, reply_post_id, reply_error FROM conversations WHERE id = $1', [
      row.id,
    ])
  ).rows[0];
  assert.equal(stored.reply, 'Invoice checked.');
  assert.ok(stored.reply_post_id);
  assert.equal(stored.reply_error, null);
  const replied = audit.events.find((e) => e.event === 'conversation.replied');
  assert.equal(replied.data.authorship, 'relay');
  assert.equal(replied.data.slug, 'canary');
  assert.equal(JSON.stringify(audit.events).includes(BOT_TOKEN), false);
  assert.equal(JSON.stringify(audit.events).includes(ASSISTANT_TOKEN), false);
});

test('an unknown spoke persona is refused and does not open a thread or issue run-turn', async () => {
  const { conversations, pool, directivePool, calls } = setup();
  await seed(conversations, pool);
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['canary']);
  await assert.rejects(
    () =>
      conversations.assign(admin, {
        persona: 'ghost',
        slug: 'canary',
        message: 'Check the spoke invoice.',
      }),
    (e) => e.status === 400 && e.details.code === 'unknown_persona',
  );
  await assert.rejects(
    () =>
      conversations.assign(admin, {
        persona: 'billing',
        slug: 'missing-spoke',
        message: 'Check the spoke invoice.',
      }),
    (e) => e.status === 400 && e.details.code === 'unknown_persona',
  );
  await assert.rejects(
    () => conversations.assign(admin, { persona: 'billing', message: 'Check the spoke invoice.' }),
    (e) => e.status === 400 && e.details.code === 'unknown_persona',
  );
  assert.equal(directivePool.directives.length, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
});

test('a hub-agent run-turn to a spoke creates no conversation row and opens no thread', async () => {
  const { conversations, directives, pool, calls } = setup();
  await seed(conversations, pool);
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['canary']);
  const agent = await directives.create(
    'canary',
    {
      type: 'run-turn',
      reason: 'hub agent wakes the spoke persona',
      ticket: 'c9',
      params: {
        agent: 'billing',
        rule: 'NO_REPORT',
        message: 'check the deploy',
        correlationId: 'sweep:canary:c9:9',
      },
    },
    { kind: 'hub-agent', persona: 'reliability', slug: 'hub' },
  );
  await directives.complete(
    'canary',
    agent.id,
    { status: 'done', result: { reply: 'spoke agent reply' } },
    { kind: 'tenant', slug: 'canary' },
  );
  const conversationRule = await directives.create(
    'canary',
    {
      type: 'run-turn',
      reason: 'hub agent conversation-shaped turn',
      ticket: 'c10',
      params: {
        agent: 'billing',
        rule: 'CONVERSATION',
        message: 'not an mcp session',
        correlationId: 'conversation:not-a-row',
      },
    },
    { kind: 'hub-agent', persona: 'reliability', slug: 'hub' },
  );
  await directives.complete(
    'canary',
    conversationRule.id,
    { status: 'done', result: { reply: 'should not post' } },
    { kind: 'tenant', slug: 'canary' },
  );
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
  assert.equal(calls.length, 0);
});

test('the spoke roster is the governed-gateway persona list, and an unreadable roster does not open a thread', async () => {
  const doc = {
    governedGateway: {
      tenants: {
        canary: { personas: ['billing', 'Billing', ''] },
        hub: { personas: ['reliability'] },
      },
    },
  };
  assert.deepEqual(personasFromHubValues(doc, 'canary'), ['billing']);
  assert.deepEqual(personasFromHubValues(doc, 'other'), []);
  const github = new FakeGitHub({
    'hub/values.yaml':
      'governedGateway:\n  tenants:\n    canary:\n      personas: [billing, main]\n',
  });
  const loader = spokePersonaLoader({ github, repo: 'org/fleet', base: 'main' });
  assert.deepEqual(await loader('canary'), ['billing', 'main']);
  assert.deepEqual(await loader('absent'), []);

  const { conversations, pool, directivePool, calls } = setup({
    spokePersonas: async () => {
      throw new Error('github 503');
    },
  });
  await seed(conversations, pool);
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['canary']);
  await assert.rejects(
    () =>
      conversations.assign(admin, {
        persona: 'billing',
        slug: 'canary',
        message: 'Check the spoke invoice.',
      }),
    (e) =>
      e.status === 503 &&
      e.details.code === 'spoke_roster_unavailable' &&
      !e.message.includes('github'),
  );
  assert.equal(directivePool.directives.length, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
});

test('a hub persona with no configured account is relayed and does not post as another persona', async () => {
  const { conversations, pool, directives, calls, audit } = setup();
  await seed(conversations, pool);
  await pool.query(`INSERT INTO tokens (persona, kind, slug, revoked_at) VALUES ($1,$2,$3,$4)`, [
    'sonya-support',
    'hub-agent',
    'hub',
    null,
  ]);
  await conversations.savePersonaBot('sonya-support', { token: BOT_TOKEN, userId: BOT_ID });
  await conversations.assign(admin, { persona: 'sonya-support', message: 'Check the queue.' });
  const row = (await pool.query('SELECT directive_id, thread_id FROM conversations')).rows[0];
  await directives.complete(
    'hub',
    row.directive_id,
    { status: 'done', result: { reply: 'Queue is clear.' } },
    { kind: 'tenant', slug: 'hub' },
  );
  assert.equal(postsAs(calls, BOT_TOKEN).length, 0);
  const relay = postsAs(calls, ASSISTANT_TOKEN).filter((p) => p.body.root_id === row.thread_id);
  assert.equal(relay.length, 1);
  assert.equal(
    relay[0].body.message,
    personaRelayMessage({
      persona: 'sonya-support',
      gateway: 'hub',
      slug: 'hub',
      hubSlug: 'hub',
      reply: 'Queue is clear.',
    }),
  );
  assert.equal(postsAs(calls, NOTICE_TOKEN).length, 0);
  const replied = audit.events.find((e) => e.event === 'conversation.replied');
  assert.equal(replied.data.authorship, 'relay');
  assert.equal(replied.data.persona, 'sonya-support');
});

test('a spoke persona named main does not post as the hub main account', async () => {
  const { conversations, pool, directives, calls } = setup({
    personaAccounts: [{ persona: 'main', token: BOT_TOKEN }],
    spokePersonas: async () => ['main'],
  });
  await seed(conversations, pool);
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['tenant-c']);
  await conversations.savePersonaBot('main', { token: BOT_TOKEN, userId: BOT_ID });
  await conversations.assign(admin, {
    persona: 'main',
    slug: 'tenant-c',
    message: 'Read the transcript.',
  });
  const row = (await pool.query('SELECT directive_id, thread_id FROM conversations')).rows[0];
  await directives.complete(
    'tenant-c',
    row.directive_id,
    { status: 'done', result: { reply: 'Two speakers.' } },
    { kind: 'tenant', slug: 'tenant-c' },
  );
  assert.equal(postsAs(calls, BOT_TOKEN).length, 0);
  const relay = postsAs(calls, ASSISTANT_TOKEN).filter((p) => p.body.root_id === row.thread_id);
  assert.equal(relay.length, 1);
  assert.equal(relay[0].body.message, '**main** (spoke tenant-c):\n\nTwo speakers.');
  assert.equal(
    postsAs(calls, NOTICE_TOKEN).some((p) => /could not be posted/.test(p.body.message)),
    false,
  );
});

test('a hub persona account is added to the channel before the reply is posted', async () => {
  const { conversations, pool, directives, calls } = setup({ notMember: true });
  await seed(conversations, pool);
  await conversations.assign(admin, { persona: 'reliability', message: 'Ship the migration.' });
  const row = (await pool.query('SELECT directive_id, thread_id FROM conversations')).rows[0];
  const before = calls.length;
  await directives.complete(
    'hub',
    row.directive_id,
    { status: 'done', result: { reply: 'On it.' } },
    { kind: 'tenant', slug: 'hub' },
  );
  const late = calls.slice(before);
  const join = late.find((c) => c.method === 'POST' && /\/members$/.test(c.url));
  const reply = late.find(
    (c) => c.method === 'POST' && c.url.endsWith('/api/v4/posts') && c.auth.includes(BOT_TOKEN),
  );
  assert.ok(join);
  assert.equal(join.body.user_id, BOT_ID);
  assert.equal(join.auth.includes(BOT_TOKEN), true);
  assert.ok(reply);
  assert.ok(late.indexOf(join) < late.indexOf(reply));
  assert.equal(reply.body.root_id, row.thread_id);
  assert.equal(reply.body.message, 'On it.');
  const stored = (await pool.query('SELECT reply_post_id, reply_error FROM conversations')).rows[0];
  assert.ok(stored.reply_post_id);
  assert.equal(stored.reply_error, null);
});

test('a configured hub account that cannot post is not relayed as the assistant', async () => {
  const { conversations, pool, directives, calls } = setup({
    notMember: true,
    joinFails: true,
    failBot: true,
  });
  await seed(conversations, pool);
  await conversations.assign(admin, { persona: 'reliability', message: 'Ship the migration.' });
  const row = (await pool.query('SELECT directive_id, thread_id FROM conversations')).rows[0];
  await directives.complete(
    'hub',
    row.directive_id,
    { status: 'done', result: { reply: 'On it.' } },
    { kind: 'tenant', slug: 'hub' },
  );
  assert.equal(
    calls.some(
      (c) => c.method === 'POST' && /\/members$/.test(c.url) && c.auth.includes(BOT_TOKEN),
    ),
    true,
  );
  assert.equal(
    postsAs(calls, ASSISTANT_TOKEN).some((p) => p.body.message.includes('On it.')),
    false,
  );
  const notice = postsAs(calls, NOTICE_TOKEN);
  assert.equal(notice.length, 1);
  assert.equal(notice[0].body.root_id, row.thread_id);
  assert.match(notice[0].body.message, /could not be posted/);
});

test('a persona with no hub account cannot relay when the assistant token is gone', async () => {
  const { conversations, pool, directives, calls } = setup({ personaAccounts: [] });
  await seed(conversations, pool);
  await conversations.assign(admin, { persona: 'reliability', message: 'Ship the migration.' });
  conversations.assistantToken = '';
  const row = (await pool.query('SELECT directive_id, thread_id FROM conversations')).rows[0];
  await directives.complete(
    'hub',
    row.directive_id,
    { status: 'done', result: { reply: 'On it.' } },
    { kind: 'tenant', slug: 'hub' },
  );
  const stored = (await pool.query('SELECT reply, reply_post_id, reply_error FROM conversations'))
    .rows[0];
  assert.equal(stored.reply, 'On it.');
  assert.equal(stored.reply_post_id, null);
  assert.match(stored.reply_error, /assistant cannot relay/);
  assert.equal(
    postsAs(calls, ASSISTANT_TOKEN).some((p) => p.body.root_id === row.thread_id),
    false,
  );
  assert.equal(postsAs(calls, BOT_TOKEN).length, 0);
  assert.match(postsAs(calls, NOTICE_TOKEN)[0].body.message, /could not be posted/);
});

test('the conversation route admits a hub admin and refuses an operator', () => {
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/conversations'));
  assert.throws(
    () =>
      requireHumanRoute(
        { kind: 'human', role: 'operator', binding: 'hub' },
        'POST',
        '/api/conversations',
      ),
    (e) => e.status === 403 && /not accepted/.test(e.message),
  );
  assert.throws(
    () => requireHumanRoute({ kind: 'human', binding: 'hub' }, 'POST', '/api/conversations'),
    (e) => e.status === 403 && /not accepted/.test(e.message),
  );
});

// ---- chat mode (PRD v0.3 H2-H5, plan HA02) ----------------------------------------------------------------------

const SPOKE_HUB_AGENT_TOKEN = 'spoke-hub-agent-token-0123456789';

async function chatSetup(opts = {}) {
  const ctx = setup({
    spokePersonas: async () => ['billing', 'antonio-admin'],
    chatSpokes: async (slug) => slug === 'brightwire',
    ...opts,
  });
  await seed(ctx.conversations, ctx.pool);
  await ctx.pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['brightwire']);
  await ctx.pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['tenant-d']);
  return ctx;
}

test('chat mode is refused on the hub and on a spoke without a Mattermost Hub Agent, before anything is posted', async () => {
  const { conversations, directivePool, calls, pool } = await chatSetup({
    spokePersonas: async () => ['billing'],
  });
  await assert.rejects(
    () => conversations.assign(admin, { persona: 'reliability', message: 'Say hi.', mode: 'chat' }),
    (e) =>
      e.status === 400 &&
      e.details.code === 'chat_mode_unavailable' &&
      /hub uses mode turn/.test(e.message),
  );
  await assert.rejects(
    () =>
      conversations.assign(admin, {
        persona: 'billing',
        slug: 'tenant-d',
        message: 'Say hi.',
        mode: 'chat',
      }),
    (e) =>
      e.status === 400 && e.details.code === 'chat_mode_unavailable' && /tenant-d/.test(e.message),
  );
  await assert.rejects(
    () =>
      conversations.assign(admin, {
        persona: 'billing',
        slug: 'brightwire',
        message: 'Say hi.',
        mode: 'voice',
      }),
    (e) => e.status === 400 && e.details.code === 'invalid_mode',
  );
  await assert.rejects(
    () =>
      conversations.assign(admin, {
        persona: 'billing',
        slug: 'brightwire',
        message: 'Say hi.',
        channel: 'brightwire/hub',
      }),
    (e) => e.status === 400 && e.details.code === 'invalid_mode',
  );
  await assert.rejects(
    () =>
      conversations.assign(admin, {
        persona: 'billing',
        slug: 'brightwire',
        message: 'Say hi.',
        mode: 'chat',
        channel: 'Town Square',
      }),
    (e) => e.status === 400 && e.details.code === 'invalid_channel',
  );
  const unreadable = setup({
    chatSpokes: async () => {
      throw new Error('github down');
    },
  });
  await seed(unreadable.conversations, unreadable.pool);
  await unreadable.pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['canary']);
  await assert.rejects(
    () =>
      unreadable.conversations.assign(admin, {
        persona: 'billing',
        slug: 'canary',
        message: 'Say hi.',
        mode: 'chat',
      }),
    (e) => e.details.code === 'chat_mode_unavailable',
  );
  assert.equal(directivePool.directives.length + unreadable.directivePool.directives.length, 0);
  assert.equal(calls.length + unreadable.calls.length, 0);
  assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
});

test('chat mode refuses before the hub post when the hub agent identity is not ready', async () => {
  for (const record of [
    { ...readyIdentity('brightwire'), state: 'revoked' },
    { ...readyIdentity('brightwire'), killSwitch: true },
    null,
  ]) {
    const { conversations, directivePool, calls } = await chatSetup({
      spokeIdentities: async () => record,
    });
    await assert.rejects(
      () =>
        conversations.assign(admin, {
          persona: 'billing',
          slug: 'brightwire',
          message: 'Say hi.',
          mode: 'chat',
        }),
      (e) =>
        e.status === 403 &&
        ['identity_revoked', 'kill_switch', 'identity_not_ready'].includes(e.details.code),
    );
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
    assert.equal(directivePool.directives.length, 0);
  }
});

test('chat mode posts the hub brief as today and creates a chat-turn on the spoke with the bot username, attribution and channel', async () => {
  const { conversations, directivePool, calls, pool, audit } = await chatSetup({
    mattermostUsernames: async (slug) => (slug === 'brightwire' ? { billing: 'billing-bot' } : {}),
  });
  const view = await conversations.assign(admin, {
    persona: 'billing',
    slug: 'brightwire',
    message: 'Please confirm you can see this thread.',
    mode: 'chat',
    channel: 'brightwire/agent-tests',
  });
  assert.equal(view.mode, 'chat');
  const row = (
    await pool.query(
      'SELECT id, gateway, slug, mode, thread_id, directive_id, session_key FROM conversations',
    )
  ).rows[0];
  assert.equal(row.mode, 'chat');
  assert.equal(row.gateway, 'spoke');
  assert.equal(row.session_key, `mattermost:brightwire:billing:conversation:${row.id}`);

  const brief = postsAs(calls, ASSISTANT_TOKEN);
  assert.equal(brief.length, 1);
  assert.equal(
    brief[0].body.message,
    `${ASSISTANT_MARKER} Please confirm you can see this thread.`,
  );

  assert.equal(directivePool.directives.length, 1);
  const d = directivePool.directives[0];
  assert.equal(d.slug, 'brightwire');
  assert.equal(d.type, 'chat-turn');
  assert.equal(row.directive_id, d.id);
  assert.equal(d.params.persona, 'billing-bot');
  assert.equal(d.params.agent, 'billing');
  assert.equal(d.params.message, 'Please confirm you can see this thread.');
  assert.equal(d.params.channel, 'brightwire/agent-tests');
  assert.equal(d.params.timeoutSeconds, 300);
  assert.equal(d.params.attribution, 'Hub agent (Assistant) for Casey');
  assert.equal(d.params.correlationId, `conversation:${row.id}`);
  assert.equal(d.params.hubAgent.actor, 'hub-agent');
  assert.equal(d.params.hubAgent.audit, 'Hub agent (Assistant) for Casey');
  assert.equal(d.params.hubAgent.tenant, 'brightwire');
  assert.equal(d.reason, 'Hub agent (Assistant) for Casey');

  const opened = audit.events.find((e) => e.event === 'conversation.opened');
  assert.equal(opened.data.mode, 'chat');
  assert.equal(opened.data.spokeBot, 'billing-bot');
  assert.equal(opened.data.spokeChannel, 'brightwire/agent-tests');
  const turn = audit.events.find(
    (e) => e.event === 'conversation.opened' && e.data.mode === 'turn',
  );
  assert.equal(turn, undefined);

  // Without an override the bot username is the persona id, and the channel is left to the spoke default.
  await conversations.assign(admin, {
    persona: 'antonio-admin',
    slug: 'brightwire',
    message: 'Hello again.',
    mode: 'chat',
  });
  const d2 = directivePool.directives[1];
  assert.equal(d2.params.persona, 'antonio-admin');
  assert.equal(d2.params.agent, 'antonio-admin');
  assert.equal(d2.params.hubAgent.actor, 'hub-agent');
  assert.equal('channel' in d2.params, false);
});

test('turn mode stays the default and records mode turn', async () => {
  const { conversations, directivePool, audit } = await chatSetup();
  const view = await conversations.assign(admin, {
    persona: 'billing',
    slug: 'brightwire',
    message: 'Check the invoice.',
  });
  assert.equal(view.mode, 'turn');
  assert.equal(directivePool.directives[0].type, 'run-turn');
  assert.equal(audit.events.find((e) => e.event === 'conversation.opened').data.mode, 'turn');
});

test('a chat-turn completion relays the persona reply with the spoke post ids into the hub thread; no token anywhere', async () => {
  const { conversations, directives, directivePool, calls, pool, audit } = await chatSetup();
  await conversations.assign(admin, {
    persona: 'antonio-admin',
    slug: 'brightwire',
    message: 'Post a new thread and confirm here.',
    mode: 'chat',
  });
  const row = (await pool.query('SELECT id, thread_id, directive_id FROM conversations')).rows[0];
  const d = directivePool.directives[0];
  const result = {
    persona: 'antonio-admin',
    promptPostId: 'spokeprompt0000000000000001',
    channelId: 'spokechannel00000000000001',
    replies: [
      {
        postId: 'spokereply00000000000000001',
        channelId: 'spokechannel00000000000001',
        rootId: 'spokeprompt0000000000000001',
        text: 'Done, new thread posted.',
      },
    ],
    newRoots: [
      {
        postId: 'spokeroot000000000000000001',
        channelId: 'spoketown0000000000000000001',
        rootId: '',
        text: 'Announcement:\nthe hub says hi',
      },
    ],
    reply: 'Done, new thread posted.',
    timedOut: false,
    hubAgentToken: SPOKE_HUB_AGENT_TOKEN,
  };
  await directives.complete(
    'brightwire',
    d.id,
    { status: 'done', result },
    { kind: 'tenant', slug: 'brightwire' },
  );
  const relay = postsAs(calls, ASSISTANT_TOKEN).filter((p) => p.body.root_id === row.thread_id);
  assert.equal(relay.length, 1);
  const msg = relay[0].body.message;
  assert.ok(
    msg.startsWith(
      personaRelayMessage({
        persona: 'antonio-admin',
        gateway: 'spoke',
        slug: 'brightwire',
        hubSlug: 'hub',
        reply: 'Done, new thread posted.',
      }),
    ),
    msg,
  );
  assert.match(
    msg,
    /Spoke brightwire: prompt post spokeprompt0000000000000001 in channel spokechannel00000000000001/,
  );
  assert.match(msg, /- reply: spoke post spokereply00000000000000001/);
  assert.match(
    msg,
    /- new post: spoke post spokeroot000000000000000001 in channel spoketown0000000000000000001: Announcement: the hub says hi/,
  );
  assert.equal(msg.includes(SPOKE_HUB_AGENT_TOKEN), false);
  const stored = (
    await pool.query('SELECT reply, reply_post_id, reply_error FROM conversations WHERE id = $1', [
      row.id,
    ])
  ).rows[0];
  assert.equal(stored.reply, 'Done, new thread posted.');
  assert.ok(stored.reply_post_id);
  const replied = audit.events.find((e) => e.event === 'conversation.replied');
  assert.equal(replied.data.mode, 'chat');
  assert.equal(replied.data.spokePromptPostId, 'spokeprompt0000000000000001');
  assert.equal(replied.data.spokeChannelId, 'spokechannel00000000000001');
  assert.deepEqual(replied.data.spokeReplyPostIds, ['spokereply00000000000000001']);
  assert.deepEqual(replied.data.spokeNewRootPostIds, ['spokeroot000000000000000001']);
  assert.equal(replied.data.threadId, row.thread_id);
  assert.equal(replied.data.person, 'casey@example.test');
  for (const secret of [ASSISTANT_TOKEN, USER_TOKEN, BOT_TOKEN]) {
    assert.equal(JSON.stringify(audit.events).includes(secret), false);
    assert.equal(
      calls.some((c) => JSON.stringify(c.body || '').includes(secret)),
      false,
    );
  }
});

test('a failed chat-turn relays the failure; a hub-token chat-turn with no conversation row posts nothing', async () => {
  const { conversations, directives, directivePool, calls, pool } = await chatSetup();
  await conversations.assign(admin, {
    persona: 'antonio-admin',
    slug: 'brightwire',
    message: 'Hi.',
    mode: 'chat',
  });
  const row = (await pool.query('SELECT thread_id FROM conversations')).rows[0];
  await directives.complete(
    'brightwire',
    directivePool.directives[0].id,
    {
      status: 'rejected',
      result: { error: 'MATTERMOST_HUB_AGENT_TOKEN is not set: nothing was posted' },
    },
    { kind: 'tenant', slug: 'brightwire' },
  );
  const relay = postsAs(calls, ASSISTANT_TOKEN).filter((p) => p.body.root_id === row.thread_id);
  assert.equal(relay.length, 1);
  assert.match(relay[0].body.message, /MATTERMOST_HUB_AGENT_TOKEN is not set/);
  assert.equal(/Spoke brightwire: prompt post/.test(relay[0].body.message), false);

  const before = calls.length;
  const direct = await directives.create(
    'brightwire',
    {
      type: 'chat-turn',
      reason: 'platform test',
      ticket: '',
      params: { persona: 'antonio-admin', message: 'test' },
    },
    { kind: 'hub' },
  );
  await directives.complete(
    'brightwire',
    direct.id,
    { status: 'done', result: { reply: 'ok', promptPostId: 'p' } },
    { kind: 'tenant', slug: 'brightwire' },
  );
  assert.equal(calls.length, before);
});

test('chat signal and username overrides come from the fleet values files', async () => {
  assert.equal(
    chatEnabledFromSpokeValues({
      gateway: { channels: { mattermost: { enabled: true, hubAgent: { enabled: true } } } },
    }),
    true,
  );
  assert.equal(
    chatEnabledFromSpokeValues({ gateway: { channels: { mattermost: { enabled: true } } } }),
    false,
  );
  assert.equal(
    chatEnabledFromSpokeValues({
      gateway: { channels: { mattermost: { enabled: false, hubAgent: { enabled: true } } } },
    }),
    false,
  );
  assert.equal(
    chatEnabledFromSpokeValues({ gateway: { channels: { msteams: { enabled: true } } } }),
    false,
  );
  const github = new FakeGitHub();
  const text = [
    'gateway:',
    '  channels:',
    '    mattermost:',
    '      enabled: true',
    '      hubAgent:',
    '        enabled: true',
    '        channel: hub',
    '  mcpPersonaClients:',
    '    personas: [main, maria-legal,',
    '      tomas-it]',
  ].join('\n');
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  github.getFile = async (repo, path) => (path === 'spokes/example/values.yaml' ? { text } : null);
  const load = chatSpokeLoader({ github, repo: 'your-org/fleet-repo' });
  assert.equal(await load('example'), true);
  assert.equal(await load('tenant-b'), false);
  assert.equal(await chatSpokeLoader({})('brightwire'), false);
  assert.deepEqual(
    personaBotsFromSpokeValues({
      gateway: {
        channels: {
          mattermost: {
            hubAgent: {
              personaBots: { main: '@antonio-admin', bad: 'Not Valid', 'tomas-it': 'tomas.it' },
            },
          },
        },
      },
    }),
    { main: 'antonio-admin', 'tomas-it': 'tomas.it' },
  );
  assert.equal(chatTurnLinks({}, 'brightwire'), '');
  assert.match(
    chatTurnLinks({ promptPostId: 'p1', channelId: 'c1', timedOut: true }, 'brightwire'),
    /stopped at the timeout/,
  );
});

// ---- Teams hub notices (PRD v0.3 H7 / D4, plan HA08) ------------------------------------------------------------

const TEAMS_TARGET = 'conversation:19:abcDEF123@thread.tacv2';

async function noticeSetup(opts = {}) {
  const ctx = setup({
    spokePersonas: async () => ['main', 'billing'],
    chatSpokes: async (slug) => slug === 'brightwire',
    hubNoticeTarget: async (slug) => (slug === 'tenant-d' ? TEAMS_TARGET : null),
    ...opts,
  });
  await seed(ctx.conversations, ctx.pool);
  for (const slug of ['tenant-d', 'brightwire', 'tenant-b'])
    await ctx.pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, [slug]);
  return ctx;
}

const tenant = (slug) => ({ kind: 'tenant', slug });

test('a hub-admin run-turn on a Teams spoke with hubNotices is followed, after the hub relay, by one hub-notice directive on that spoke', async () => {
  const { conversations, directives, directivePool, calls, pool, audit } = await noticeSetup();
  await conversations.assign(admin, {
    persona: 'main',
    slug: 'tenant-d',
    message: 'Please check the\nSharePoint sync for ```js\ncode\n``` the litigation folder.',
  });
  const row = (await pool.query('SELECT id, thread_id FROM conversations')).rows[0];
  const turn = directivePool.directives[0];
  assert.equal(turn.type, 'run-turn');
  await directives.complete(
    'tenant-d',
    turn.id,
    {
      status: 'done',
      result: { reply: 'Sync is healthy.\n\n| file | state |\n|---|---|\n| a.docx | ok |' },
    },
    tenant('tenant-d'),
  );

  const relay = postsAs(calls, ASSISTANT_TOKEN).filter((p) => p.body.root_id === row.thread_id);
  assert.equal(relay.length, 1, 'the hub thread relay still happens');
  const notices = directivePool.directives.filter((d) => d.type === 'hub-notice');
  assert.equal(notices.length, 1);
  const n = notices[0];
  assert.equal(n.slug, 'tenant-d');
  assert.equal(n.ticket, row.id);
  assert.equal(n.requester, 'human:casey@example.test via cursor');
  assert.equal(n.params.channel, 'msteams');
  assert.equal(n.params.target, TEAMS_TARGET);
  assert.equal(n.params.correlationId, `conversation:${row.id}`);
  assert.equal(
    n.params.message,
    'Hub request (hub admin casey@example.test via the assistant) to main: Please check the SharePoint sync for code the litigation folder.\nOutcome: Sync is healthy. | file | state | | a.docx | ok |',
  );
  assert.equal(n.params.message.split('\n').length, 2);
  assert.equal(n.params.message.includes('```'), false);
  assert.equal(n.params.message.includes('|---|'), false);

  // Order: the relay audit comes before the notice audit.
  const events = audit.events.map((e) => e.event);
  assert.ok(events.indexOf('conversation.replied') < events.indexOf('conversation.hub_notice'));
  const a = audit.events.find((e) => e.event === 'conversation.hub_notice');
  assert.equal(a.slug, 'hub');
  assert.equal(a.subject, row.id);
  assert.equal(a.data.conversationId, row.id);
  assert.equal(a.data.spoke, 'tenant-d');
  assert.equal(a.data.directiveId, n.id);
  assert.equal(a.data.runTurnDirectiveId, turn.id);
  assert.equal(a.data.target, TEAMS_TARGET);
  for (const secret of [ASSISTANT_TOKEN, USER_TOKEN, BOT_TOKEN]) {
    assert.equal(JSON.stringify(audit.events).includes(secret), false);
    assert.equal(JSON.stringify(directivePool.directives).includes(secret), false);
  }

  // The hub-notice completion is not a conversation completion: nothing more is posted or issued.
  const before = calls.length;
  await directives.complete(
    'tenant-d',
    n.id,
    { status: 'done', result: { posted: true, target: TEAMS_TARGET } },
    tenant('tenant-d'),
  );
  assert.equal(calls.length, before);
  assert.equal(directivePool.directives.filter((d) => d.type === 'hub-notice').length, 1);
});

test('a run-turn that did not finish names its status only; long text is cut to 300 and 500 chars', async () => {
  const { conversations, directives, directivePool } = await noticeSetup();
  await conversations.assign(admin, {
    persona: 'main',
    slug: 'tenant-d',
    message: 'x'.repeat(900),
  });
  await directives.complete(
    'tenant-d',
    directivePool.directives[0].id,
    { status: 'failed', result: { error: 'gateway agent INVALID_REQUEST: internal detail' } },
    tenant('tenant-d'),
  );
  const n = directivePool.directives.find((d) => d.type === 'hub-notice');
  const [line1, line2] = n.params.message.split('\n');
  assert.equal(line2, 'Outcome: Not completed (failed).');
  assert.equal(n.params.message.includes('internal detail'), false);
  assert.equal(
    line1.length,
    'Hub request (hub admin casey@example.test via the assistant) to main: '.length + 300,
  );
  assert.ok(line1.endsWith('…'));
  assert.equal(noticeLine('y'.repeat(800), 500).length, 500);
  assert.equal(
    hubNoticeMessage({
      person: 'p@x.test',
      persona: 'main',
      message: 'Do it',
      reply: '',
      status: 'done',
    }),
    'Hub request (hub admin p@x.test via the assistant) to main: Do it\nOutcome: No reply.',
  );
});

test('no hub notice for chat mode, hub turns, spokes without hubNotices, sweeps and hub-agent run-turns', async () => {
  const { conversations, directives, directivePool, pool } = await noticeSetup({
    hubNoticeTarget: async () => TEAMS_TARGET,
  });
  // Chat mode on a Mattermost spoke (even if its values also carried a Teams target).
  await conversations.assign(admin, {
    persona: 'billing',
    slug: 'brightwire',
    message: 'Hi.',
    mode: 'chat',
  });
  await directives.complete(
    'brightwire',
    directivePool.directives.at(-1).id,
    { status: 'done', result: { reply: 'hello', promptPostId: 'p1', channelId: 'c1' } },
    tenant('brightwire'),
  );
  // A hub persona turn.
  await conversations.assign(admin, { persona: 'reliability', message: 'Status?' });
  await directives.complete(
    'hub',
    directivePool.directives.at(-1).id,
    { status: 'done', result: { reply: 'green' } },
    { kind: 'hub' },
  );
  // A sweep run-turn and a hub-agent run-turn on the Teams spoke: no conversation row.
  const sweep = await directives.create(
    'tenant-d',
    {
      type: 'run-turn',
      reason: 'sweep',
      ticket: 'C1',
      params: {
        agent: 'main',
        cardId: 'C1',
        rule: 'NO_REPORT',
        message: 'm',
        timeoutSeconds: 60,
        tools: ['planka_get_card'],
        model: 'litellm/default',
        correlationId: 'sweep:tenant-d:C1:1',
      },
    },
    { kind: 'hub' },
  );
  await directives.complete(
    'tenant-d',
    sweep.id,
    { status: 'done', result: { reply: 'ok' } },
    tenant('tenant-d'),
  );
  const agentTurn = await directives.create(
    'tenant-d',
    {
      type: 'run-turn',
      reason: 'hub agent',
      ticket: 'C2',
      params: {
        agent: 'main',
        cardId: 'C2',
        rule: 'CONVERSATION',
        message: 'm',
        timeoutSeconds: 60,
        tools: ['planka_get_card'],
        model: 'litellm/default',
        correlationId: 'conversation:not-a-row',
      },
    },
    { kind: 'hub-agent', persona: 'reliability' },
  );
  await directives.complete(
    'tenant-d',
    agentTurn.id,
    { status: 'done', result: { reply: 'ok' } },
    tenant('tenant-d'),
  );
  assert.equal(directivePool.directives.filter((d) => d.type === 'hub-notice').length, 0);

  // A spoke whose values have no hubNotices.
  const off = await noticeSetup();
  await off.conversations.assign(admin, { persona: 'main', slug: 'tenant-b', message: 'Check.' });
  await off.directives.complete(
    'tenant-b',
    off.directivePool.directives[0].id,
    { status: 'done', result: { reply: 'ok' } },
    tenant('tenant-b'),
  );
  assert.equal(off.directivePool.directives.filter((d) => d.type === 'hub-notice').length, 0);
  assert.equal(
    off.audit.events.some((e) => /hub_notice/.test(e.event)),
    false,
  );
  assert.ok((await pool.query('SELECT id FROM conversations')).rows.length >= 2);
});

test('a notice failure is logged and audited and never undoes the relay', async () => {
  const unreadable = await noticeSetup({
    hubNoticeTarget: async () => {
      throw new Error('github down');
    },
  });
  await unreadable.conversations.assign(admin, {
    persona: 'main',
    slug: 'tenant-d',
    message: 'Check.',
  });
  const row = (await unreadable.pool.query('SELECT id, thread_id FROM conversations')).rows[0];
  await unreadable.directives.complete(
    'tenant-d',
    unreadable.directivePool.directives[0].id,
    { status: 'done', result: { reply: 'ok' } },
    tenant('tenant-d'),
  );
  assert.equal(
    postsAs(unreadable.calls, ASSISTANT_TOKEN).filter((p) => p.body.root_id === row.thread_id)
      .length,
    1,
  );
  const failed = unreadable.audit.events.find((e) => e.event === 'conversation.hub_notice_failed');
  assert.match(failed.data.error, /github down/);
  assert.equal(failed.data.spoke, 'tenant-d');

  const refused = await noticeSetup();
  await refused.conversations.assign(admin, {
    persona: 'main',
    slug: 'tenant-d',
    message: 'Check.',
  });
  const realCreate = refused.directives.create.bind(refused.directives);
  refused.directives.create = async (slug, input, principal) => {
    if (input.type === 'hub-notice') throw new Error('dispatch failed');
    return realCreate(slug, input, principal);
  };
  await refused.directives.complete(
    'tenant-d',
    refused.directivePool.directives[0].id,
    { status: 'done', result: { reply: 'ok' } },
    tenant('tenant-d'),
  );
  const stored = (await refused.pool.query('SELECT reply, reply_post_id FROM conversations'))
    .rows[0];
  assert.equal(stored.reply, 'ok');
  assert.ok(stored.reply_post_id);
  const f2 = refused.audit.events.find((e) => e.event === 'conversation.hub_notice_failed');
  assert.match(f2.data.error, /dispatch failed/);
  assert.equal(f2.data.target, TEAMS_TARGET);
  assert.equal(
    refused.audit.events.some((e) => e.event === 'conversation.hub_notice'),
    false,
  );
});

test('the hub notice target comes from spokes/<slug>/values.yaml gateway.channels.msteams.hubNotices', async () => {
  const doc = (hubNotices) => ({
    gateway: { channels: { msteams: { enabled: true, hubNotices } } },
  });
  assert.equal(
    hubNoticeTargetFromSpokeValues(doc({ enabled: true, target: ` ${TEAMS_TARGET} ` })),
    TEAMS_TARGET,
  );
  assert.equal(hubNoticeTargetFromSpokeValues(doc({ enabled: false, target: TEAMS_TARGET })), null);
  assert.equal(
    hubNoticeTargetFromSpokeValues(doc({ enabled: 'true', target: TEAMS_TARGET })),
    null,
  );
  assert.equal(hubNoticeTargetFromSpokeValues(doc({ enabled: true, target: '' })), null);
  assert.equal(
    hubNoticeTargetFromSpokeValues(doc({ enabled: true, target: 'conversation:19 bad' })),
    null,
  );
  assert.equal(
    hubNoticeTargetFromSpokeValues({ gateway: { channels: { mattermost: { enabled: true } } } }),
    null,
  );
  const github = new FakeGitHub({});
  const text = [
    'gateway:',
    '  channels:',
    '    msteams:',
    '      enabled: true',
    '      hubNotices:',
    '        enabled: true',
    `        target: "${TEAMS_TARGET}"`,
    '  mcpPersonaClients:',
    '    personas: [main, maria-legal,',
    '      tomas-it]',
  ].join('\n');
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  github.getFile = async (repo, path) => (path === 'spokes/tenant-d/values.yaml' ? { text } : null);
  const load = hubNoticeTargetLoader({ github, repo: 'your-org/fleet-repo' });
  assert.equal(await load('tenant-d'), TEAMS_TARGET);
  assert.equal(await load('tenant-b'), null);
  assert.equal(await load('../etc'), null);
  assert.equal(await hubNoticeTargetLoader({})('tenant-d'), null);
});

test('a spoke turn refuses before the hub post when the hub agent identity is disabled, revoked, or missing', async () => {
  for (const record of [
    { ...readyIdentity('canary'), state: 'disabled' },
    { ...readyIdentity('canary'), state: 'revoked' },
    { ...readyIdentity('canary'), killSwitch: true },
    null,
  ]) {
    const { conversations, directivePool, calls, pool } = setup({
      spokeIdentities: async () => record,
    });
    await seed(conversations, pool);
    await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['canary']);
    await assert.rejects(
      () =>
        conversations.assign(admin, {
          persona: 'billing',
          slug: 'canary',
          message: 'Check the spoke invoice.',
        }),
      (e) =>
        e.status === 403 &&
        ['identity_disabled', 'identity_revoked', 'identity_not_ready', 'kill_switch'].includes(
          e.details.code,
        ),
    );
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
    assert.equal(directivePool.directives.length, 0);
    assert.deepEqual((await pool.query('SELECT id FROM conversations')).rows, []);
  }
});

test('a hub agent turn is stamped Hub agent (Carlos) for Casey and a hub target stays refused', async () => {
  const { conversations, directivePool, pool, audit } = setup({
    spokePersonas: async () => ['billing'],
  });
  await seed(conversations, pool);
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['tenant-d']);
  await assert.rejects(
    () =>
      conversations.assign(
        { kind: 'hub-agent', persona: 'carlos' },
        { persona: 'reliability', message: 'Hello.' },
      ),
    (e) => e.details.code === 'not_hub_admin',
  );
  await assert.rejects(
    () =>
      conversations.assign(
        { kind: 'hub-agent', persona: 'carlos', slug: 'hub' },
        { persona: 'billing', slug: 'tenant-d', message: 'Hello.' },
      ),
    (e) => e.details.code === 'missing_person',
  );
  assert.equal(directivePool.directives.length, 0);
  const view = await conversations.assign(
    { kind: 'hub-agent', persona: 'carlos', slug: 'hub', subject: 'carlos' },
    {
      persona: 'billing',
      slug: 'tenant-d',
      message: 'Fetch the letter.',
      onBehalfOf: 'Casey',
    },
  );
  assert.equal(view.persona, 'billing');
  const directive = directivePool.directives[0];
  assert.equal(directive.slug, 'tenant-d');
  assert.equal(directive.params.hubAgent.audit, 'Hub agent (Carlos) for Casey');
  assert.equal(directive.params.hubAgent.identity, 'hub-agent-tenant-d');
  assert.equal(directive.params.hubAgent.onBehalfOf, 'Casey');
  assert.equal(directive.requester, 'hub-agent:carlos');
  const opened = audit.events.find((e) => e.event === 'conversation.opened');
  assert.equal(opened.data.hubAgentAudit, 'Hub agent (Carlos) for Casey');
  assert.equal(JSON.stringify(opened).includes('password'), false);
});

test('spokeIdentityLoader reads hubAgentIdentity and fail-closes when it is absent', async () => {
  const github = new FakeGitHub({});
  github.getFile = async (_repo, path) => {
    if (path === 'spokes/tenant-d/values.yaml')
      return { text: 'hubAgentIdentity:\n  state: ready\n  killSwitch: false\n' };
    if (path === 'spokes/tenant-b/values.yaml')
      return { text: 'hubAgentIdentity:\n  state: revoked\n  killSwitch: false\n' };
    return null;
  };
  const load = spokeIdentityLoader({ github, repo: 'your-org/fleet-repo' });
  const ready = await load('tenant-d');
  assert.equal(ready.ok, true);
  assert.equal(ready.value.name, 'hub-agent-tenant-d');
  assert.equal((await load('tenant-b')).code, 'identity_revoked');
  assert.equal((await load('brightwire')).code, 'identity_not_ready');
});

test('a Mattermost mention wakes the hub persona on the seat chain and the reply stays in that thread', async () => {
  const { pool, directives, conversations, calls, audit } = setup({ personaAccounts: [] });
  await pool.query(`INSERT INTO tokens (persona, kind, slug, revoked_at) VALUES ($1,$2,$3,$4)`, [
    'main',
    'hub-agent',
    'hub',
    null,
  ]);
  const thread = 'r'.repeat(26);
  const channel = 'c'.repeat(26);
  const opened = await conversations.wakeMention({
    persona: 'main',
    message: '@carlos-admin please check the gate',
    channelName: 'hub-ops',
    author: 'casey',
    threadId: thread,
    channelId: channel,
    postId: 'p'.repeat(26),
  });
  assert.equal(opened.model, 'agent');
  const directive = await directives.get('hub', opened.directiveId);
  assert.equal(directive.params.model, 'agent');
  assert.equal(directive.params.rule, 'CONVERSATION');
  assert.equal(directive.params.sessionKey, `agent:main:mention:${thread}`);
  assert.match(directive.params.message, /same thread/);
  assert.match(directive.params.message, /@carlos-admin please check the gate/);
  assert.equal(
    mentionTurnMessage({ channelName: 'hub-ops', author: 'casey', text: 'hi' }).includes(
      '#hub-ops',
    ),
    true,
  );
  assert.equal(
    calls.filter((c) => c.method === 'POST' && String(c.url).endsWith('/posts')).length,
    0,
  );
  await directives.complete(
    'hub',
    opened.directiveId,
    { status: 'done', result: { reply: 'Looking now.' } },
    { kind: 'tenant', slug: 'hub' },
  );
  const posts = calls.filter((c) => c.method === 'POST' && String(c.url).endsWith('/posts'));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.root_id, thread);
  assert.equal(posts[0].body.channel_id, channel);
  assert.match(posts[0].body.message, /Looking now/);
  assert.equal(JSON.stringify(audit.events).includes(ASSISTANT_TOKEN), false);
});

test('spoke resolution admits active runtime seats, excludes pending and retired seats, and scopes by tenant', async () => {
  const { conversations, pool } = setup();
  await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, ['canary']);
  const queried = [];
  conversations.runtimeSpecialists = async (slug) => {
    queried.push(slug);
    return [
      { id: 'marketing', status: 'active' },
      { id: 'pending-seat', status: 'pending' },
      { id: 'old-seat', status: 'retired' },
    ];
  };
  const target = await conversations.resolveTarget('marketing', 'canary');
  assert.equal(target.gateway, 'spoke');
  assert.deepEqual(queried, ['canary']);
  for (const persona of ['pending-seat', 'old-seat']) {
    await assert.rejects(
      () => conversations.resolveTarget(persona, 'canary'),
      (e) => e.details.code === 'unknown_persona',
    );
  }
  await assert.rejects(
    () => conversations.resolveTarget('marketing', 'other-spoke'),
    (e) => e.details.code === 'unknown_persona',
  );
  conversations.runtimeSpecialists = async () => {
    throw new Error('database unavailable');
  };
  await assert.rejects(
    () => conversations.resolveTarget('marketing', 'canary'),
    (e) => e.status === 503,
  );
});
