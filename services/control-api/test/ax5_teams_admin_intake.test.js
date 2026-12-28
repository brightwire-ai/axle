// AX5 Teams admin intake tests (PRD hub-admin-assistant-kit 9.3, A13):
// Recorded activity matrix:
// - forged JWT (bad sig, wrong issuer, wrong audience, expired, untrusted serviceUrl)
// - foreign tenant
// - wrong channel / wrong team
// - group chat and personal chat
// - application / bot sender
// - missing bot mention entity
// - non-member / unenrolled author (live Keycloak check, ids-only drop audit)
// - valid enrolled hub-admin mention -> queued cleanly, duplicate activity deduplicated
// - server-selected admin bot reply identity on hub_chat_reply with responder + one-reply lock
// - default-off config (TEAMS_ADMIN_INTAKE_ENABLED unset -> disabled)

import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { createTeamsAdminIntakeHook } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { HubChatTools } from '../src/hub-chat.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import {
  BOT_FRAMEWORK_ISSUER,
  BotFrameworkVerifier,
  isTrustedServiceUrl,
  TeamsAdminIntake,
} from '../src/teams-admin-intake.js';

const TENANT_ID = '11111111-2222-3333-4444-555555555555';
const FOREIGN_TENANT_ID = '99999999-8888-7777-6666-555555555555';
const TEAM_ID = 'aaaa1111-bbbb-2222-cccc-333333333333';
const CHANNEL_ID = '19:adminchan0123456789@thread.tacv2';
const ADMIN_BOT_APP_ID = '22222222-3333-4444-5555-666666666666';
const ADMIN_OID = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
const OUTSIDER_OID = '66666666-5555-4444-3333-222222222222';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function makeKeyPair(kid = 'bf-key-1') {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { privateKey, jwk, kid };
}

function signJwt(payload, privateKey, kid = 'bf-key-1') {
  const header = { alg: 'RS256', typ: 'JWT', kid };
  const input = `${b64url(header)}.${b64url(payload)}`;
  const sig = createSign('RSA-SHA256').update(input).sign(privateKey).toString('base64url');
  return `${input}.${sig}`;
}

function makeActivity(overrides = {}) {
  return {
    type: 'message',
    id: '1733800000123',
    timestamp: '2026-12-10T18:00:00.000Z',
    serviceUrl: SERVICE_URL,
    channelId: 'msteams',
    from: {
      id: '29:user-handle-1',
      name: 'Hub Admin',
      aadObjectId: ADMIN_OID,
      role: 'user',
    },
    conversation: {
      id: `${CHANNEL_ID};messageid=1733800000001`,
      conversationType: 'channel',
      tenantId: TENANT_ID,
      isGroup: true,
    },
    recipient: {
      id: `28:${ADMIN_BOT_APP_ID}`,
      name: 'Axle Admin Assistant',
    },
    text: '<at>Axle Admin Assistant</at> status check',
    entities: [
      {
        type: 'mention',
        mentioned: { id: `28:${ADMIN_BOT_APP_ID}`, name: 'Axle Admin Assistant' },
        text: '<at>Axle Admin Assistant</at>',
      },
    ],
    channelData: {
      tenant: { id: TENANT_ID },
      teamsTeamId: TEAM_ID,
      teamsChannelId: CHANNEL_ID,
      team: { id: TEAM_ID },
      channel: { id: CHANNEL_ID },
    },
    replyToId: '1733800000001',
    ...overrides,
  };
}

test('AX5: isTrustedServiceUrl enforces HTTPS and official Bot Framework hosts only', () => {
  assert.equal(isTrustedServiceUrl('https://smba.trafficmanager.net/amer/'), true);
  assert.equal(isTrustedServiceUrl('https://smba.trafficmanager.net/emea/'), true);
  assert.equal(isTrustedServiceUrl('https://eastus.api.botframework.com/'), true);
  assert.equal(isTrustedServiceUrl('http://smba.trafficmanager.net/amer/'), false);
  assert.equal(isTrustedServiceUrl('https://evil.example.com/amer/'), false);
  assert.equal(isTrustedServiceUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isTrustedServiceUrl('https://user:pass@smba.trafficmanager.net/'), false);
});

