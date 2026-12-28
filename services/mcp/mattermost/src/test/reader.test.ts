import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MattermostReader } from '../reader.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const channel = 'a'.repeat(26),
  root = 'b'.repeat(26),
  reply = 'c'.repeat(26),
  team = 'd'.repeat(26);
const creds = {
  slug: 'alpha',
  token: 'test-token-never-log',
  channels: [channel],
  publicUrl: 'https://threads.example.com',
};
const post = {
  id: root,
  root_id: '',
  channel_id: channel,
  user_id: 'u',
  message: 'Decision: retain the signed records for seven years.',
  create_at: 100,
  update_at: 100,
  delete_at: 0,
};
function world(type = 'O', foreign = false) {
  const calls: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const fetchImpl = async (url: any, init: any) => {
    const u = String(url);
    calls.push(u);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    assert.equal(init.headers.Authorization, 'Bearer ' + creds.token);
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    let body: any = {};
    if (u.includes('/channels/') && !u.includes('/posts'))
      body = {
        id: channel,
        type,
        team_id: team,
        name: 'decisions',
        delete_at: 0,
      };
    else if (u.includes('/teams/')) body = { id: team, name: 'public-team' };
    else if (u.includes('/channels/') && u.includes('/posts'))
      body = { order: [root], posts: { [root]: post } };
    else if (u.endsWith('/thread?perPage=0'))
      body = {
        order: [root, reply],
        posts: {
          [root]: post,
          [reply]: {
            ...post,
            id: reply,
            root_id: root,
            message: 'Confirmed.',
            channel_id: foreign ? 'e'.repeat(26) : channel,
          },
        },
      };
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    else if (u.endsWith('/posts/' + root)) body = post;
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    else throw new Error('unexpected path ' + u);
    return new Response(JSON.stringify(body), { status: 200 });
  };
  return { reader: new MattermostReader(creds, { fetchImpl }), calls };
}
test('public allowlist is checked before provider reads and private/shared/DM channel types are refused', async () => {
  const w = world();
  await assert.rejects(() => w.reader.listThreads('z'.repeat(26), 0), /allowlist/);
  assert.equal(w.calls.length, 0);
  for (const type of ['P', 'D', 'G', 'S', '']) {
    const x = world(type);
    await assert.rejects(() => x.reader.listThreads(channel, 0), /public/);
    assert.equal(x.calls.length, 1);
  }
});
test('public root plus replies require a tenant/channel-bound read ticket and carry a canonical permalink', async () => {
  const w = world();
  const page = await w.reader.listThreads(channel, 0);
  assert.equal(page.next_page, null);
  assert.equal(page.threads.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const ref = page.threads[0]!;
  assert.equal(ref.url, `https://threads.example.com/public-team/pl/${root}`);
  const result = await w.reader.getThread(channel, ref.ticket);
  assert.equal(result.posts.length, 2);
  assert.equal(result.root_id, root);
  const before = w.calls.length;
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  await assert.rejects(() => w.reader.getThread(channel, ref.ticket + 'x'), /ticket/);
  assert.equal(w.calls.length, before);
  const other = new MattermostReader(
    { ...creds, slug: 'other' },
    {
      fetchImpl: async () => {
        throw new Error('must not call provider');
      },
    },
  );
  await assert.rejects(() => other.getThread(channel, ref.ticket), /ticket/);
});
test('a cross-channel post is never exposed in a thread result', async () => {
  const w = world('O', true);
  const page = await w.reader.listThreads(channel, 0);
  await assert.rejects(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    () => w.reader.getThread(channel, page.threads[0]!.ticket),
    /channel|thread/,
  );
});
test('provider redirects, errors and oversized bodies fail without echoing provider secrets', async () => {
  for (const response of [
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    new Response('private body ' + creds.token, { status: 403 }),
    new Response('x'.repeat(2048)),
  ]) {
    const r = new MattermostReader(creds, {
      maxBytes: 1024,
      fetchImpl: async () => response,
    });
    await assert.rejects(
      () => r.listThreads(channel, 0),
      (e) => !String(e).includes(creds.token),
    );
  }
});
test('credential selection fails closed for an unconfigured tenant or wildcard source', () => {
  const env = {
    MATTERMOST__ALPHA__BOT_TOKEN: creds.token,
    MATTERMOST__ALPHA__CHANNEL_ALLOWLIST: channel,
    MATTERMOST__ALPHA__PUBLIC_URL: creds.publicUrl,
  };
  const r = new TenantResolver(new EnvCredSource(env));
  assert.equal(r.credsFor('alpha').token, creds.token);
  assert.throws(() => r.credsFor('other'), /not configured/);
  assert.throws(
    () =>
      new TenantResolver(
        new EnvCredSource({
          ...env,
          MATTERMOST__ALPHA__CHANNEL_ALLOWLIST: '*',
        }),
      ).credsFor('alpha'),
    /allowlist/,
  );
});

test('revoked allowlists and expired tickets stop thread reads before the provider', async () => {
  const w = world();
  const page = await w.reader.listThreads(channel, 0);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const ticket = page.threads[0]!.ticket;
  for (const override of [{ channels: [] }, {}]) {
    const reader = new MattermostReader(
      { ...creds, ...override },
      {
        now: () => Date.now() + 3 * 60 * 60 * 1000,
        fetchImpl: async () => {
          throw new Error('unexpected provider call');
        },
      },
    );
    await assert.rejects(() => reader.getThread(channel, ticket), /allowlist|ticket/);
  }
});
