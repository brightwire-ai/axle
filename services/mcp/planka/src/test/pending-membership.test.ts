/**
 * Shared-board membership for an authorized requester who has not signed in to Planka yet.
 * The pending-membership path stays off unless the flag is on. Matching uses the verified
 * subject and the enrolled Planka user id. Display name, username and email never grant.
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  MemoryPendingMembershipStore,
  pendingMembershipEnabled,
  reconcilePendingBoardMembership,
} from '../pending-membership.js';
import { buildMcpServer } from '../server.js';
import { TenantResolver } from '../tenants.js';
import { FakePlanka, FIXTURE } from './fake-planka.js';

const REQUESTER = {
  subject: 'sub-requester',
  email: 'requester@example.test',
};
const OTHER = {
  subject: 'sub-other',
  email: 'other@example.test',
};

let alpha: FakePlanka;
let beta: FakePlanka;
let resolver: TenantResolver;

before(async () => {
  const shared = structuredClone(FIXTURE);
  shared.project.p1.item.type = 'shared';
  shared.projects.items[0].type = 'shared';
  alpha = await new FakePlanka('key-alpha', shared).start();

  const other = structuredClone(FIXTURE);
  other.project.p1.item.type = 'shared';
  beta = await new FakePlanka('key-beta', other).start();

  resolver = new TenantResolver(
    new Map([
      ['alpha', { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' }],
      ['beta', { slug: 'beta', apiUrl: beta.apiUrl, apiKey: 'key-beta' }],
    ]),
  );
});

after(() => {
  alpha.stop();
  beta.stop();
});

function memberships(fake: FakePlanka, boardId: string): string[] {
  const board = fake.fixture.boards[boardId];
  return (board?.included?.boardMemberships ?? []).map((m: { userId: string }) => String(m.userId));
}

async function createBoard(
  store: MemoryPendingMembershipStore,
  opts: {
    enabled?: boolean;
    human?: { subject: string; email: string } | null;
    verifiedSubject?: string;
    slug?: string;
    projectId?: string;
    name?: string;
  } = {},
) {
  const human = opts.human === undefined ? REQUESTER : opts.human;
  const verifiedSubject = opts.verifiedSubject ?? (human?.subject ? human.subject : '');
  const mcp = buildMcpServer(
    opts.slug ?? 'alpha',
    resolver,
    true,
    null,
    human,
    [],
    { actorKind: 'human', directHuman: false },
    null,
    { enabled: opts.enabled ?? true, store, verifiedSubject },
  ) as unknown as {
    _registeredTools: Record<
      string,
      {
        handler: (
          args: unknown,
          extra: unknown,
        ) => Promise<{ isError?: boolean; content: { text: string }[] }>;
      }
    >;
  };
  const createBoardTool = mcp._registeredTools.planka_create_board;
  assert.ok(createBoardTool, 'planka_create_board is registered');
  const r = await createBoardTool.handler(
    { projectId: opts.projectId ?? 'p1', name: opts.name ?? 'Shared request' },
    {},
  );
  const text = r.content?.[0]?.text ?? '';
  let json: { boardId?: string; membersPending?: boolean; members?: string[] } | null = null;
  try {
    json = JSON.parse(text.slice(text.indexOf('{')));
  } catch {
    json = null;
  }
  return { isError: r.isError === true, text, json };
}

test('pending membership stays off unless the flag is the string true', () => {
  assert.equal(pendingMembershipEnabled({}), false);
  assert.equal(pendingMembershipEnabled({ MCP_PLANKA_PENDING_BOARD_MEMBERSHIP: 'false' }), false);
  assert.equal(pendingMembershipEnabled({ MCP_PLANKA_PENDING_BOARD_MEMBERSHIP: 'true' }), true);
});

test('flag off: board creation records no pending grant and does not add the requester', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { enabled: false, name: 'Flag off' });
  assert.equal(created.isError, false, created.text);
  const boardId = String(created.json?.boardId);
  assert.equal(store.list({ tenant: 'alpha' }).length, 0);
  assert.equal(created.json?.membersPending, undefined);
  assert.equal(memberships(alpha, boardId).includes('u-requester'), false);
});

test('requester without a Planka user: pending grant recorded; first sign-in makes the board visible', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Awaiting sign-in' });
  assert.equal(created.isError, false, created.text);
  const boardId = String(created.json?.boardId);
  assert.equal(created.json?.membersPending, true);
  const pending = store.list({ tenant: 'alpha', subject: REQUESTER.subject });
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.boardId, boardId);
  assert.equal(pending[0]?.subject, REQUESTER.subject);
  assert.equal(memberships(alpha, boardId).includes('u-requester'), false);

  alpha.fixture.users.items.push({
    id: 'u-requester',
    username: 'requester',
    name: 'Requester',
    email: null,
  });

  const granted = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-requester',
    isHubAdmin: true,
    enrolledSubject: REQUESTER.subject,
    projectPolicyAllows: async () => true,
  });
  assert.equal(granted.ok, true, granted.reason);
  assert.equal(granted.granted, 1);
  assert.equal(memberships(alpha, boardId).includes('u-requester'), true);
  assert.equal(store.list({ tenant: 'alpha', subject: REQUESTER.subject }).length, 0);
});

test('ambiguous Planka match grants nothing', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Ambiguous' });
  const boardId = String(created.json?.boardId);
  alpha.fixture.users.items.push(
    { id: 'u-dup-a', username: 'requester-a', name: 'Requester', email: null },
    { id: 'u-dup-b', username: 'requester-b', name: 'Requester', email: null },
  );
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-dup-a',
    isHubAdmin: true,
    enrolledSubject: REQUESTER.subject,
    candidateUserIds: ['u-dup-a', 'u-dup-b'],
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ambiguous_match');
  assert.equal(memberships(alpha, boardId).includes('u-dup-a'), false);
  assert.equal(memberships(alpha, boardId).includes('u-dup-b'), false);
});

test('identity mismatch grants nothing', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Mismatch' });
  const boardId = String(created.json?.boardId);
  alpha.fixture.users.items.push({
    id: 'u-mismatch',
    username: 'mismatch',
    name: 'Mismatch',
    email: null,
  });
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-mismatch',
    isHubAdmin: true,
    enrolledSubject: OTHER.subject,
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'identity_mismatch');
  assert.equal(memberships(alpha, boardId).includes('u-mismatch'), false);
});

test('revoked before sign-in grants nothing', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Revoked' });
  const boardId = String(created.json?.boardId);
  store.revoke({ tenant: 'alpha', subject: REQUESTER.subject, boardId });
  alpha.fixture.users.items.push({
    id: 'u-revoked',
    username: 'revoked-user',
    name: 'Revoked',
    email: null,
  });
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-revoked',
    isHubAdmin: true,
    enrolledSubject: REQUESTER.subject,
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.granted, 0);
  assert.equal(memberships(alpha, boardId).includes('u-revoked'), false);
});

test('missing first login leaves the requester off the board', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Never signed in' });
  const boardId = String(created.json?.boardId);
  assert.equal(store.list({ tenant: 'alpha', subject: REQUESTER.subject }).length, 1);
  assert.equal(
    memberships(alpha, boardId).some((id) => id.startsWith('u-never')),
    false,
  );
});

test('retry does not duplicate membership', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Retry' });
  const boardId = String(created.json?.boardId);
  alpha.fixture.users.items.push({
    id: 'u-retry',
    username: 'retry-user',
    name: 'Retry',
    email: null,
  });
  const first = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-retry',
    isHubAdmin: true,
    enrolledSubject: REQUESTER.subject,
    projectPolicyAllows: async () => true,
  });
  assert.equal(first.granted, 1);
  store.record({
    tenant: 'alpha',
    subject: REQUESTER.subject,
    boardId,
    projectId: 'p1',
    role: 'editor',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  });
  const second = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-retry',
    isHubAdmin: true,
    enrolledSubject: REQUESTER.subject,
    projectPolicyAllows: async () => true,
  });
  assert.equal(second.ok, true);
  const count = memberships(alpha, boardId).filter((id) => id === 'u-retry').length;
  assert.equal(count, 1);
});

test('private project records no pending grant and adds no requester', async () => {
  const store = new MemoryPendingMembershipStore();
  alpha.fixture.project.p1.item.type = 'private';
  alpha.fixture.project.p1.item.ownerProjectManagerId = 'pm-owner';
  try {
    const created = await createBoard(store, { name: 'Private board' });
    assert.equal(created.isError, false, created.text);
    const boardId = String(created.json?.boardId);
    assert.equal(store.list({ tenant: 'alpha' }).length, 0);
    assert.equal(created.json?.membersPending, undefined);
    alpha.fixture.users.items.push({
      id: 'u-private',
      username: 'private-user',
      name: 'Private',
      email: null,
    });
    const result = await reconcilePendingBoardMembership({
      enabled: true,
      store,
      creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
      tenant: 'alpha',
      subject: REQUESTER.subject,
      plankaUserId: 'u-private',
      isHubAdmin: true,
      enrolledSubject: REQUESTER.subject,
      projectPolicyAllows: async () => true,
    });
    assert.equal(result.granted, 0);
    assert.equal(memberships(alpha, boardId).includes('u-private'), false);
  } finally {
    alpha.fixture.project.p1.item.type = 'shared';
    delete alpha.fixture.project.p1.item.ownerProjectManagerId;
  }
});

test('unrelated user sign-in does not receive the requester board', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Unrelated' });
  const boardId = String(created.json?.boardId);
  alpha.fixture.users.items.push({
    id: 'u-unrelated',
    username: 'unrelated',
    name: 'Unrelated',
    email: null,
  });
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: OTHER.subject,
    plankaUserId: 'u-unrelated',
    isHubAdmin: true,
    enrolledSubject: OTHER.subject,
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.granted, 0);
  assert.equal(memberships(alpha, boardId).includes('u-unrelated'), false);
  assert.equal(store.list({ tenant: 'alpha', subject: REQUESTER.subject }).length, 1);
});

test('other tenant reconcile does not grant membership', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Tenant isolation' });
  const boardId = String(created.json?.boardId);
  beta.fixture.users.items.push({
    id: 'u-beta',
    username: 'beta-user',
    name: 'Beta',
    email: null,
  });
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'beta', apiUrl: beta.apiUrl, apiKey: 'key-beta' },
    tenant: 'beta',
    subject: REQUESTER.subject,
    plankaUserId: 'u-beta',
    isHubAdmin: true,
    enrolledSubject: REQUESTER.subject,
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.granted, 0);
  assert.equal(memberships(alpha, boardId).includes('u-beta'), false);
  assert.equal(store.list({ tenant: 'alpha', subject: REQUESTER.subject }).length, 1);
});

test('standing project member is not added unless they are the authorized requester', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Standing member' });
  const boardId = String(created.json?.boardId);
  assert.equal(memberships(alpha, boardId).includes('u1'), false);
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: 'sub-standing',
    plankaUserId: 'u1',
    isHubAdmin: true,
    enrolledSubject: 'sub-standing',
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.granted, 0);
  assert.equal(memberships(alpha, boardId).includes('u1'), false);
});

test('display name or email is never used to grant membership', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, {
    name: 'No name match',
    human: { subject: REQUESTER.subject, email: 'owner@example.test' },
  });
  const boardId = String(created.json?.boardId);
  assert.equal(memberships(alpha, boardId).includes('u1'), false);
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: '',
    isHubAdmin: true,
    enrolledSubject: REQUESTER.subject,
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.ok, false);
  assert.equal(memberships(alpha, boardId).includes('u1'), false);
});

test('project policy denial drops the grant', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Policy deny' });
  const boardId = String(created.json?.boardId);
  alpha.fixture.users.items.push({
    id: 'u-policy',
    username: 'policy-user',
    name: 'Policy',
    email: null,
  });
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-policy',
    isHubAdmin: true,
    enrolledSubject: REQUESTER.subject,
    projectPolicyAllows: async () => false,
  });
  assert.equal(result.granted, 0);
  assert.equal(memberships(alpha, boardId).includes('u-policy'), false);
  assert.equal(store.list({ tenant: 'alpha', subject: REQUESTER.subject }).length, 0);
});

test('pending grant subject comes from the Control API verified identity, not a raw header', async () => {
  const store = new MemoryPendingMembershipStore();
  const headerOnly = await createBoard(store, {
    name: 'Header only',
    human: { subject: 'sub-header', email: 'header@example.test' },
    verifiedSubject: '',
  });
  assert.equal(headerOnly.isError, false, headerOnly.text);
  assert.equal(store.list({ tenant: 'alpha' }).length, 0);

  const mismatched = await createBoard(store, {
    name: 'Header mismatch',
    human: { subject: 'sub-header', email: 'header@example.test' },
    verifiedSubject: REQUESTER.subject,
  });
  assert.equal(mismatched.isError, false, mismatched.text);
  const pending = store.list({ tenant: 'alpha' });
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.subject, REQUESTER.subject);
  assert.equal(
    pending.some((row) => row.subject === 'sub-header'),
    false,
  );
});

test('reconcile without a hub-admin check grants nothing', async () => {
  const store = new MemoryPendingMembershipStore();
  const created = await createBoard(store, { name: 'Needs hub admin' });
  const boardId = String(created.json?.boardId);
  alpha.fixture.users.items.push({
    id: 'u-noadmin',
    username: 'no-admin',
    name: 'No Admin',
    email: null,
  });
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-noadmin',
    enrolledSubject: REQUESTER.subject,
    isHubAdmin: false,
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_hub_admin');
  assert.equal(memberships(alpha, boardId).includes('u-noadmin'), false);
  assert.equal(store.list({ tenant: 'alpha', subject: REQUESTER.subject }).length, 1);
});

test('pending store refuses a new grant at the size cap', () => {
  const store = new MemoryPendingMembershipStore({ maxEntries: 1 });
  assert.equal(
    store.record({
      tenant: 'alpha',
      subject: REQUESTER.subject,
      boardId: 'b-cap-1',
      projectId: 'p1',
      role: 'editor',
    }),
    true,
  );
  assert.equal(
    store.record({
      tenant: 'alpha',
      subject: OTHER.subject,
      boardId: 'b-cap-2',
      projectId: 'p1',
      role: 'editor',
    }),
    false,
  );
  assert.equal(store.list({ tenant: 'alpha' }).length, 1);
});

test('expired pending grants are dropped and grant nothing', async () => {
  let now = 1_000;
  const store = new MemoryPendingMembershipStore({ ttlMs: 50, now: () => now });
  assert.equal(
    store.record({
      tenant: 'alpha',
      subject: REQUESTER.subject,
      boardId: 'b-exp',
      projectId: 'p1',
      role: 'editor',
    }),
    true,
  );
  now = 1_060;
  assert.equal(store.list({ tenant: 'alpha', subject: REQUESTER.subject }).length, 0);
  alpha.fixture.users.items.push({
    id: 'u-expired',
    username: 'expired-user',
    name: 'Expired',
    email: null,
  });
  const result = await reconcilePendingBoardMembership({
    enabled: true,
    store,
    creds: { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' },
    tenant: 'alpha',
    subject: REQUESTER.subject,
    plankaUserId: 'u-expired',
    enrolledSubject: REQUESTER.subject,
    isHubAdmin: true,
    projectPolicyAllows: async () => true,
  });
  assert.equal(result.granted, 0);
});