test('AX5 A13: recorded activity refusal matrix (forged JWT, foreign tenant, wrong channel, group/personal chat, app sender, non-member, duplicate)', async () => {
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const validKey = makeKeyPair('bf-valid');
  const forgedKey = makeKeyPair('bf-valid'); // same kid, wrong private key!

  const verifier = new BotFrameworkVerifier({
    appId: ADMIN_BOT_APP_ID,
    jwks: { keys: [validKey.jwk] },
    now: () => nowMs,
  });

  const store = new MemoryMentionQueue({ now: () => nowMs });
  const audits = [];
  const audit = { append: async (e) => audits.push(e) };
  const chatIdentities = {
    resolveHubAdminAuthor: async ({ provider, providerUserId, tenantId }) => {
      if (
        provider === 'teams' &&
        providerUserId === ADMIN_OID &&
        tenantId.toLowerCase() === TENANT_ID
      ) {
        return { ok: true, keycloakSubject: 'kc-admin-1' };
      }
      return { ok: false, reason: 'not_hub_admin' };
    },
  };

  const intake = new TeamsAdminIntake({
    enabled: true,
    appId: ADMIN_BOT_APP_ID,
    tenantId: TENANT_ID,
    allow: [{ teamId: TEAM_ID, channelId: CHANNEL_ID }],
    rule: 'hub-admin-assistant',
    verifier,
    store,
    chatIdentities,
    audit,
    hubSlug: 'example-hub',
    now: () => nowMs,
  });

  const hook = createTeamsAdminIntakeHook({ intake });
  const goodToken = signJwt(
    {
      iss: BOT_FRAMEWORK_ISSUER,
      aud: ADMIN_BOT_APP_ID,
      iat: nowSec - 10,
      exp: nowSec + 300,
      serviceurl: SERVICE_URL,
    },
    validKey.privateKey,
    validKey.kid,
  );
  const callHook = (body, token = goodToken) =>
    hook({
      req: { headers: token ? { authorization: `Bearer ${token}` } : {} },
      body,
    });

  // 1. Missing bearer -> 401
  await assert.rejects(
    () => callHook(makeActivity(), ''),
    (e) => e.status === 401,
  );

  // 2. Forged JWT (wrong signature) -> 401
  const forgedToken = signJwt(
    {
      iss: BOT_FRAMEWORK_ISSUER,
      aud: ADMIN_BOT_APP_ID,
      iat: nowSec - 10,
      exp: nowSec + 300,
      serviceurl: SERVICE_URL,
    },
    forgedKey.privateKey,
    forgedKey.kid,
  );
  await assert.rejects(
    () => callHook(makeActivity(), forgedToken),
    (e) => e.status === 401,
  );

  // 3. Wrong audience -> 401
  const wrongAudToken = signJwt(
    {
      iss: BOT_FRAMEWORK_ISSUER,
      aud: 'other-bot-app-id',
      iat: nowSec - 10,
      exp: nowSec + 300,
    },
    validKey.privateKey,
    validKey.kid,
  );
  await assert.rejects(
    () => callHook(makeActivity(), wrongAudToken),
    (e) => e.status === 401,
  );

  // 4. Expired token -> 401
  const expiredToken = signJwt(
    {
      iss: BOT_FRAMEWORK_ISSUER,
      aud: ADMIN_BOT_APP_ID,
      iat: nowSec - 600,
      exp: nowSec - 60,
    },
    validKey.privateKey,
    validKey.kid,
  );
  await assert.rejects(
    () => callHook(makeActivity(), expiredToken),
    (e) => e.status === 401,
  );

  // 5. Untrusted / SSRF serviceUrl -> 403
  await assert.rejects(
    () => callHook(makeActivity({ serviceUrl: 'https://evil.example.com/bf/' })),
    (e) => e.status === 403,
  );

  // 6. Foreign tenant -> 403
  await assert.rejects(
    () =>
      callHook(
        makeActivity({
          channelData: {
            tenant: { id: FOREIGN_TENANT_ID },
            teamsTeamId: TEAM_ID,
            teamsChannelId: CHANNEL_ID,
          },
        }),
      ),
    (e) => e.status === 403 && /foreign_tenant/i.test(e.message),
  );

  // 7. Wrong channel -> 403
  await assert.rejects(
    () =>
      callHook(
        makeActivity({
          channelData: {
            tenant: { id: TENANT_ID },
            teamsTeamId: TEAM_ID,
            teamsChannelId: '19:otherchannel@thread.tacv2',
          },
        }),
      ),
    (e) => e.status === 403 && /channel_not_allowed/i.test(e.message),
  );

  // 8. Group chat -> 403
  await assert.rejects(
    () =>
      callHook(
        makeActivity({
          conversation: {
            id: '19:groupchat001@thread.v2',
            conversationType: 'groupChat',
            tenantId: TENANT_ID,
          },
        }),
      ),
    (e) => e.status === 403 && /chat_type_not_allowed/i.test(e.message),
  );

  // 9. Personal (1:1) chat -> 403
  await assert.rejects(
    () =>
      callHook(
        makeActivity({
          conversation: {
            id: 'a:1personalchat001',
            conversationType: 'personal',
            tenantId: TENANT_ID,
          },
        }),
      ),
    (e) => e.status === 403 && /chat_type_not_allowed/i.test(e.message),
  );

  // 10. Application / bot sender -> 403
  await assert.rejects(
    () =>
      callHook(
        makeActivity({
          from: { id: '28:some-other-bot', name: 'Other Bot', role: 'bot' },
        }),
      ),
    (e) => e.status === 403 && /application_sender/i.test(e.message),
  );

  // 11. No bot mention entity -> ignored safely, zero queue row
  const noMention = await callHook(makeActivity({ entities: [] }));
  assert.equal(noMention.status, 200);
  assert.equal(noMention.body.accepted, false);
  assert.equal(noMention.body.reason, 'no_bot_mention');

  // 12. Non-member / unenrolled human author -> 403, ids-only mention.dropped_not_admin audit, zero row
  await assert.rejects(
    () =>
      callHook(
        makeActivity({
          from: { id: '29:outsider', name: 'Outsider', aadObjectId: OUTSIDER_OID, role: 'user' },
          text: '<at>Axle Admin Assistant</at> SECRET_TEXT_MUST_NOT_BE_IN_AUDIT',
        }),
      ),
    (e) => e.status === 403 && /not_hub_admin/i.test(e.message),
  );
  const dropAudit = audits.find((a) => a.event === 'mention.dropped_not_admin');
  assert.ok(dropAudit, 'must emit mention.dropped_not_admin audit');
  assert.equal(
    JSON.stringify(dropAudit).includes('SECRET_TEXT_MUST_NOT_BE_IN_AUDIT'),
    false,
    'ids-only drop audit must never contain message text',
  );
  assert.equal(store.rows.size, 0, 'refused activities must create zero queue rows');

  // 13. Valid enrolled hub-admin mention -> accepted & enqueued (ids-only, no text stored!)
  const okRes = await callHook(makeActivity());
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.accepted, true);
  assert.equal(okRes.body.duplicate, false);
  assert.equal(store.rows.size, 1);
  const queued = [...store.rows.values()][0];
  assert.equal(queued.text, '', 'AX5/AX3 ids-only row must not store message text');
  assert.equal(queued.rule, 'hub-admin-assistant');
  assert.equal(queued.channelId, CHANNEL_ID);
  assert.equal(queued.teamId, TEAM_ID);

  // 14. Duplicate activity -> deduplicated cleanly, still 1 queue row
  const dupRes = await callHook(makeActivity());
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.body.accepted, true);
  assert.equal(dupRes.body.duplicate, true);
  assert.equal(dupRes.body.postId, okRes.body.postId);
  assert.equal(store.rows.size, 1);
});

