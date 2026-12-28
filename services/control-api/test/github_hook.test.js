// Hook-config drift, explicit repair, and status. The webhook secret never leaves the process.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createHandler, requireHumanRoute } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { ConfigError, loadConfig, parseGithubWebhookConfig } from '../src/config.js';
import {
  addGithubHookRoutes,
  assertGithubHookAdmin,
  GithubHookAdmin,
  hookDrift,
  scheduleHookRepair,
  textWithoutSecrets,
} from '../src/github-hook.js';
import { HttpError, Router } from '../src/http.js';

const SECRET = `whsec-${'a'.repeat(24)}`;
const URL = 'https://hooks.example.test/api/github/webhooks';

function config(over = {}) {
  return {
    secret: SECRET,
    previous: '',
    url: URL,
    mode: 'auto',
    ingress: false,
    pollFallback: true,
    repairOnStart: false,
    ...over,
  };
}

function github(over = {}) {
  const calls = [];
  const api = {
    calls,
    async hookConfig() {
      calls.push('read');
      return {
        url: 'https://old.example.test/hook',
        content_type: 'form',
        insecure_ssl: '1',
        secret: SECRET,
      };
    },
    async appEvents() {
      calls.push('events');
      return ['push'];
    },
    async updateHookConfig(body) {
      calls.push({ update: body });
      return { url: body.url, content_type: 'json', insecure_ssl: '0', secret: '********' };
    },
    async hookDeliveries() {
      calls.push('deliveries');
      return [
        {
          id: 7,
          event: 'ping',
          status_code: 200,
          delivered_at: '2026-12-07T00:00:00Z',
          request: { payload: SECRET },
        },
      ];
    },
    async redeliverHook(id) {
      calls.push({ redeliver: id });
      return { id };
    },
    ...over,
  };
  return api;
}

function contains(value, secret) {
  return JSON.stringify(value).includes(secret);
}

test('hook drift names the fields and the events the API cannot change', () => {
  const report = hookDrift({
    current: {
      url: 'https://old.example.test/hook',
      content_type: 'form',
      insecure_ssl: '1',
      secret: SECRET,
    },
    events: ['push'],
    url: URL,
  });
  assert.equal(report.drifted, true);
  assert.deepEqual(
    report.fields.map((field) => field.field),
    ['url', 'content_type', 'insecure_ssl'],
  );
  assert.deepEqual(report.events.unchangeable, [
    'issues',
    'issue_comment',
    'pull_request',
    'pull_request_review',
  ]);
  assert.equal(report.hook.secret, undefined);
  assert.equal(contains(report, SECRET), false);
});

test('read does not update, and repair sends the secret without returning it', async () => {
  const api = github();
  const admin = new GithubHookAdmin({
    github: api,
    config: config(),
    issueFollow: { enabled: true },
    webhook: {
      metrics: () => ({
        rejected: { bad_signature: 2, missing_signature: 1 },
        deduped: 4,
        unmapped: 3,
        lastDeliveryAt: '2026-12-07T01:00:00.000Z',
      }),
    },
  });
  const read = await admin.read();
  assert.deepEqual(api.calls, ['read', 'events']);
  assert.equal(contains(read, SECRET), false);
  const repaired = await admin.repair();
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.drifted, true);
  assert.deepEqual(repaired.events.unchangeable, [
    'issues',
    'issue_comment',
    'pull_request',
    'pull_request_review',
  ]);
  assert.equal(contains(repaired, SECRET), false);
  const update = api.calls.find((call) => call.update);
  assert.equal(update.update.url, URL);
  assert.equal(update.update.content_type, 'json');
  assert.equal(update.update.insecure_ssl, '0');
  assert.equal(update.update.secret, SECRET);
  assert.equal(
    api.calls.some((call) => call.redeliver),
    false,
  );
  const status = await admin.status();
  assert.equal(status.enabled, true);
  assert.equal(status.url, URL);
  assert.equal(status.lastDeliveryAt, '2026-12-07T01:00:00.000Z');
  assert.equal(status.signatureFailures, 3);
  assert.equal(status.unmapped, 3);
  assert.equal(status.deduped, 4);
  assert.equal(status.pollingSweep.active, true);
  assert.equal(status.pollingSweep.selected, true);
  assert.equal(status.repairOnStart, false);
  assert.equal(contains(status, SECRET), false);
});

test('repair can redeliver a ping and does not copy the delivery body', async () => {
  const api = github();
  const admin = new GithubHookAdmin({ github: api, config: config() });
  const report = await admin.repair({ redeliverPing: true });
  assert.equal(report.ping.redelivered, true);
  assert.equal(report.ping.id, 7);
  assert.equal(report.ping.payload, undefined);
  assert.equal(contains(report, SECRET), false);
});

