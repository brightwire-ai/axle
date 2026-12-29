import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { isAllowedAssistantCardMove } from '../src/assistant-session-contract.js';
import { AssistantSessions } from '../src/assistant-sessions.js';
import { createAuthenticator } from '../src/auth.js';
import { HubAdminPolicy } from '../src/hub-admin-policy.js';
import { HubChatTools, HubTeams } from '../src/hub-chat.js';
import { HubMattermost } from '../src/hub-mattermost.js';
import { HubMemory } from '../src/hub-memory.js';
import { HubPlanka } from '../src/hub-planka.js';
import { TenantJwtSigner } from '../src/jwt.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { OidcVerifier } from '../src/oidc.js';
import { Repos } from '../src/repos.js';
import { ASSISTANT_RESTRICTED_SCOPES } from '../src/scopes.js';
import {
  claims,
  HUB_ISSUER,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const HUB_TOKEN = 'hub-token-ax2-test-0123456789abcdef';
const ASSISTANT_CLIENT = 'axle-admin-example';
const OTHER_SA_CLIENT = 'axle-responder-legacy';

const hubKey = makeKey('RS256', 'hub-rsa-ax2');
const edKey = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });

function saClaims(clientId, overrides = {}) {
  return claims({
    sub: `sa-${clientId}`,
    email: undefined,
    email_verified: undefined,
    amr: undefined,
    acr: undefined,
    azp: 'mcp-axle',
    groups: ['/hub-admins'],
    preferred_username: `service-account-${clientId}`,
    ...overrides,
  });
}