test('AX5: hub_chat_reply with responder posts as admin bot and enforces one-reply-per-claim lock', async () => {
  const nowMs = 1_700_000_000_000;
  const store = new MemoryMentionQueue({ now: () => nowMs });
  const mentionQueue = new MentionQueueApi({
    store,
    config: {
      enabled: true,
      assistantQueueEnabled: true,
      rules: [
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          responders: [
            { name: 'claude-poller', priority: 1, route: { type: 'queue' }, afterSeconds: 0 },
          ],
        },
      ],
      queue: {
        maxPending: 500,
        retentionHours: 168,
        maxWaitSeconds: 0,
        claimTimeoutSeconds: 600,
        callers: [{ kind: 'human', role: 'hub-admin', scopes: ['mentions:read', 'mentions:ack'] }],
      },
    },
    audit: { append: async () => {} },
    hubChatProvider: 'teams',
    now: () => nowMs,
  });

  const threadId = `${CHANNEL_ID};messageid=1733800000001`;
  const postId = 'teams:11223344556677889900aabb';
  await store.enqueue({
    id: 'row-reply-1',
    postId,
    rootId: threadId,
    channelId: CHANNEL_ID,
    channelName: 'Hub Admin',
    teamId: TEAM_ID,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    userId: ADMIN_OID,
    userName: 'admin',
    text: '',
    mode: 'responders',
    kind: 'mention',
    createdAt: new Date(nowMs).toISOString(),
  });

  const adminPrincipal = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    client: 'mcp-axle',
    subject: 'kc-admin-1',
    email: 'admin@example.test',
    scopes: ['mentions:read', 'mentions:ack'],
  };
  await mentionQueue.ack(adminPrincipal, {
    postId,
    action: 'ack',
    responder: 'claude-poller',
  });

  const hubBotReplies = [];
  const adminBotReplies = [];
  const hubChat = new HubChatTools({
    provider: 'teams',
    config: { enabled: true, allowWrites: true },
    teams: {
      configured: true,
      client: { scrub: (s) => s },
      reply: async (args) => {
        hubBotReplies.push(args);
        return { channelId: CHANNEL_ID, postId: 'hub-reply-1', rootId: '1733800000001' };
      },
    },
    adminBot: {
      configured: true,
      client: { scrub: (s) => s },
      reply: async (args) => {
        adminBotReplies.push(args);
        return { channelId: CHANNEL_ID, postId: 'admin-reply-1', rootId: '1733800000001' };
      },
    },
    mentionQueue,
    audit: { append: async () => {} },
    slug: 'example-hub',
  });

  // Calling hub_chat_reply WITH responder routes through adminBot (not hubBot) and consumes the claim reply slot!
  const first = await hubChat.call(adminPrincipal, {
    name: 'hub_chat_reply',
    arguments: {
      threadId,
      message: 'Status report from Axle Admin Assistant',
      responder: 'claude-poller',
    },
  });
  assert.equal(first.postId, 'admin-reply-1');
  assert.equal(first.replyIdentity, 'admin-bot');
  assert.equal(adminBotReplies.length, 1);
  assert.equal(hubBotReplies.length, 0);

  // Second reply on the same claimed thread is refused with 409 (one-reply rule bound to claim)!
  await assert.rejects(
    () =>
      hubChat.call(adminPrincipal, {
        name: 'hub_chat_reply',
        arguments: {
          threadId,
          message: 'Duplicate reply must be refused',
          responder: 'claude-poller',
        },
      }),
    (err) => err.status === 409,
  );
});

