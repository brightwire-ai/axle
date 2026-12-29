// AX3 tests: Mention router hardening (requireHubAdmin, drops, axle.mention.v2,
// claimant-only mention_verify, durable assistant_rate surviving restart, and
// assistantKit.humanEscalation flag; PRD hub-admin-assistant-kit sections 9.4, 9.5, A1, A2, A10).

import assert from 'node:assert/strict';
import test from 'node:test';

import { AssistantRateLimiter, MemoryAssistantRateStore } from '../src/assistant-rate.js';
import { ChatIdentities, MemoryChatIdentitiesStore } from '../src/chat-identities.js';
import { HubAdminDirectory } from '../src/hub-admins.js';
import { MemoryMentionQueue, MentionQueueApi, parseApproveGrammar } from '../src/mention-queue.js';
import { createMentionHook, MENTION_V2_SCHEMA, parseMentionRules } from '../src/mention-router.js';
import { Requests } from '../src/requests.js';

const WEBHOOK_TOKEN = 'test-webhook-token-value-12345';
const SIGNING_SECRET = 'test-signing-secret-value-12345';

function makeKeycloak({ adminIds = ['kc-admin-1'], down = false } = {}) {
  const state = { adminSet: new Set(adminIds), down };
  async function fetchImpl(url) {
    const u = String(url);
    if (u.endsWith('/protocol/openid-connect/token')) {
      if (state.down) return { ok: false, status: 503, text: async () => 'down' };
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'kc-dir-val', expires_in: 300 }),
      };
    }
    if (state.down) return { ok: false, status: 503, text: async () => 'down' };
    const gm = /\/admin\/realms\/hub\/users\/([^/]+)\/groups$/.exec(u);
    if (gm) {
      const sub = decodeURIComponent(gm[1]);
      return {
        ok: true,
        status: 200,
        json: async () =>
          state.adminSet.has(sub) ? [{ id: 'g1', name: 'hub-admins', path: '/hub-admins' }] : [],
      };
    }
    const um = /\/admin\/realms\/hub\/users\/([^/?]+)$/.exec(u);
    if (um) {
      const sub = decodeURIComponent(um[1]);
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: sub, username: sub, enabled: true }),
      };
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  }
  const directory = new HubAdminDirectory({
    baseUrl: 'https://auth.example.test',
    realm: 'hub',
    clientId: 'control-api-directory',
    clientSecret: 'dir-test-val',
    fetch: fetchImpl,
  });
  return { state, directory };
}

test('AX3 parseMentionRules: requireHubAdmin defaults payload=ids, refuses payload=full, validates rateLimit', () => {
  const rules = parseMentionRules(
    JSON.stringify([
      {
        name: 'hub-admin-assistant',
        mention: 'hub-admin-assistant',
        requireHubAdmin: true,
        approveGrammar: true,
        rateLimit: { perThreadPerHour: 10, perAuthorPerHour: 30 },
        route: { type: 'queue' },
      },
    ]),
  );
  assert.equal(rules.length, 1);
  assert.equal(rules[0].requireHubAdmin, true);
  assert.equal(rules[0].payload, 'ids');
  assert.equal(rules[0].approveGrammar, true);
  assert.deepEqual(rules[0].rateLimit, { perThreadPerHour: 10, perAuthorPerHour: 30 });

  // payload: 'full' is refused when requireHubAdmin is set (PRD 9.4).
  assert.throws(
    () =>
      parseMentionRules(
        JSON.stringify([
          {
            name: 'hub-admin-assistant',
            mention: 'hub-admin-assistant',
            requireHubAdmin: true,
            payload: 'full',
            route: { type: 'queue' },
          },
        ]),
      ),
    /payload.*full.*refused|requireHubAdmin/i,
  );
});