function makeFakeMemoryPool() {
  const rows = [];
  return {
    rows,
    async query(sql, args = []) {
      if (/COUNT\(\*\)/i.test(sql)) return { rows: [{ n: rows.length }], rowCount: 1 };
      if (/INSERT INTO hub_memory_notes/i.test(sql)) {
        const row = {
          id: args[0],
          kind: args[1],
          text: args[2],
          source: args[3],
          note_date: args[4],
          author: args[5],
          status: 'queued',
        };
        rows.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (/FROM hub_memory_notes/i.test(sql)) return { rows: [], rowCount: 0 };
      if (/to_regclass/i.test(sql)) return { rows: [{ ok: null }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
}

function makeStubPlankaGateway() {
  const calls = [];
  const cardListById = {
    1001: { listId: 'list-blockers', listName: 'Blockers' },
    1002: { listId: 'list-inprogress', listName: 'In Progress' },
    2002: { listId: 'list-blockers', listName: 'Blockers' },
  };
  return {
    calls,
    cardListById,
    async call(slug, name, args) {
      calls.push({ slug, name, args });
      if (name === 'planka_status') return { configured: true, writesEnabled: true };
      if (name === 'planka_list_projects') {
        return {
          items: [{ id: 'proj-1', name: 'Hub operations' }],
          included: {
            boards: [{ id: 'board-1', projectId: 'proj-1', name: 'Hub ops' }],
          },
        };
      }
      if (name === 'planka_list_lists') {
        return {
          lists: [
            { id: 'list-blockers', name: 'Blockers' },
            { id: 'list-todo', name: 'To Do' },
            { id: 'list-inprogress', name: 'In Progress' },
            { id: 'list-review', name: 'Human Review' },
            { id: 'list-done', name: 'Done' },
          ],
        };
      }
      if (name === 'planka_get_card') {
        const info = cardListById[String(args.cardId)] || {
          listId: 'list-todo',
          listName: 'To Do',
        };
        return {
          item: {
            id: String(args.cardId),
            boardId: 'board-1',
            listId: info.listId,
            listName: info.listName,
            name: `Card ${args.cardId}`,
          },
        };
      }
      if (name === 'planka_create_comment') {
        return { id: 'comment-1', cardId: args.cardId, text: args.text };
      }
      if (name === 'planka_move_card') {
        return { ok: true, cardId: args.cardId, listName: args.listName || args.listId };
      }
      if (name === 'planka_set_checklist_item') {
        return { ok: true, cardId: args.cardId, isCompleted: args.isCompleted };
      }
      return { ok: true };
    },
  };
}

async function startFixture({ nowFn = () => Date.now(), writeCap = 10 } = {}) {
  const clock = { t: nowFn() };
  const now = () => clock.t;
  const oidc = new OidcVerifier({
    config: {
      ...oidcConfig({
        issuers: [{ binding: 'hub', issuer: HUB_ISSUER, jwksUrl: HUB_JWKS }],
      }),
      assistantClients: [ASSISTANT_CLIENT],
    },
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
    now,
  });

  const tenantJwt = new TenantJwtSigner({ privateKeyPem: edKey, ttlSeconds: 3600, now });
  const mentionStore = new MemoryMentionQueue({ now });
  const assistantSessions = new AssistantSessions({
    signer: tenantJwt,
    hubId: 'hub',
    writeCap,
    now,
    lookupRow: (rowId) => mentionStore.locate({ id: rowId }),
  });

  const mentionQueue = new MentionQueueApi({
    store: mentionStore,
    assistantSessions,
    audit: { async append() {} },
    config: {
      enabled: true,
      rules: [
        {
          name: 'hub-admin',
          mention: '@hub-admin-assistant',
          responders: [
            { name: 'claude-code', priority: 1, route: { type: 'queue' }, afterSeconds: 0 },
          ],
        },
      ],
      queue: {
        enabled: true,
        callers: [
          {
            kind: 'service-account',
            clientId: ASSISTANT_CLIENT,
            responder: 'claude-code',
            scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
          },
          {
            kind: 'service-account',
            clientId: OTHER_SA_CLIENT,
            responder: 'legacy',
            scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
          },
        ],
      },
    },
    now,
  });

  const plankaGateway = makeStubPlankaGateway();
  const hubPlanka = new HubPlanka({
    slug: 'hub',
    config: { enabled: true, allowWrites: true, projects: ['Hub operations'], humanWrites: true },
    client: plankaGateway,
    assistantSessions,
    now,
  });

  const teamsCalls = [];
  const teamsClient = {
    credentialPresent: true,
    botUserId: 'bot-1',
    async graph(path) {
      if (path.includes('/channels')) {
        return {
          ok: true,
          status: 200,
          body: {
            value: [
              { id: '19:chan1@thread.tacv2', displayName: 'hub-ops', membershipType: 'standard' },
            ],
          },
        };
      }
      return { ok: true, status: 200, body: { value: [] } };
    },
    async replyToThread(serviceUrl, channelId, rootId, message) {
      teamsCalls.push({ serviceUrl, channelId, rootId, message });
      return { ok: true, id: 'reply-teams-1' };
    },
    async postToChannel(serviceUrl, channelId, message) {
      teamsCalls.push({ kind: 'post', serviceUrl, channelId, message });
      return { ok: true, id: 'post-teams-1' };
    },
  };
  const hubTeams = new HubTeams({
    client: teamsClient,
    teams: {
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      teamId: '11111111-1111-1111-1111-111111111111',
    },
    now,
  });
  const hubChat = new HubChatTools({
    provider: 'teams',
    teams: hubTeams,
    config: { enabled: true, allowWrites: true },
    assistantSessions,
  });

  const mattermostPosts = [];
  const hubMattermost = new HubMattermost({
    config: {
      enabled: true,
      allowWrites: true,
      url: 'https://chat.example.test',
      team: 'hub',
      channels: ['hub-ops'],
      assistantToken: 'mm-assistant-token',
    },
    assistantSessions,
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/users/me'))
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'mm-bot-1', username: 'hub-admin-assistant' }),
        };
      if (u.includes('/teams/name/hub'))
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'team-1', name: 'hub' }),
        };
      if (u.includes('/teams/team-1/channels')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify([
              {
                id: 'chan-1',
                team_id: 'team-1',
                name: 'hub-ops',
                display_name: 'Hub Ops',
                type: 'O',
              },
            ]),
        };
      }
      if (u.endsWith('/posts/aaaaaaaaaaaaaaaaaaaaaaaaaa')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
              channel_id: 'chan-1',
              root_id: '',
              message: 'thread 1 root',
            }),
        };
      }
      if (u.endsWith('/posts/bbbbbbbbbbbbbbbbbbbbbbbbbb')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: 'bbbbbbbbbbbbbbbbbbbbbbbbbb',
              channel_id: 'chan-1',
              root_id: '',
              message: 'thread 2 root',
            }),
        };
      }
      if (u.endsWith('/posts') && init?.method === 'POST') {
        const body = JSON.parse(init.body);
        mattermostPosts.push(body);
        return {
          ok: true,
          status: 201,
          text: async () =>
            JSON.stringify({
              id: 'cccccccccccccccccccccccccc',
              channel_id: body.channel_id,
              root_id: body.root_id || '',
              message: body.message,
            }),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
    now,
  });

  const hubAdminPolicy = new HubAdminPolicy({
    github: {
      async getFile() {
        return {
          sha: 'abc1234',
          text: readFileSync(
            new URL('../../../fleet-template/policies/hub-admin.yaml', import.meta.url),
            'utf8',
          ),
        };
      },
    },
    config: {
      enabled: true,
      repo: 'example-org/example-fleet',
      callers: [{ kind: 'service-account', clientId: ASSISTANT_CLIENT }],
    },
    now,
  });

  const memoryPool = makeFakeMemoryPool();
  const hubMemory = new HubMemory({
    pool: memoryPool,
    config: {
      enabled: true,
      callers: [{ kind: 'service-account', clientId: ASSISTANT_CLIENT }],
    },
    assistantSessions,
    now,
  });

  const repos = new Repos({
    github: {
      async getPull() {
        return {
          number: 42,
          state: 'open',
          draft: false,
          head: { sha: 'deadbeef' },
          base: { ref: 'main' },
          user: { login: 'author' },
        };
      },
      async listPullFiles() {
        return [{ filename: 'docs/notes.md', status: 'modified' }];
      },
      async listCheckRuns() {
        return [{ name: 'ci', status: 'completed', conclusion: 'success' }];
      },
      async listReviews() {
        return [];
      },
      async mergePull() {
        return { merged: true, sha: 'deadbeef' };
      },
      async ensureIssueLabel() {},
      async createIssue(repo, { title, body, labels }) {
        return {
          number: 777,
          url: `https://github.com/${repo}/issues/777`,
          title,
          body,
          labels,
        };
      },
    },
    config: {
      allowlist: 'example-org/example-fleet',
      issueAllowlist: 'example-org/axle',
      org: 'example-org',
    },
    fleetRepo: 'example-org/example-fleet',
    loadPolicy: async () => ({
      classes: { a: ['docs/**'], b: ['hub/**'], core: ['.github/**'] },
      hubAdmin: { mergeWithoutApproval: true },
    }),
  });

  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async () => null,
    oidc,
    verifyAssistantSession: (token) => assistantSessions.verify(token),
  });

  const router = buildRouter({
    audit: { async append() {} },
    tenants: {
      async list() {
        return [{ slug: 'acme', status: 'active' }];
      },
      async mustExist(slug) {
        return { slug };
      },
    },
    fleetStatus: {
      async status() {
        return { tenants: [], hub: [] };
      },
    },
    repos,
    mentionQueue,
    assistantSessions,
    hubPlanka,
    hubChat,
    hubMattermost,
    hubAdminPolicy,
    hubMemory,
    hubRunners: {
      async call() {
        return { ok: true };
      },
    },
    requests: {
      async list() {
        return [];
      },
      async decide() {
        return { ok: true };
      },
      async markApplied() {
        return { ok: true };
      },
    },
    confirmations: {
      async create() {
        return { id: 'conf-1' };
      },
      async accept() {
        return { ok: true };
      },
    },
    secrets: {
      async list() {
        return { items: [] };
      },
      async setValue() {
        return { ok: true };
      },
    },
    directives: {
      async create() {
        return { id: 'dir-1' };
      },
    },
    runners: {
      async list() {
        return [];
      },
      async create() {
        return { id: 'run-1' };
      },
    },
    conversations: {
      async start() {
        return { conversationId: 'conv-1' };
      },
    },
  });

  const server = createServer(createHandler({ router, authenticator }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function req(method, path, { token = null, body = undefined } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }

  return {
    base,
    clock,
    req,
    oidc,
    tenantJwt,
    mentionStore,
    assistantSessions,
    plankaGateway,
    teamsCalls,
    mattermostPosts,
    memoryPool,
    close: () => server.close(),
  };
}

test('oidc maps listed assistantClients to kind assistant (never hub-admin) and keeps unlisted service-account refused on merge (R4)', async () => {
  const fx = await startFixture();
  try {
    const assistantToken = mint(hubKey, saClaims(ASSISTANT_CLIENT));
    const legacySaToken = mint(hubKey, saClaims(OTHER_SA_CLIENT));

    const pAssistant = await fx.oidc.verify(assistantToken);
    assert.equal(pAssistant.kind, 'assistant');
    assert.equal(pAssistant.role, 'hub-admin-assistant');
    assert.equal(pAssistant.tier, 'poller');
    assert.equal(pAssistant.binding, 'hub');
    assert.equal(pAssistant.client, ASSISTANT_CLIENT);
    assert.equal(pAssistant.coreApproval, false);

    const pLegacy = await fx.oidc.verify(legacySaToken);
    assert.equal(pLegacy.kind, 'service-account');
    assert.equal(pLegacy.role, '');
    assert.equal(pLegacy.client, OTHER_SA_CLIENT);

    // R4 proof: old poller service-account token is still refused on merge over direct REST.
    const legacyMerge = await fx.req(
      'POST',
      '/api/repos/example-org%2Fexample-fleet/pulls/42/merge',
      { token: legacySaToken, body: { headSha: 'deadbeef' } },
    );
    assert.equal(legacyMerge.status, 403);

    // Assistant poller token is also refused on merge over direct REST.
    const assistantMerge = await fx.req(
      'POST',
      '/api/repos/example-org%2Fexample-fleet/pulls/42/merge',
      { token: assistantToken, body: { headSha: 'deadbeef' } },
    );
    assert.equal(assistantMerge.status, 403);
  } finally {
    fx.close();
  }
});

test('POST /api/hub/work/:rowId/session mints a claim-bound Ed25519 row JWT verified by JWKS and revoked on handled/release', async () => {
  const fx = await startFixture();
  try {
    const pollerToken = mint(hubKey, saClaims(ASSISTANT_CLIENT));
    const otherSaToken = mint(hubKey, saClaims(OTHER_SA_CLIENT));
    const humanToken = mint(hubKey, claims());

    await fx.req('POST', '/api/hub/mentions/heartbeat', {
      token: pollerToken,
      body: { responder: 'claude-code', status: 'up' },
    });

    const row = await fx.mentionStore.enqueue({
      id: 'row-1',
      postId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      rootId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      channelId: 'chan-1',
      channelName: 'hub-ops',
      userId: 'user-1',
      userName: 'casey',
      text: '@hub-admin-assistant check https://boards.example.test/cards/1001',
      rule: 'hub-admin',
      mention: '@hub-admin-assistant',
      mode: 'responders',
    });

    // Unclaimed row cannot mint a session token.
    const unclaimed = await fx.req('POST', `/api/hub/work/${row.id}/session`, {
      token: pollerToken,
      body: { responder: 'claude-code' },
    });
    assert.equal(unclaimed.status, 409);

    // Claim the row as the assistant poller.
    const claimed = await fx.req('POST', '/api/hub/mentions', {
      token: pollerToken,
      body: {
        name: 'mention_queue_ack',
        arguments: { postId: row.postId, action: 'ack', responder: 'claude-code' },
      },
    });
    assert.equal(claimed.status, 200);

    // Non-assistant principals (human, legacy service-account) cannot mint row tokens.
    assert.equal(
      (await fx.req('POST', `/api/hub/work/${row.id}/session`, { token: humanToken, body: {} }))
        .status,
      403,
    );
    assert.equal(
      (await fx.req('POST', `/api/hub/work/${row.id}/session`, { token: otherSaToken, body: {} }))
        .status,
      403,
    );

    // Claim-holding assistant poller mints row-scoped session JWT.
    const minted = await fx.req('POST', `/api/hub/work/${row.id}/session`, {
      token: pollerToken,
      body: { responder: 'claude-code' },
    });
    assert.equal(minted.status, 201);
    assert.equal(typeof minted.body.token, 'string');
    assert.equal(minted.body.tier, 'restricted');
    assert.equal(minted.body.row, row.id);
    assert.equal(minted.body.thread, 'aaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(minted.body.card, '1001');
    assert.ok(minted.body.jti);

    // Public JWKS endpoint serves the Ed25519 verification key.
    const jwksRes = await fx.req('GET', '/api/hub/assistant/jwks');
    assert.equal(jwksRes.status, 200);
    assert.equal(jwksRes.body.keys.length, 1);
    assert.equal(jwksRes.body.keys[0].kty, 'OKP');
    assert.equal(jwksRes.body.keys[0].crv, 'Ed25519');
    assert.equal(jwksRes.body.keys[0].alg, 'EdDSA');

    // A restricted row token cannot mint another row token.
    const remint = await fx.req('POST', `/api/hub/work/${row.id}/session`, {
      token: minted.body.token,
      body: {},
    });
    assert.equal(remint.status, 403);

    // Restricted row token works for restricted reads before handled.
    const okRead = await fx.req('GET', '/api/fleet/status', { token: minted.body.token });
    assert.equal(okRead.status, 200);

    // Mark row handled -> jti is revoked immediately.
    const handled = await fx.req('POST', '/api/hub/mentions', {
      token: pollerToken,
      body: {
        name: 'mention_queue_ack',
        arguments: { postId: row.postId, action: 'handled', responder: 'claude-code' },
      },
    });
    assert.equal(handled.status, 200);

    const afterHandled = await fx.req('GET', '/api/fleet/status', { token: minted.body.token });
    assert.equal(afterHandled.status, 401);
  } finally {
    fx.close();
  }
});

test('A3: restricted token is refused over direct REST on merge, decisions, confirmations, runners, Planka delete/archive, secrets, and server actions', async () => {
  const fx = await startFixture();
  try {
    const pollerToken = mint(hubKey, saClaims(ASSISTANT_CLIENT));
    await fx.req('POST', '/api/hub/mentions/heartbeat', {
      token: pollerToken,
      body: { responder: 'claude-code', status: 'up' },
    });
    const row = await fx.mentionStore.enqueue({
      id: 'row-a3',
      postId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      rootId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      channelId: 'chan-1',
      channelName: 'hub-ops',
      userId: 'user-1',
      userName: 'casey',
      text: '@hub-admin-assistant look at https://boards.example.test/cards/1001',
      rule: 'hub-admin',
      mention: '@hub-admin-assistant',
      mode: 'responders',
    });
    await fx.req('POST', '/api/hub/mentions', {
      token: pollerToken,
      body: {
        name: 'mention_queue_ack',
        arguments: { postId: row.postId, action: 'ack', responder: 'claude-code' },
      },
    });
    const minted = await fx.req('POST', `/api/hub/work/${row.id}/session`, {
      token: pollerToken,
      body: { responder: 'claude-code' },
    });
    assert.equal(minted.status, 201);
    const runToken = minted.body.token;

    const refusedCases = [
      ['POST', '/api/repos/example-org%2Fexample-fleet/pulls/42/merge', { headSha: 'deadbeef' }],
      [
        'POST',
        '/api/repos/example-org%2Fexample-fleet/workflows/install.yml/dispatch',
        { ref: 'main' },
      ],
      ['POST', '/api/requests/req-1/approve', {}],
      ['POST', '/api/requests/req-1/reject', {}],
      ['POST', '/api/requests/req-1/applied', {}],
      ['POST', '/api/requests/req-1/cancel', {}],
      ['POST', '/api/confirmations', {}],
      ['POST', '/api/confirmations/conf-1/accept', {}],
      ['POST', '/api/hub/runners', { name: 'runners_list', arguments: {} }],
      ['POST', '/api/runners', {}],
      ['GET', '/api/runners', undefined],
      ['GET', '/api/secrets', undefined],
      ['POST', '/api/secrets/platform--foo--BAR/value', { value: 'x' }],
      ['POST', '/api/tenants/acme/directives', { type: 'run-diagnostic' }],
      ['POST', '/api/tenants/acme/announcements', { message: 'hi' }],
      ['POST', '/api/conversations', { persona: 'main', message: 'hi' }],
      ['POST', '/api/hub/deploy/seed', { customer: 'acme', dryRun: true }],
      ['POST', '/api/hub/planka', { name: 'planka_delete_card', arguments: { cardId: '1001' } }],
      [
        'POST',
        '/api/hub/planka',
        {
          name: 'planka_archive_board',
          arguments: { boardId: 'board-1', reason: 'all_cards_done' },
        },
      ],
      [
        'POST',
        '/api/hub/planka',
        { name: 'planka_create_card', arguments: { listId: 'list-todo', name: 'New' } },
      ],
      [
        'POST',
        '/api/hub/mattermost',
        { name: 'mattermost_post', arguments: { channel: 'hub-ops', message: 'root post' } },
      ],
      [
        'POST',
        '/api/hub/chat',
        { name: 'hub_chat_post', arguments: { channel: 'hub-ops', message: 'root post' } },
      ],
      ['POST', '/api/hub/mentions', { name: 'mention_queue_admin', arguments: { action: 'list' } }],
    ];

    for (const [method, path, body] of refusedCases) {
      const res = await fx.req(method, path, { token: runToken, body });
      assert.equal(
        res.status,
        403,
        `expected 403 on ${method} ${path} (${JSON.stringify(body)}), got ${res.status}: ${JSON.stringify(res.body)}`,
      );
    }

    // Restricted reads succeed.
    assert.equal((await fx.req('GET', '/api/hub/admin-policy', { token: runToken })).status, 200);
    assert.equal(
      (await fx.req('GET', '/api/hub/memory/search?query=test', { token: runToken })).status,
      200,
    );
    assert.equal(
      (
        await fx.req('POST', '/api/hub/planka', {
          token: runToken,
          body: { name: 'planka_get_card', arguments: { cardId: '2002' } },
        })
      ).status,
      200,
    );
    assert.ok(ASSISTANT_RESTRICTED_SCOPES.includes('fleet:read'));
    assert.ok(!ASSISTANT_RESTRICTED_SCOPES.includes('secrets:read-meta'));
    assert.ok(!ASSISTANT_RESTRICTED_SCOPES.includes('requests:approve'));
  } finally {
    fx.close();
  }
});

test('section 6.2 write bindings: token for row X is bound to card X, thread X, row X, allowed move transitions, and write cap', async () => {
  const fx = await startFixture({ writeCap: 6 });
  try {
    const pollerToken = mint(hubKey, saClaims(ASSISTANT_CLIENT));
    await fx.req('POST', '/api/hub/mentions/heartbeat', {
      token: pollerToken,
      body: { responder: 'claude-code', status: 'up' },
    });
    const rowX = await fx.mentionStore.enqueue({
      id: 'row-x',
      postId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      rootId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      channelId: 'chan-1',
      channelName: 'hub-ops',
      userId: 'user-1',
      userName: 'casey',
      text: '@hub-admin-assistant inspect https://boards.example.test/cards/1001',
      rule: 'hub-admin',
      mention: '@hub-admin-assistant',
      mode: 'responders',
    });
    const rowY = await fx.mentionStore.enqueue({
      id: 'row-y',
      postId: 'bbbbbbbbbbbbbbbbbbbbbbbbbb',
      rootId: 'bbbbbbbbbbbbbbbbbbbbbbbbbb',
      channelId: 'chan-1',
      channelName: 'hub-ops',
      userId: 'user-1',
      userName: 'casey',
      text: '@hub-admin-assistant inspect https://boards.example.test/cards/2002',
      rule: 'hub-admin',
      mention: '@hub-admin-assistant',
      mode: 'responders',
    });

    await fx.req('POST', '/api/hub/mentions', {
      token: pollerToken,
      body: {
        name: 'mention_queue_ack',
        arguments: { postId: rowX.postId, action: 'ack', responder: 'claude-code' },
      },
    });
    const minted = await fx.req('POST', `/api/hub/work/${rowX.id}/session`, {
      token: pollerToken,
      body: { responder: 'claude-code' },
    });
    assert.equal(minted.status, 201);
    const tokenX = minted.body.token;

    // Comment on bound card 1001 succeeds; comment on unbound card 2002 is refused (403).
    const okComment = await fx.req('POST', '/api/hub/planka', {
      token: tokenX,
      body: { name: 'planka_create_comment', arguments: { cardId: '1001', text: 'Investigated.' } },
    });
    assert.equal(okComment.status, 200);

    const wrongCardComment = await fx.req('POST', '/api/hub/planka', {
      token: tokenX,
      body: { name: 'planka_create_comment', arguments: { cardId: '2002', text: 'Wrong card.' } },
    });
    assert.equal(wrongCardComment.status, 403);

    // Checklist tick on bound card 1001 succeeds; wrong card 2002 refused.
    assert.equal(
      (
        await fx.req('POST', '/api/hub/planka', {
          token: tokenX,
          body: {
            name: 'planka_set_checklist_item',
            arguments: { cardId: '1001', name: 'Check logs', isCompleted: true },
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fx.req('POST', '/api/hub/planka', {
          token: tokenX,
          body: {
            name: 'planka_set_checklist_item',
            arguments: { cardId: '2002', name: 'Check logs', isCompleted: true },
          },
        })
      ).status,
      403,
    );

    // Card move transitions on card 1001 (currently in Blockers):
    // Blockers -> To Do: ALLOWED.
    assert.equal(
      (
        await fx.req('POST', '/api/hub/planka', {
          token: tokenX,
          body: { name: 'planka_move_card', arguments: { cardId: '1001', listName: 'To Do' } },
        })
      ).status,
      200,
    );
    // Any list -> Human Review: ALLOWED.
    fx.plankaGateway.cardListById['1001'] = { listId: 'list-inprogress', listName: 'In Progress' };
    assert.equal(
      (
        await fx.req('POST', '/api/hub/planka', {
          token: tokenX,
          body: {
            name: 'planka_move_card',
            arguments: { cardId: '1001', listName: 'Human Review' },
          },
        })
      ).status,
      200,
    );
    // In Progress -> To Do: REFUSED (403).
    assert.equal(
      (
        await fx.req('POST', '/api/hub/planka', {
          token: tokenX,
          body: { name: 'planka_move_card', arguments: { cardId: '1001', listName: 'To Do' } },
        })
      ).status,
      403,
    );
    // Any list -> Done: REFUSED (403).
    assert.equal(
      (
        await fx.req('POST', '/api/hub/planka', {
          token: tokenX,
          body: { name: 'planka_move_card', arguments: { cardId: '1001', listName: 'Done' } },
        })
      ).status,
      403,
    );
    // Move on card 2002: REFUSED (403).
    assert.equal(
      (
        await fx.req('POST', '/api/hub/planka', {
          token: tokenX,
          body: {
            name: 'planka_move_card',
            arguments: { cardId: '2002', listName: 'Human Review' },
          },
        })
      ).status,
      403,
    );

    // Mattermost reply: thread X succeeds; thread Y is refused (403).
    assert.equal(
      (
        await fx.req('POST', '/api/hub/mattermost', {
          token: tokenX,
          body: {
            name: 'mattermost_reply',
            arguments: {
              postId: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
              message: 'Reply on bound thread',
              responder: 'claude-code',
            },
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fx.req('POST', '/api/hub/mattermost', {
          token: tokenX,
          body: {
            name: 'mattermost_reply',
            arguments: {
              postId: 'bbbbbbbbbbbbbbbbbbbbbbbbbb',
              message: 'Reply on wrong thread',
              responder: 'claude-code',
            },
          },
        })
      ).status,
      403,
    );

    // Mention ack for row Y using row X's token is refused (403).
    assert.equal(
      (
        await fx.req('POST', '/api/hub/mentions', {
          token: tokenX,
          body: {
            name: 'mention_queue_ack',
            arguments: { postId: rowY.postId, action: 'ack', responder: 'claude-code' },
          },
        })
      ).status,
      403,
    );

    // hub_memory_note succeeds (6th write, hitting writeCap=6), then 7th write is refused with 429.
    assert.equal(
      (
        await fx.req('POST', '/api/hub/memory/notes', {
          token: tokenX,
          body: { kind: 'fact', text: 'Observed cluster state.', source: 'card 1001' },
        })
      ).status,
      201,
    );
    const overCap = await fx.req('POST', '/api/hub/memory/notes', {
      token: tokenX,
      body: { kind: 'fact', text: 'One write too many.', source: 'card 1001' },
    });
    assert.equal(overCap.status, 429);
  } finally {
    fx.close();
  }
});

test('AX2 wait-to-session: /mentions/wait exposes row id and waking mint covers the claim window without extending expired wakes', async () => {
  const fx = await startFixture();
  try {
    const pollerToken = mint(hubKey, saClaims(ASSISTANT_CLIENT));
    const enq = await fx.mentionStore.enqueue({
      id: 'row-77',
      postId: 'cccccccccccccccccccccccccc',
      rootId: 'cccccccccccccccccccccccccc',
      channelId: 'chan-1',
      channelName: 'hub-ops',
      userId: 'user-1',
      userName: 'casey',
      rule: 'hub-admin',
      mention: '@hub-admin-assistant',
      mode: 'responders',
      text: 'Check cluster https://boards.example.test/cards/2002',
    });
    assert.equal(enq.id, 'row-77');

    // Heartbeat responder up and reserve via GET /api/hub/mentions/wait.
    assert.equal(
      (
        await fx.req('POST', '/api/hub/mentions/heartbeat', {
          token: pollerToken,
          body: { responder: 'claude-code', status: 'up' },
        })
      ).status,
      200,
    );
    const waitRes = await fx.req(
      'GET',
      '/api/hub/mentions/wait?responder=claude-code&timeout=0&kinds=mention',
      { token: pollerToken },
    );
    assert.equal(waitRes.status, 200);
    assert.equal(waitRes.body.mentions.length, 1);
    const waited = waitRes.body.mentions[0];
    assert.equal(waited.id, 'row-77');
    assert.equal(waited.postId, 'cccccccccccccccccccccccccc');

    // Mint immediately while waking: TTL should cover the 600s claim window, not only the 60s wake reservation.
    const minted = await fx.req('POST', `/api/hub/work/${waited.id}/session`, {
      token: pollerToken,
      body: { responder: 'claude-code', ttlSeconds: 600 },
    });
    assert.equal(minted.status, 201);
    const expiresMs = Date.parse(minted.body.expiresAt);
    const remainingSec = (expiresMs - fx.clock.t) / 1000;
    assert.ok(
      remainingSec >= 550 && remainingSec <= 601,
      `expected waking mint TTL near 600s claim window, got ${remainingSec}s`,
    );

    // Advance clock past the 60s wake deadline without acking: verify() auto-revokes and late mint fails (409).
    fx.clock.t += 65_000;
    const afterWakeExpiry = await fx.req('GET', '/api/fleet/status', {
      token: minted.body.token,
    });
    assert.equal(afterWakeExpiry.status, 401);
    const lateMint = await fx.req('POST', `/api/hub/work/${waited.id}/session`, {
      token: pollerToken,
      body: { responder: 'claude-code' },
    });
    assert.equal(lateMint.status, 409);
  } finally {
    fx.close();
  }
});

test('restricted assistant files GitHub issues via POST /api/repos/axle/issues without approval; poller and merges remain refused', async () => {
  const fx = await startFixture();
  try {
    const pollerToken = mint(hubKey, saClaims(ASSISTANT_CLIENT));
    const enq = await fx.mentionStore.enqueue({
      id: 'row-issue-1',
      postId: 'dddddddddddddddddddddddddd',
      rootId: 'dddddddddddddddddddddddddd',
      channelId: 'chan-1',
      channelName: 'hub-ops',
      userId: 'user-1',
      userName: 'operator',
      rule: 'hub-admin',
      mention: '@hub-admin-assistant',
      mode: 'responders',
      text: 'File an issue for this bug',
    });
    const claimed = await fx.req('POST', '/api/hub/mentions', {
      token: pollerToken,
      body: {
        name: 'mention_queue_ack',
        arguments: { postId: enq.postId, action: 'ack', responder: 'claude-code' },
      },
    });
    assert.equal(claimed.status, 200);
    const minted = await fx.req('POST', `/api/hub/work/${enq.id}/session`, {
      token: pollerToken,
      body: { responder: 'claude-code', ttlSeconds: 600 },
    });
    assert.equal(minted.status, 201);
    const rowToken = minted.body.token;

    // Poller tier cannot file GitHub issues.
    const pollerCreate = await fx.req('POST', '/api/repos/axle/issues', {
      token: pollerToken,
      body: { title: 'Poller attempt', body: 'Should fail' },
    });
    assert.equal(pollerCreate.status, 403);

    // Restricted assistant files a GitHub issue directly without human approval or audit header.
    const created = await fx.req('POST', '/api/repos/axle/issues', {
      token: rowToken,
      body: { title: 'Platform bug', body: 'Repro details', labels: ['bug'] },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.number, 777);
    assert.equal(created.body.repo, 'example-org/axle');

    // Other repo writes (like PR merge) remain strictly refused for restricted assistant.
    const mergeAttempt = await fx.req('POST', '/api/repos/example-fleet/pulls/42/merge', {
      token: rowToken,
      body: { sha: 'deadbeef' },
    });
    assert.equal(mergeAttempt.status, 403);
  } finally {
    fx.close();
  }
});

test('isAllowedAssistantCardMove allows Admin Review, Human Review, and Blockers -> To Do only', () => {
  assert.equal(isAllowedAssistantCardMove('In Progress', 'Admin Review'), true);
  assert.equal(isAllowedAssistantCardMove('QA', '  admin   review '), true);
  assert.equal(isAllowedAssistantCardMove('In Progress', 'Human Review'), true);
  assert.equal(isAllowedAssistantCardMove('Blockers', 'To Do'), true);
  assert.equal(isAllowedAssistantCardMove('In Progress', 'Done'), false);
  assert.equal(isAllowedAssistantCardMove('Backlog', 'In Progress'), false);
  assert.equal(isAllowedAssistantCardMove('Admin Review', 'To Do'), false);
  assert.equal(isAllowedAssistantCardMove('Blockers', 'Done'), false);
  assert.equal(isAllowedAssistantCardMove('In Progress', ''), false);
});