test('AX5: loadConfig keeps teamsAdminIntake off by default and parses allowlist when enabled', () => {
  const baseEnv = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  const offCfg = loadConfig(baseEnv);
  assert.equal(offCfg.teamsAdminIntake.enabled, false);
  assert.deepEqual(offCfg.teamsAdminIntake.allow, []);

  const onCfg = loadConfig({
    ...baseEnv,
    TEAMS_ADMIN_INTAKE_ENABLED: 'true',
    TEAMS_ADMIN_BOT_APP_ID: ADMIN_BOT_APP_ID,
    TEAMS_ADMIN_BOT_SECRET: 'bot-secret-value',
    TEAMS_ADMIN_INTAKE_TENANT_ID: TENANT_ID,
    TEAMS_ADMIN_INTAKE_ALLOW: JSON.stringify([{ teamId: TEAM_ID, channelId: CHANNEL_ID }]),
  });
  assert.equal(onCfg.teamsAdminIntake.enabled, true);
  assert.equal(onCfg.teamsAdminIntake.appId, ADMIN_BOT_APP_ID);
  assert.equal(onCfg.teamsAdminIntake.tenantId, TENANT_ID);
  assert.equal(onCfg.teamsAdminIntake.allow.length, 1);
  assert.equal(onCfg.teamsAdminIntake.allow[0].channelId, CHANNEL_ID);
});
