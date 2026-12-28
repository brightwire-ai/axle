// Fleet-declared Mattermost hub-admin bindings (KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS).
// Mattermost blanks auth_service/auth_data for non-system-admin readers (the control-api bot),
// so the SSO path cannot see the link. A fleet binding (Keycloak subject + immutable Mattermost
// user id) is the fallback; the SSO fields stay first when visible, and Keycloak hub-admins is
// always checked live.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ChatIdentities,
  MemoryChatIdentitiesStore,
  parseMattermostBindings,
} from '../src/chat-identities.js';
import { loadConfig } from '../src/config.js';

const ADMIN_MM = 'm7tf95dimb8afgbkq6jbmt3imr';
const OTHER_MM = 'zzzzzzzzzzzzzzzzzzzzzzzzzz';
const BOT_MM = 'bbbbbbbbbbbbbbbbbbbbbbbbbb';
const GONE_MM = 'dddddddddddddddddddddddddd';

function makeDirectory() {
  const state = { admins: new Set(['kc-admin']), disabled: new Set(), down: false, calls: 0 };
  return {
    state,
    async isHubAdminSubject(subject) {
      state.calls += 1;
      if (state.down) return { ok: false, reason: 'directory_unavailable' };
      if (state.disabled.has(subject)) return { ok: false, reason: 'disabled' };
      if (!state.admins.has(subject)) return { ok: false, reason: 'not_hub_admin' };
      return { ok: true, subject };
    },
  };
}

function hiddenUser(id, extra = {}) {
  // What a system_user bot token sees: SSO fields blanked by Mattermost.
  return {
    id,
    username: `u-${id.slice(0, 4)}`,
    auth_service: '',
    auth_data: '',
    delete_at: 0,
    is_bot: false,
    ...extra,
  };
}

function make({ bindings, users }) {
  const directory = makeDirectory();
  const identities = new ChatIdentities({
    store: new MemoryChatIdentitiesStore(),
    directory,
    realm: 'hub',
    mattermostBindings: bindings,
    mattermostUser: async (id) => users[id] || null,
  });
  return { identities, directory };
}

const resolve = (identities, id) =>
  identities.resolveHubAdminAuthor({
    provider: 'mattermost',
    providerUserId: id,
    autoEnrollMattermost: true,
  });

test('parseMattermostBindings validates and fails closed on bad or duplicate entries', () => {
  assert.deepEqual(parseMattermostBindings(''), []);
  assert.deepEqual(parseMattermostBindings('[]'), []);
  assert.deepEqual(
    parseMattermostBindings(JSON.stringify([{ subject: 'kc-admin', mattermostUserId: ADMIN_MM }])),
    [{ subject: 'kc-admin', mattermostUserId: ADMIN_MM }],
  );
  assert.throws(() => parseMattermostBindings('{'), /must be JSON/);
  assert.throws(() => parseMattermostBindings('{}'), /JSON array/);
  assert.throws(
    () => parseMattermostBindings('[{"subject":"kc-admin","mattermostUserId":"casey"}]'),
    /Mattermost user id/,
  );
  assert.throws(
    () => parseMattermostBindings(`[{"subject":"bad subject","mattermostUserId":"${ADMIN_MM}"}]`),
    /Keycloak subject/,
  );
  assert.throws(
    () =>
      parseMattermostBindings([
        { subject: 'kc-admin', mattermostUserId: ADMIN_MM },
        { subject: 'kc-other', mattermostUserId: ADMIN_MM },
      ]),
    /duplicate mattermostUserId/,
  );
  assert.throws(
    () =>
      parseMattermostBindings([
        { subject: 'kc-admin', mattermostUserId: ADMIN_MM },
        { subject: 'kc-admin', mattermostUserId: OTHER_MM },
      ]),
    /duplicate subject/,
  );
});

test('config reads KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS into hubDirectory.mattermostBindings', () => {
  const baseEnv = {
    HUB_TOKEN: 'H'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'test-db-password-value',
  };
  const cfg = loadConfig({
    ...baseEnv,
    KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS: JSON.stringify([
      { subject: 'kc-admin', mattermostUserId: ADMIN_MM },
    ]),
  });
  assert.deepEqual(cfg.hubDirectory.mattermostBindings, [
    { subject: 'kc-admin', mattermostUserId: ADMIN_MM },
  ]);
  assert.deepEqual(loadConfig(baseEnv).hubDirectory.mattermostBindings, []);
  assert.throws(
    () => loadConfig({ ...baseEnv, KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS: '{' }),
    /must be JSON/,
  );
});

