// Axle channel announcements (HA10): who may post, the channel lookup, the text, the rate limit, the directive and
// the audit record, and the human route gate.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ANNOUNCEMENT_PREFIX,
  ANNOUNCEMENT_REASON,
  Announcements,
  announcementDestinationFromSpokeValues,
  axleChannelFromSpokeValues,
  requireAnnouncer,
  validateAnnouncementInput,
} from '../src/announcements.js';
import { HUMAN_ROUTES, requireHumanRoute } from '../src/app.js';
import { scopesForRole } from '../src/scopes.js';

const TARGET = 'conversation:19:51b612a9b6bd482b821d885a99505952@thread.tacv2';
const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@example.test',
  scopes: [],
};
const AGENT = { kind: 'hub-agent', persona: 'support', scopes: scopesForRole('support') };

function fakes({
  target = TARGET,
  dest,
  existing = [],
  now = Date.parse('2026-10-19T22:00:00Z'),
} = {}) {
  const created = [];
  const audits = [];
  const rows = [...existing];
  const directives = {
    async list(slug, { types } = {}) {
      return rows.filter((d) => d.slug === slug && (!types || types.includes(d.type)));
    },
    async create(slug, input, principal) {
      const d = {
        id: `d${created.length + 1}`,
        slug,
        type: input.type,
        reason: input.reason,
        params: input.params,
        requester: principal.persona ? `hub-agent:${principal.persona}` : 'human',
        status: 'queued',
        result: null,
        createdAt: new Date(now).toISOString(),
      };
      created.push({ slug, input, principal });
      rows.push(d);
      return d;
    },
    async get(slug, id) {
      return rows.find((d) => d.slug === slug && d.id === id) || null;
    },
  };
  const a = new Announcements({
    directives,
    audit: { append: async (e) => audits.push(e) },
    tenants: {
      mustExist: async (slug) => {
        if (slug === 'missing') throw Object.assign(new Error('no tenant'), { status: 404 });
        return { slug };
      },
    },
    destination: async () =>
      dest !== undefined ? dest : target ? { channel: 'msteams', target } : null,
    now: () => now,
  });
  return { a, created, audits, rows };
}

test('the Axle channel is hubNotices.target whatever hubNotices.enabled says', () => {
  const doc = (hn) => ({ gateway: { channels: { msteams: { hubNotices: hn } } } });
  assert.equal(axleChannelFromSpokeValues(doc({ enabled: false, target: TARGET })), TARGET);
  assert.equal(axleChannelFromSpokeValues(doc({ enabled: true, target: ` ${TARGET} ` })), TARGET);
  assert.equal(axleChannelFromSpokeValues(doc({ enabled: true })), null);
  assert.equal(axleChannelFromSpokeValues(doc({ target: 'bad target with spaces' })), null);
  assert.equal(axleChannelFromSpokeValues({}), null);
});

test('message: line breaks kept, control characters dropped, length checked', () => {
  assert.deepEqual(
    validateAnnouncementInput({ message: '  Maintenance tonight.\r\nNo action needed.\u0007 ' }),
    { message: 'Maintenance tonight.\nNo action needed.' },
  );
  assert.equal(validateAnnouncementInput({ message: 'a\n\n\n\nb' }).message, 'a\n\nb');
  assert.throws(() => validateAnnouncementInput({ message: '   ' }), /message is required/);
  assert.throws(() => validateAnnouncementInput({ message: 'x'.repeat(5000) }), /too long/);
  assert.throws(() => validateAnnouncementInput(null), /body must be an object/);
});