test('A1 & A2: requireHubAdmin drops bots/webhooks/agentAuthors/unenrolled with ids-only audit, routes enrolled admin with axle.mention.v2 (no text/username)', async () => {
  const kc = makeKeycloak({ adminIds: ['kc-admin-1'] });
  const idStore = new MemoryChatIdentitiesStore();
  const mmUsers = {
    mmadmin1111: {
      id: 'mmadmin1111',
      username: 'hub-admin-human',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: false,
    },
    mmagent2222: {
      id: 'mmagent2222',
      username: 'hub-agent-main',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: false,
    },
    mmbot333333: {
      id: 'mmbot333333',
      username: 'some-bot',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: true,
    },
    mmunenr4444: {
      id: 'mmunenr4444',
      username: 'unenrolled-human',
      auth_service: '',
      auth_data: '',
      delete_at: 0,
      is_bot: false,
    },
  };
  const chatIdentities = new ChatIdentities({
    store: idStore,
    directory: kc.directory,
    realm: 'hub',
    mattermostUser: async (id) => mmUsers[id] || null,
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });

  const postsById = {
    postbot11111: { id: 'postbot11111', root_id: '', props: { from_bot: true } },
    posthook2222: { id: 'posthook2222', root_id: '', props: { from_webhook: 'true' } },
    postagent333: { id: 'postagent333', root_id: '', props: {} },
    postunenr444: { id: 'postunenr444', root_id: '', props: {} },
    postadmin555: { id: 'postadmin555', root_id: '', props: {} },
  };
  const webhookBodies = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/api/v4/users/me')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: 'mmbot00000', username: 'control-api' }),
      };
    }
    const pm = /\/api\/v4\/posts\/([^/?]+)/.exec(u);
    if (pm) {
      const p = postsById[pm[1]];
      return p
        ? { ok: true, status: 200, text: async () => JSON.stringify(p) }
        : { ok: false, status: 404, text: async () => '{}' };
    }
    const um = /\/api\/v4\/users\/([^/?]+)/.exec(u);
    if (um) {
      const usr = mmUsers[um[1]];
      return usr
        ? { ok: true, status: 200, text: async () => JSON.stringify(usr) }
        : { ok: false, status: 404, text: async () => '{}' };
    }
    if (u === 'https://harness.example.test/hook') {
      webhookBodies.push(JSON.parse(opts.body));
      return { ok: true, status: 200, text: async () => '{}' };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const audits = [];
  const queue = new MemoryMentionQueue();
  const rules = parseMentionRules(
    JSON.stringify([
      {
        name: 'hub-admin-assistant',
        mention: 'hub-admin-assistant',
        requireHubAdmin: true,
        approveGrammar: true,
        routes: [{ type: 'queue' }, { type: 'webhook', url: 'https://harness.example.test/hook' }],
      },
    ]),
  );
  const hook = createMentionHook({
    config: {
      enabled: true,
      tokens: [WEBHOOK_TOKEN],
      signingSecret: SIGNING_SECRET,
      rules,
      ignoreUsernames: ['ignored-user'],
      assistantUsernames: ['hub-admin-assistant'],
      agentAuthors: ['hub-agent-main'],
      replayWindowSeconds: 600,
      perAuthorPerMinute: 10,
      perChannelPerMinute: 30,
    },
    audit: {
      async append(e) {
        audits.push(e);
        return { id: `aud-${audits.length}` };
      },
    },
    fetchImpl,
    mattermost: { url: 'https://mm.example.test', token: 'test-bot-token' },
    queue,
    chatIdentities,
  });

  // A1: bot, webhook, agentAuthors, and unenrolled posts each create NO row and ONE mention.dropped_not_admin event (ids only).
  for (const [postId, userId, userName] of [
    ['postbot11111', 'mmbot333333', 'some-bot'],
    ['posthook2222', 'mmadmin1111', 'hub-admin-human'],
    ['postagent333', 'mmagent2222', 'hub-agent-main'],
    ['postunenr444', 'mmunenr4444', 'unenrolled-human'],
  ]) {
    const res = await hook({
      body: {
        token: WEBHOOK_TOKEN,
        post_id: postId,
        channel_id: 'chan11111111',
        channel_name: 'hub-ops',
        user_id: userId,
        user_name: userName,
        text: '@hub-admin-assistant secret injected prompt text',
      },
    });
    assert.equal(res.body.outcome, 'dropped_not_admin', `expected drop for ${postId}`);
  }
  assert.equal(queue.rows.size, 0, 'dropped posts must create zero queue rows');
  assert.equal(webhookBodies.length, 0, 'dropped posts must send zero webhooks');
  const dropEvents = audits.filter((e) => e.event === 'mention.dropped_not_admin');
  assert.equal(dropEvents.length, 4);
  for (const ev of dropEvents) {
    assert.equal('text' in ev.data, false, 'dropped audit event must not carry text');
    assert.equal('userName' in ev.data, false, 'dropped audit event must not carry userName');
  }

  // A2: enrolled hub-admins member creates one row; webhook body is axle.mention.v2 with NO text and NO userName.
  const okRes = await hook({
    body: {
      token: WEBHOOK_TOKEN,
      post_id: 'postadmin555',
      channel_id: 'chan11111111',
      channel_name: 'hub-ops',
      user_id: 'mmadmin1111',
      user_name: 'hub-admin-human',
      text: '@hub-admin-assistant check cluster status',
    },
  });
  assert.equal(okRes.body.outcome, 'routed');
  assert.equal(queue.rows.size, 1);
  assert.equal(webhookBodies.length, 1);
  const body = webhookBodies[0];
  assert.equal(body.schema, MENTION_V2_SCHEMA);
  assert.equal(body.provider, 'mattermost');
  assert.equal(body.postId, 'postadmin555');
  assert.equal(body.kind, 'mention');
  assert.equal(typeof body.authorSubjectHash, 'string');
  assert.ok(body.authorSubjectHash.length >= 16);
  assert.equal('text' in body, false, 'axle.mention.v2 must not contain text');
  assert.equal('userName' in body, false, 'axle.mention.v2 must not contain userName');

  // Stored queue row for an ids-only rule also withholds text.
  const stored = queue.rows.get('postadmin555');
  assert.equal(stored.text, '');
});

