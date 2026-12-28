// Behavior test for mattermost-team-channels against a patched @openclaw/mattermost tree.
//   OPENCLAW_DIST=<patched dist> node --test team-channels.test.mjs
// Extracts the patched listMattermostDirectoryGroups, runs it on a fake client with three
// teams that each have a town-square, then applies OpenClaw core's directory match rule
// (exact or substring on id, name, handle; more than one hit is ambiguous).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const dist = process.env.OPENCLAW_DIST;
const dir = path.join(dist ?? '', 'extensions/mattermost/dist/.setup');
const file =
  dist &&
  fs
    .readdirSync(dir)
    .find(
      (f) =>
        /^channel\.runtime-.*\.m?js$/.test(f) &&
        fs
          .readFileSync(path.join(dir, f), 'utf8')
          .includes('async function listMattermostDirectoryGroups'),
    );
const src = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';

function extract(name) {
  const start = src.indexOf(`async function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('unbalanced');
}

const TEAMS = [
  { id: 't'.repeat(26), name: 'brightwire' },
  { id: 's'.repeat(26), name: 'sales' },
  { id: 'f'.repeat(26), name: 'finance' },
];
const CHANNELS = [
  ...TEAMS.map((t, i) => ({
    id: String(i).repeat(26),
    team_id: t.id,
    type: 'O',
    name: 'town-square',
    display_name: 'Town Square',
  })),
  {
    id: 'h'.repeat(26),
    team_id: TEAMS[0].id,
    type: 'P',
    name: 'harnessos-admin',
    display_name: 'HarnessOS Admin',
  },
];
const client = {
  async request(url) {
    if (url.endsWith('/teams')) return TEAMS;
    if (url.includes('/channels')) return CHANNELS;
    throw new Error(url);
  },
};

const list = new Function(
  'buildClients',
  'normalizeLowercaseStringOrEmpty',
  'fetchMattermostMe',
  'fetchMattermostUserTeams',
  'resolveMattermostTrustedChatKind',
  `return (${extract('listMattermostDirectoryGroups')});`,
)(
  () => [client],
  (v) => (v == null ? '' : String(v).trim().toLowerCase()),
  async () => ({ id: 'bot' }),
  async (c, id) => c.request(`/users/${id}/teams`),
  ({ channelType }) => (channelType === 'P' ? 'channel' : 'channel'),
);

// OpenClaw core resolveMatch (target-resolver): substring on id/name/handle.
async function resolve(query) {
  const q = query.trim().toLowerCase();
  const entries = await list({ query: q });
  const hits = entries.filter((e) =>
    [e.id.replace(/^channel:/, ''), e.name ?? '', e.handle ?? '']
      .map((v) => v.toLowerCase())
      .some((v) => v === q || v.includes(q)),
  );
  return hits.length === 1 ? hits[0].id : hits.length === 0 ? 'none' : `ambiguous(${hits.length})`;
}

test('patched tree is present', { skip: !dist }, () =>
  assert.ok(src.includes('axle mattermost-team-channels')),
);

test('bare town-square stays ambiguous across teams', { skip: !dist }, async () => {
  assert.equal(await resolve('town-square'), 'ambiguous(3)');
});

test("team-name/channel resolves to that team's channel", { skip: !dist }, async () => {
  assert.equal(await resolve('brightwire/town-square'), `channel:${'0'.repeat(26)}`);
  assert.equal(await resolve('sales/town-square'), `channel:${'1'.repeat(26)}`);
});

test('team-id/channel (inbound group_space) resolves', { skip: !dist }, async () => {
  assert.equal(await resolve(`${'f'.repeat(26)}/town-square`), `channel:${'2'.repeat(26)}`);
});

test('unique names and display names still resolve', { skip: !dist }, async () => {
  assert.equal(await resolve('harnessos-admin'), `channel:${'h'.repeat(26)}`);
  assert.equal(await resolve('HarnessOS Admin'), `channel:${'h'.repeat(26)}`);
});

// channel:<name> targets: resolveChannelIdByName in send-* (moved from slash-state in 2026.10.35).
const slashFile =
  dist &&
  fs
    .readdirSync(dir)
    .find(
      (f) =>
        /^(?:send|slash-state)-.*\.m?js$/.test(f) &&
        fs
          .readFileSync(path.join(dir, f), 'utf8')
          .includes('async function resolveChannelIdByName('),
    );
const slashSrc = slashFile ? fs.readFileSync(path.join(dir, slashFile), 'utf8') : '';
function byName() {
  const start = slashSrc.indexOf('async function resolveChannelIdByName(');
  assert.ok(start >= 0, 'resolveChannelIdByName not found');
  let depth = 0;
  for (let i = slashSrc.indexOf('{', start); i < slashSrc.length; i++) {
    if (slashSrc[i] === '{') depth++;
    if (slashSrc[i] === '}' && --depth === 0) {
      const body = slashSrc.slice(start, i + 1);
      const byTeam = new Map(CHANNELS.map((c) => [`${c.team_id}:${c.name}`, c]));
      return new Function(
        'cacheKey',
        'normalizeLowercaseStringOrEmpty',
        'channelByNameCache',
        'fetchMattermostMe',
        'fetchMattermostUserTeams',
        'fetchMattermostChannelByName',
        'cacheOutboundEntry',
        'MATTERMOST_TARGET_CACHE_MAX_ENTRIES',
        'parseMattermostApiStatus',
        `return (${body});`,
      )(
        () => 'k',
        (v) => (v == null ? '' : String(v).trim().toLowerCase()),
        new Map(),
        async () => ({ id: 'bot' }),
        async () => TEAMS,
        async (_c, teamId, name) => {
          const hit = byTeam.get(`${teamId}:${name}`);
          if (!hit) {
            const e = new Error('404');
            e.status = 404;
            throw e;
          }
          return hit;
        },
        () => {},
        100,
        (e) => e.status,
      );
    }
  }
  throw new Error('unbalanced');
}

test('channel:<name> by-name resolver is patched', { skip: !dist }, () =>
  assert.ok(slashSrc.includes('axle mattermost-team-channels: by-name')),
);

test('channel:town-square shared by teams is refused, naming the teams', {
  skip: !dist,
}, async () => {
  await assert.rejects(
    byName()({ client: {}, name: 'town-square' }),
    /exists in 3 teams \(brightwire, sales, finance\).*<team>\/town-square/,
  );
});

test("channel:<team>/<name> and <team-id>/<name> resolve to that team's channel", {
  skip: !dist,
}, async () => {
  const fn = byName();
  assert.equal(await fn({ client: {}, name: 'sales/town-square' }), '1'.repeat(26));
  assert.equal(await fn({ client: {}, name: `${'f'.repeat(26)}/town-square` }), '2'.repeat(26));
  await assert.rejects(fn({ client: {}, name: 'nope/town-square' }), /team "nope" not found/);
});

test('channel:<unique-name> still resolves', { skip: !dist }, async () => {
  assert.equal(await byName()({ client: {}, name: 'harnessos-admin' }), 'h'.repeat(26));
});