test('a missing url or secret does not call GitHub, and startup repair stays off', async () => {
  const api = github();
  const admin = new GithubHookAdmin({ github: api, config: config({ url: '', secret: '' }) });
  await assert.rejects(
    () => admin.repair(),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.deepEqual(api.calls, []);
  const lines = [];
  const logger = {
    info(_msg, fields) {
      lines.push(fields);
    },
    warn(_msg, fields) {
      lines.push(fields);
    },
  };
  assert.equal(scheduleHookRepair(admin, { enabled: false, logger }), null);
  assert.deepEqual(api.calls, []);
  const noisy = github({
    async updateHookConfig() {
      throw new Error(`refused ${SECRET}`);
    },
  });
  const opted = new GithubHookAdmin({ github: noisy, config: config() });
  await scheduleHookRepair(opted, { enabled: true, logger });
  assert.equal(JSON.stringify(lines).includes(SECRET), false);
  assert.match(lines.at(-1).error, /\[redacted\]/);
});

test('github hook routes are hub-admin only and do not echo the secret', async () => {
  const api = github();
  const admin = new GithubHookAdmin({
    github: api,
    config: config(),
    issueFollow: { enabled: false },
    webhook: { metrics: () => ({ rejected: {}, deduped: 0, unmapped: 0 }) },
  });
  const hub = 'H'.repeat(48);
  const tenant = 'tenant-token-example';
  const agent = 'hub-agent-token-example';
  const authenticator = createAuthenticator({
    hubToken: hub,
    lookupTenantToken: async (hash) => {
      if (hash === sha256Hex(tenant)) return { id: '1', slug: 'example', kind: 'tenant' };
      if (hash === sha256Hex(agent))
        return { id: '2', slug: 'hub', kind: 'hub-agent', persona: 'main', role: 'admin' };
      return null;
    },
  });
  const router = new Router();
  addGithubHookRoutes(router, admin);
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, token, init = {}) =>
    fetch(base + path, {
      ...init,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'content-type': 'application/json',
        ...(init.headers || {}),
      },
    });
  try {
    assert.equal((await call('/api/github/webhooks/status')).status, 401);
    assert.equal((await call('/api/github/webhooks/status', tenant)).status, 403);
    assert.equal((await call('/api/github/hook/config', agent)).status, 403);
    const status = await call('/api/github/webhooks/status?ping=true', hub);
    assert.equal(status.status, 200);
    const statusBody = await status.json();
    assert.equal(statusBody.enabled, true);
    assert.equal(statusBody.pollingSweep.selected, true);
    assert.equal(statusBody.ping.found, true);
    assert.equal(statusBody.ping.id, 7);
    assert.equal(JSON.stringify(statusBody).includes(SECRET), false);
    const before = api.calls.filter((call) => call.update).length;
    const refused = await call('/api/github/hook/config', hub, {
      method: 'POST',
      body: JSON.stringify({ repair: false }),
    });
    assert.equal(refused.status, 400);
    assert.equal(api.calls.filter((call) => call.update).length, before);
    const repaired = await call('/api/github/hook/config', hub, {
      method: 'POST',
      body: JSON.stringify({ repair: true }),
    });
    assert.equal(repaired.status, 200);
    const repairedBody = await repaired.json();
    assert.equal(repairedBody.repaired, true);
    assert.equal(JSON.stringify(repairedBody).includes(SECRET), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a human hub-admin is accepted and a spoke admin is not', () => {
  requireHumanRoute(
    { kind: 'human', role: 'hub-admin', binding: 'hub' },
    'POST',
    '/api/github/hook/config',
  );
  assert.throws(
    () =>
      requireHumanRoute(
        { kind: 'human', role: 'spoke-admin', binding: 'tenant:example' },
        'GET',
        '/api/github/webhooks/status',
      ),
    (err) => err instanceof HttpError && err.status === 403,
  );
  assert.throws(
    () => assertGithubHookAdmin({ kind: 'tenant', slug: 'example' }),
    (err) => err.status === 403,
  );
  assert.doesNotThrow(() =>
    assertGithubHookAdmin({ kind: 'service-account', role: 'hub-admin', binding: 'hub' }),
  );
});

test('webhook config rejects a url that is not the hook route and accepts both reconciled paths', () => {
  assert.throws(
    () => parseGithubWebhookConfig({ GITHUB_WEBHOOK_URL: 'https://hooks.example.test/api/other' }),
    ConfigError,
  );
  assert.equal(
    parseGithubWebhookConfig({
      GITHUB_WEBHOOK_URL: 'https://hooks.example.test/api/github/webhooks',
    }).url,
    'https://hooks.example.test/api/github/webhooks',
  );
  assert.equal(
    parseGithubWebhookConfig({ GITHUB_WEBHOOK_URL: 'https://hooks.example.test/api/hooks/github' })
      .url,
    'https://hooks.example.test/api/hooks/github',
  );
  assert.equal(parseGithubWebhookConfig({}).repairOnStart, false);
  assert.equal(parseGithubWebhookConfig({}).prWakesEnabled, false);
  assert.equal(
    parseGithubWebhookConfig({ GITHUB_WEBHOOK_PR_WAKES_ENABLED: 'true' }).prWakesEnabled,
    true,
  );
  assert.equal(parseGithubWebhookConfig({}).mode, 'auto');
  assert.equal(textWithoutSecrets(`failed ${SECRET}`, [SECRET]).includes(SECRET), false);
});

test('GITHUB_API_URL rejects cleartext http:, embedded credentials, query, and hash; accepts https:', () => {
  const base = { HUB_TOKEN: 'h'.repeat(40), DB_HOST: 'db.example.test', DB_PASSWORD: 'pw' };
  assert.equal(loadConfig(base).github.apiBase, 'https://api.github.com');
  assert.equal(
    loadConfig({ ...base, GITHUB_API_URL: 'https://github.example.test/api/v3/' }).github.apiBase,
    'https://github.example.test/api/v3',
  );
  assert.throws(
    () => loadConfig({ ...base, GITHUB_API_URL: 'http://api.github.com' }),
    ConfigError,
  );
  assert.throws(
    () => loadConfig({ ...base, GITHUB_API_URL: 'http://127.0.0.1:8080' }),
    ConfigError,
  );
  assert.throws(
    () => loadConfig({ ...base, GITHUB_API_URL: 'https://user:pass@github.example.test' }),
    ConfigError,
  );
  assert.throws(
    () => loadConfig({ ...base, GITHUB_API_URL: 'https://github.example.test?foo=1' }),
    ConfigError,
  );
});