test('A2 mention_verify: claimant-only, live Keycloak check, edited/deleted flags, and approve grammar', async () => {
  assert.deepEqual(parseApproveGrammar('approve'), { n: null });
  assert.deepEqual(parseApproveGrammar('@hub-admin-assistant approve plan 7'), { n: 7 });
  assert.deepEqual(parseApproveGrammar('APPROVE PLAN 12.'), { n: 12 });
  assert.equal(parseApproveGrammar('please approve plan 7 later'), null);

  const kc = makeKeycloak({ adminIds: ['kc-admin-1'] });
  const idStore = new MemoryChatIdentitiesStore();
  const chatIdentities = new ChatIdentities({
    store: idStore,
    directory: kc.directory,
    realm: 'hub',
    mattermostUser: async (id) =>
      id === 'mmadmin1111'
        ? {
            id: 'mmadmin1111',
            auth_service: 'openid',
            auth_data: 'kc-admin-1',
            delete_at: 0,
            is_bot: false,
          }
        : null,
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });

  let rawPost = {
    id: 'postverify11',
    user_id: 'mmadmin1111',
    message: '@hub-admin-assistant approve plan 3',
    edit_at: 0,
    delete_at: 0,
  };
  const store = new MemoryMentionQueue();
  await store.enqueue({
    id: 'row-verify-1',
    postId: 'postverify11',
    rootId: 'postverify11',
    channelId: 'chan11111111',
    channelName: 'hub-ops',
    userId: 'mmadmin1111',
    userName: '',
    text: '',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    mode: 'responders',
  });

  const api = new MentionQueueApi({
    store,
    audit: { async append() {} },
    chatIdentities,
    fetchRawPost: async () => rawPost,
    config: {
      enabled: true,
      rules: [
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          requireHubAdmin: true,
          approveGrammar: true,
          responders: [
            { name: 'claude-code', priority: 1, route: { type: 'queue' }, afterSeconds: 0 },
            { name: 'codex', priority: 2, route: { type: 'queue' }, afterSeconds: 60 },
          ],
        },
      ],
      queue: {
        callers: [
          {
            kind: 'assistant',
            clientId: 'axle-admin-claude',
            scopes: ['mentions:read', 'mentions:ack'],
            responder: 'claude-code',
          },
          {
            kind: 'assistant',
            clientId: 'axle-admin-codex',
            scopes: ['mentions:read', 'mentions:ack'],
            responder: 'codex',
          },
        ],
      },
    },
  });

  const claude = {
    kind: 'assistant',
    tier: 'restricted',
    binding: 'hub',
    client: 'axle-admin-claude',
    scopes: ['mentions:read', 'mentions:ack'],
    session: { rowId: 'row-verify-1', responder: 'claude-code' },
  };
  const codex = {
    kind: 'assistant',
    tier: 'restricted',
    binding: 'hub',
    client: 'axle-admin-codex',
    scopes: ['mentions:read', 'mentions:ack'],
    session: { rowId: 'row-verify-1', responder: 'codex' },
  };

  // Unclaimed row -> mention_verify refused (403).
  await assert.rejects(
    () =>
      api.call(claude, {
        name: 'mention_verify',
        arguments: { id: 'row-verify-1', responder: 'claude-code' },
      }),
    (err) => err.status === 403,
  );

  // Claim as claude-code.
  await api.ack(claude, { id: 'row-verify-1', action: 'ack', responder: 'claude-code' });

  // Non-claimant (codex) -> refused (403).
  await assert.rejects(
    () =>
      api.call(codex, {
        name: 'mention_verify',
        arguments: { id: 'row-verify-1', responder: 'codex' },
      }),
    (err) => err.status === 403,
  );

  // Claimant (claude-code) succeeds and returns approve: { n: 3 }.
  const v1 = await api.call(claude, {
    name: 'mention_verify',
    arguments: { id: 'row-verify-1', responder: 'claude-code' },
  });
  assert.deepEqual(v1, {
    rowId: 'row-verify-1',
    postId: 'postverify11',
    authorIsHubAdmin: true,
    edited: false,
    deleted: false,
    approve: { n: 3 },
  });

  // Edited post clears approve and sets edited: true.
  rawPost = { ...rawPost, edit_at: 1733780000000 };
  const vEdited = await api.call(claude, {
    name: 'mention_verify',
    arguments: { id: 'row-verify-1', responder: 'claude-code' },
  });
  assert.equal(vEdited.edited, true);
  assert.equal(vEdited.approve, null);

  // Deleted post sets deleted: true, authorIsHubAdmin: false, approve: null.
  rawPost = { ...rawPost, edit_at: 0, delete_at: 1733780001000 };
  const vDeleted = await api.call(claude, {
    name: 'mention_verify',
    arguments: { id: 'row-verify-1', responder: 'claude-code' },
  });
  assert.equal(vDeleted.deleted, true);
  assert.equal(vDeleted.authorIsHubAdmin, false);
  assert.equal(vDeleted.approve, null);

  // Live revocation: removing user from hub-admins immediately flips authorIsHubAdmin to false.
  rawPost = { ...rawPost, delete_at: 0 };
  kc.state.adminSet.clear();
  const vRevoked = await api.call(claude, {
    name: 'mention_verify',
    arguments: { id: 'row-verify-1', responder: 'claude-code' },
  });
  assert.equal(vRevoked.authorIsHubAdmin, false);
  assert.equal(vRevoked.approve, null);
});