test('hidden SSO fields: bound user resolves via fleet binding, checked live against hub-admins', async () => {
  const users = { [ADMIN_MM]: hiddenUser(ADMIN_MM), [OTHER_MM]: hiddenUser(OTHER_MM) };
  const { identities, directory } = make({
    bindings: [{ subject: 'kc-admin', mattermostUserId: ADMIN_MM }],
    users,
  });

  const ok = await resolve(identities, ADMIN_MM);
  assert.equal(ok.ok, true);
  assert.equal(ok.keycloakSubject, 'kc-admin');
  const rows = await identities.list({ provider: 'mattermost' });
  assert.equal(rows[0].verifiedBy, 'mattermost_fleet_binding');

  // Unbound user with hidden fields still fails closed (no username/email matching).
  const other = await resolve(identities, OTHER_MM);
  assert.equal(other.ok, false);
  assert.equal(other.reason, 'not_sso_linked');

  // Live revocation: removed from hub-admins -> refused at once.
  const before = directory.state.calls;
  directory.state.admins.delete('kc-admin');
  const revoked = await resolve(identities, ADMIN_MM);
  assert.equal(revoked.ok, false);
  assert.equal(revoked.reason, 'not_hub_admin');
  assert.ok(directory.state.calls > before);

  directory.state.admins.add('kc-admin');
  directory.state.down = true;
  const down = await resolve(identities, ADMIN_MM);
  assert.equal(down.reason, 'directory_unavailable');
});

test('a bound subject that is not a hub admin is refused at enrollment', async () => {
  const { identities } = make({
    bindings: [{ subject: 'kc-not-admin', mattermostUserId: ADMIN_MM }],
    users: { [ADMIN_MM]: hiddenUser(ADMIN_MM) },
  });
  const res = await resolve(identities, ADMIN_MM);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not_hub_admin');
});

test('visible SSO fields stay first: they win, and a conflicting binding fails closed', async () => {
  // Visible and matching: enrolled via SSO, not the binding.
  const a = make({
    bindings: [{ subject: 'kc-admin', mattermostUserId: ADMIN_MM }],
    users: { [ADMIN_MM]: hiddenUser(ADMIN_MM, { auth_service: 'openid', auth_data: 'kc-admin' }) },
  });
  assert.equal((await resolve(a.identities, ADMIN_MM)).ok, true);
  assert.equal(
    (await a.identities.list({ provider: 'mattermost' }))[0].verifiedBy,
    'mattermost_openid_sso',
  );

  // Visible SSO subject differs from the binding -> binding_mismatch.
  const b = make({
    bindings: [{ subject: 'kc-admin', mattermostUserId: ADMIN_MM }],
    users: {
      [ADMIN_MM]: hiddenUser(ADMIN_MM, { auth_service: 'openid', auth_data: 'kc-someone-else' }),
    },
  });
  const mismatch = await resolve(b.identities, ADMIN_MM);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'binding_mismatch');

  // Visible non-openid auth service -> not_sso_linked even with a binding.
  const c = make({
    bindings: [{ subject: 'kc-admin', mattermostUserId: ADMIN_MM }],
    users: { [ADMIN_MM]: hiddenUser(ADMIN_MM, { auth_service: 'gitlab', auth_data: 'kc-admin' }) },
  });
  assert.equal((await resolve(c.identities, ADMIN_MM)).reason, 'not_sso_linked');
});

test('bots, deactivated and missing Mattermost users are refused even when bound', async () => {
  const { identities } = make({
    bindings: [
      { subject: 'kc-admin', mattermostUserId: BOT_MM },
      { subject: 'kc-admin-2', mattermostUserId: GONE_MM },
      { subject: 'kc-admin-3', mattermostUserId: OTHER_MM },
    ],
    users: {
      [BOT_MM]: hiddenUser(BOT_MM, { is_bot: true }),
      [GONE_MM]: hiddenUser(GONE_MM, { delete_at: 1700000000000 }),
    },
  });
  assert.equal((await resolve(identities, BOT_MM)).reason, 'bot_user');
  assert.equal((await resolve(identities, GONE_MM)).reason, 'disabled');
  assert.equal((await resolve(identities, OTHER_MM)).reason, 'not_found');
});

test('removing or changing the fleet binding revokes a binding-enrolled row', async () => {
  const store = new MemoryChatIdentitiesStore();
  const directory = makeDirectory();
  const users = { [ADMIN_MM]: hiddenUser(ADMIN_MM) };
  const first = new ChatIdentities({
    store,
    directory,
    mattermostBindings: [{ subject: 'kc-admin', mattermostUserId: ADMIN_MM }],
    mattermostUser: async (id) => users[id] || null,
  });
  assert.equal((await resolve(first, ADMIN_MM)).ok, true);

  // Restart without the binding: the stored row no longer authorizes.
  const second = new ChatIdentities({
    store,
    directory,
    mattermostUser: async (id) => users[id] || null,
  });
  const res = await resolve(second, ADMIN_MM);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'binding_revoked');
});