test('who may announce', () => {
  assert.doesNotThrow(() => requireAnnouncer({ kind: 'hub' }));
  assert.doesNotThrow(() => requireAnnouncer(HUB_ADMIN));
  assert.doesNotThrow(() => requireAnnouncer(AGENT));
  assert.throws(
    () => requireAnnouncer({ ...HUB_ADMIN, binding: 'tenant:acme' }),
    /only a hub admin/,
  );
  assert.throws(
    () => requireAnnouncer({ kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' }),
    /only a hub admin/,
  );
  assert.throws(
    () =>
      requireAnnouncer({
        kind: 'hub-agent',
        persona: 'reviewer',
        scopes: scopesForRole('reviewer'),
      }),
    /announcements:post required/,
  );
  assert.throws(() => requireAnnouncer({ kind: 'tenant', slug: 'acme' }), /from the hub only/);
  for (const role of ['admin', 'reliability', 'deployment', 'support'])
    assert.ok(scopesForRole(role).includes('announcements:post'), role);
  for (const role of ['modelops', 'governance', 'reviewer'])
    assert.ok(!scopesForRole(role).includes('announcements:post'), role);
});

test('post: one hub-notice directive with the prefixed text, audited, verbatim otherwise', async () => {
  const { a, created, audits } = fakes();
  const out = await a.post(HUB_ADMIN, 'tenant-d', {
    message: 'Planned maintenance Saturday 08:00 UTC.\nNo action needed.',
  });
  assert.equal(created.length, 1);
  const { input } = created[0];
  assert.equal(input.type, 'hub-notice');
  assert.ok(input.reason.startsWith(ANNOUNCEMENT_REASON));
  assert.deepEqual(input.params, {
    channel: 'msteams',
    target: TARGET,
    message: `${ANNOUNCEMENT_PREFIX}Planned maintenance Saturday 08:00 UTC.\nNo action needed.`,
    correlationId: '',
  });
  assert.equal(out.channel, 'msteams');
  assert.equal(out.id, 'd1');
  assert.equal(out.status, 'queued');
  assert.equal(out.target, TARGET);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, 'tenant.announcement');
  assert.equal(audits[0].slug, 'tenant-d');
  assert.equal(audits[0].data.message, input.params.message);
});

test('post: no Axle channel is 409, the hub is 400, an unknown tenant fails', async () => {
  await assert.rejects(
    fakes({ target: null }).a.post(HUB_ADMIN, 'tenant-b', { message: 'hi' }),
    (e) => e.status === 409,
  );
  await assert.rejects(
    fakes().a.post(HUB_ADMIN, 'hub', { message: 'hi' }),
    (e) => e.status === 400,
  );
  await assert.rejects(fakes().a.post(HUB_ADMIN, 'missing', { message: 'hi' }), /no tenant/);
});

test('post: at most 10 announcements per spoke in 24 hours; other hub notices and older posts do not count', async () => {
  const now = Date.parse('2026-10-19T22:00:00Z');
  const ann = (i, ageH) => ({
    id: `old${i}`,
    slug: 'tenant-d',
    type: 'hub-notice',
    reason: `${ANNOUNCEMENT_REASON} by human`,
    params: {},
    createdAt: new Date(now - ageH * 3600e3).toISOString(),
  });
  const existing = [
    ...Array.from({ length: 9 }, (_, i) => ann(i, 1)),
    ann(99, 30),
    {
      id: 'note',
      slug: 'tenant-d',
      type: 'hub-notice',
      reason: 'Teams hub notice for hub-admin conversation',
      params: {},
      createdAt: new Date(now).toISOString(),
    },
  ];
  const { a } = fakes({ existing, now });
  await a.post(AGENT, 'tenant-d', { message: 'tenth' });
  await assert.rejects(a.post(AGENT, 'tenant-d', { message: 'eleventh' }), (e) => e.status === 429);
});

test('get and list return announcements only', async () => {
  const { a, rows } = fakes();
  const posted = await a.post(HUB_ADMIN, 'tenant-d', { message: 'hello' });
  rows.push({
    id: 'note',
    slug: 'tenant-d',
    type: 'hub-notice',
    reason: 'Teams hub notice for hub-admin conversation',
    params: {},
  });
  rows[0].status = 'done';
  rows[0].result = { posted: true, messageId: '1792449000000' };
  const got = await a.get(HUB_ADMIN, 'tenant-d', posted.id);
  assert.equal(got.posted, true);
  assert.equal(got.messageId, '1792449000000');
  await assert.rejects(a.get(HUB_ADMIN, 'tenant-d', 'note'), (e) => e.status === 404);
  const list = await a.list(HUB_ADMIN, 'tenant-d');
  assert.deepEqual(
    list.map((x) => x.id),
    [posted.id],
  );
});

test('human route gate: hub-realm hub-admin only, and not an operator route', () => {
  assert.equal(HUMAN_ROUTES['POST /api/tenants/:slug/announcements'], undefined);
  assert.throws(() =>
    requireHumanRoute(
      { kind: 'human', role: 'hub-admin', binding: 'tenant:acme' },
      'POST',
      '/api/tenants/:slug/announcements',
      { slug: 'acme' },
    ),
  );
  assert.doesNotThrow(() =>
    requireHumanRoute(HUB_ADMIN, 'POST', '/api/tenants/:slug/announcements', { slug: 'acme' }),
  );
  assert.throws(() =>
    requireHumanRoute(
      { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' },
      'POST',
      '/api/tenants/:slug/announcements',
      { slug: 'acme' },
    ),
  );
});

test('destination: Teams target first, else the Mattermost Hub Agent, else none', () => {
  const teams = {
    gateway: {
      channels: {
        msteams: { hubNotices: { enabled: false, target: TARGET } },
        mattermost: { enabled: true, hubAgent: { enabled: true } },
      },
    },
  };
  assert.deepEqual(announcementDestinationFromSpokeValues(teams), {
    channel: 'msteams',
    target: TARGET,
  });
  const mm = {
    gateway: {
      channels: {
        mattermost: {
          enabled: true,
          hubAgent: { enabled: true, team: 'brightwire', channel: 'hub' },
        },
      },
    },
  };
  assert.deepEqual(announcementDestinationFromSpokeValues(mm), {
    channel: 'mattermost',
    team: 'brightwire',
    mattermostChannel: 'hub',
  });
  const mmDefaults = {
    gateway: { channels: { mattermost: { enabled: true, hubAgent: { enabled: true } } } },
  };
  assert.deepEqual(announcementDestinationFromSpokeValues(mmDefaults), { channel: 'mattermost' });
  assert.equal(
    announcementDestinationFromSpokeValues({
      gateway: { channels: { mattermost: { enabled: true, hubAgent: { enabled: false } } } },
    }),
    null,
  );
  assert.equal(announcementDestinationFromSpokeValues({}), null);
});

test('post on a Mattermost spoke: one hub-agent-post directive as the Hub Agent, counted in the same daily limit', async () => {
  const { a, created, audits } = fakes({
    dest: { channel: 'mattermost', team: 'brightwire', mattermostChannel: 'hub' },
  });
  const out = await a.post(HUB_ADMIN, 'brightwire', { message: 'Gateway update tonight.' });
  assert.equal(created[0].input.type, 'hub-agent-post');
  assert.deepEqual(created[0].input.params, {
    team: 'brightwire',
    channel: 'hub',
    message: `${ANNOUNCEMENT_PREFIX}Gateway update tonight.`,
  });
  assert.equal(out.channel, 'mattermost');
  assert.equal(out.target, 'mattermost:brightwire/hub');
  assert.equal(audits[0].data.channel, 'mattermost');
  const now = Date.parse('2026-10-19T22:00:00Z');
  const old = Array.from({ length: 10 }, (_, i) => ({
    id: `m${i}`,
    slug: 'brightwire',
    type: 'hub-agent-post',
    reason: `${ANNOUNCEMENT_REASON} by human`,
    params: {},
    createdAt: new Date(now - 3600e3).toISOString(),
  }));
  const full = fakes({ dest: { channel: 'mattermost' }, existing: old, now });
  await assert.rejects(
    full.a.post(HUB_ADMIN, 'brightwire', { message: 'one more' }),
    (e) => e.status === 429,
  );
  const defaults = fakes({ dest: { channel: 'mattermost' } });
  await defaults.a.post(HUB_ADMIN, 'tenant-b', { message: 'hi' });
  assert.deepEqual(defaults.created[0].input.params, { message: `${ANNOUNCEMENT_PREFIX}hi` });
});

test('hub-agent-post params: Mattermost names, bounded plain message', async () => {
  const { validateHubAgentPostParams } = await import('../src/directives.js');
  assert.deepEqual(
    validateHubAgentPostParams({ team: 'brightwire', channel: 'hub', message: 'hi' }),
    { team: 'brightwire', channel: 'hub', message: 'hi' },
  );
  assert.deepEqual(validateHubAgentPostParams({ message: 'hi' }), { message: 'hi' });
  assert.throws(
    () => validateHubAgentPostParams({ team: 'Bad Team', message: 'hi' }),
    /team must be/,
  );
  assert.throws(
    () => validateHubAgentPostParams({ channel: '../x', message: 'hi' }),
    /channel must be/,
  );
  assert.throws(() => validateHubAgentPostParams({ message: ' ' }), /message is required/);
});