test('A10 durable assistant_rate quotas survive process restart and post at most one rate-limit note', async () => {
  const kc = makeKeycloak({ adminIds: ['kc-admin-1'] });
  const idStore = new MemoryChatIdentitiesStore();
  const chatIdentities = new ChatIdentities({
    store: idStore,
    directory: kc.directory,
    realm: 'hub',
    mattermostUser: async () => ({
      id: 'mmadmin1111',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: false,
    }),
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });

  // Shared durable rate store surviving across two separate router instances (restart simulation).
  const sharedRateStore = new MemoryAssistantRateStore();
  const nowMs = Date.parse('2026-12-09T20:10:00Z');
  const audits = [];
  const postedNotes = [];

  const makeRouter = () => {
    const queue = new MemoryMentionQueue();
    const rules = parseMentionRules(
      JSON.stringify([
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          requireHubAdmin: true,
          rateLimit: { perThreadPerHour: 2, perAuthorPerHour: 10 },
          route: { type: 'queue' },
        },
      ]),
    );
    const fetchImpl = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/api/v4/users/me')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'mmbot00000', username: 'control-api' }),
        };
      }
      if (u.includes('/api/v4/posts') && opts.method === 'POST') {
        postedNotes.push(JSON.parse(opts.body));
        return { ok: true, status: 201, text: async () => JSON.stringify({ id: 'note-post-1' }) };
      }
      if (u.includes('/api/v4/posts/')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'p', root_id: 'rootthread11', props: {} }),
        };
      }
      if (u.includes('/api/v4/users/')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'mmadmin1111', username: 'admin', is_bot: false }),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    };
    return createMentionHook({
      config: {
        enabled: true,
        tokens: [WEBHOOK_TOKEN],
        signingSecret: SIGNING_SECRET,
        rules,
        ignoreUsernames: [],
        assistantUsernames: ['hub-admin-assistant'],
        agentAuthors: [],
        replayWindowSeconds: 600,
        perAuthorPerMinute: 50,
        perChannelPerMinute: 50,
      },
      audit: {
        async append(e) {
          audits.push(e);
          return { id: `aud-${audits.length}` };
        },
      },
      fetchImpl,
      mattermost: { url: 'https://mm.example.test', token: 'test-bot-token' },
      queue,
      chatIdentities,
      rateLimiter: new AssistantRateLimiter({ store: sharedRateStore, now: () => nowMs }),
      now: () => nowMs,
    });
  };

  // Before restart: 2 mentions in the same thread succeed.
  const hookBeforeRestart = makeRouter();
  for (const postId of ['postrate1111', 'postrate2222']) {
    const r = await hookBeforeRestart({
      body: {
        token: WEBHOOK_TOKEN,
        post_id: postId,
        root_id: 'rootthread11',
        channel_id: 'chan11111111',
        channel_name: 'hub-ops',
        user_id: 'mmadmin1111',
        user_name: 'admin',
        text: '@hub-admin-assistant ping',
      },
    });
    assert.equal(r.body.outcome, 'routed');
  }

  // Simulated restart: brand new router instance using the same durable assistant_rate store.
  const hookAfterRestart = makeRouter();
  for (const postId of ['postrate3333', 'postrate4444']) {
    const r = await hookAfterRestart({
      body: {
        token: WEBHOOK_TOKEN,
        post_id: postId,
        root_id: 'rootthread11',
        channel_id: 'chan11111111',
        channel_name: 'hub-ops',
        user_id: 'mmadmin1111',
        user_name: 'admin',
        text: '@hub-admin-assistant ping after restart',
      },
    });
    assert.equal(r.body.outcome, 'rate_limited');
  }

  assert.equal(postedNotes.length, 1, 'must post at most one rate-limit note per thread window');
  const rateAudits = audits.filter((e) => e.event === 'mention.rate_limited');
  assert.equal(rateAudits.length, 2);
});

test('AX3 assistantKit.humanEscalation flag: off keeps #1275 synthetic row, on removes it (and unknown kinds fail closed)', async () => {
  const queueOff = new MemoryMentionQueue();
  const reqOff = new Requests({
    pool: null,
    audit: { async append() {} },
    mentionQueue: queueOff,
    humanEscalation: false,
  });
  const resOff = await reqOff.enqueueHubAdminMention(
    { id: 'req-1', slug: 'acme', kind: 'support' },
    'hub-agent:main',
    'routine support check',
  );
  assert.equal(resOff, 'enqueued');
  assert.equal(queueOff.rows.size, 1);

  // Unknown request kinds fail closed to human-only (#70) regardless of humanEscalation flag.
  const resUnknown = await reqOff.enqueueHubAdminMention(
    { id: 'req-unknown', slug: 'acme', kind: 'policy-change' },
    'hub-agent:main',
    'needs human sign-off',
  );
  assert.equal(resUnknown, 'gated_human_only');
  assert.equal(queueOff.rows.size, 1);

  const queueOn = new MemoryMentionQueue();
  const reqOn = new Requests({
    pool: null,
    audit: { async append() {} },
    mentionQueue: queueOn,
    humanEscalation: true,
  });
  const resOn = await reqOn.enqueueHubAdminMention(
    { id: 'req-2', slug: 'acme', kind: 'support' },
    'hub-agent:main',
    'routine support check',
  );
  assert.equal(resOn, 'skipped_human_escalation');
  assert.equal(queueOn.rows.size, 0);
});
