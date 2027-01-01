import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { graphBinding } from '../graph-inbound.js';
import { pageSchema, subscriptionRow } from '../graph-sync.js';
import { configSchema } from '../outlook-worker.js';

const guid = '11111111-1111-1111-1111-111111111111';
const rfc = '00000000-0000-4000-8000-000000000001';

test('z.guid accepts the Microsoft GUID that Zod 4 z.uuid rejects', () => {
  assert.equal(z.guid().safeParse(guid).success, true);
  assert.equal(z.uuid().safeParse(guid).success, false);
});

test('graph bindings accept a Microsoft GUID that is not an RFC 4122 UUID', () => {
  assert.equal(
    graphBinding.safeParse({
      tenantId: guid,
      mailboxId: guid,
      subscriptionId: guid,
      clientState: 'synthetic-fixture-state'.repeat(2),
    }).success,
    true,
  );
  const rejected = graphBinding.safeParse({
    tenantId: 'not-a-guid',
    mailboxId: rfc,
    subscriptionId: rfc,
    clientState: 'synthetic-fixture-state'.repeat(2),
  });
  assert.equal(rejected.success, false);
  assert.ok(rejected.error.issues.length > 0);
  assert.equal(typeof rejected.error.issues[0]?.message, 'string');
});

test('graph sync rows accept offset datetimes and optional received times', () => {
  assert.equal(
    subscriptionRow.safeParse({
      id: guid,
      expirationDateTime: '2026-01-01T00:00:00+00:00',
      notificationUrl: 'https://example.com/graph',
      resource: 'users/mailbox/mailFolders/inbox/messages',
      changeType: 'created',
    }).success,
    true,
  );
  assert.equal(
    pageSchema.safeParse({
      value: [{ id: 'abc', receivedDateTime: '2026-01-01T00:00:00.1234567Z' }],
    }).success,
    true,
  );
  assert.equal(
    subscriptionRow.safeParse({
      id: guid,
      expirationDateTime: 'yesterday',
      notificationUrl: 'https://example.com/graph',
      resource: 'inbox',
      changeType: 'created',
    }).success,
    false,
  );
  assert.equal(
    subscriptionRow.safeParse({
      id: guid,
      expirationDateTime: '2026-01-01T00:00:00+0000',
      notificationUrl: 'https://example.com/graph',
      resource: 'inbox',
      changeType: 'created',
    }).success,
    false,
  );
});

test('outlook worker config keeps email, URL, GUID, and strict checks', () => {
  const cfg = {
    slug: 'demo',
    tenantId: guid,
    mailboxId: guid,
    mailbox: 'inbox@example.com',
    orgDomains: ['example.com'],
    database: '/var/lib/mail/queue.db',
    mailClientId: guid,
    directoryClientId: rfc,
    mailFederatedFile: '/var/run/mail.token',
    directoryFederatedFile: '/var/run/directory.token',
    recordsOrigin: 'https://records.example.com/',
    controlOrigin: 'https://control.example.com/',
    recordsBearerFile: '/var/run/records.token',
    controlBearerFile: '/var/run/control.token',
  };
  assert.equal(configSchema.safeParse(cfg).success, true);
  assert.equal(configSchema.safeParse({ ...cfg, mailbox: 'not-an-email' }).success, false);
  assert.equal(
    configSchema.safeParse({ ...cfg, recordsOrigin: 'http://records.example.com/' }).success,
    false,
  );
  let malformedUrlRejected = false;
  try {
    malformedUrlRejected = !configSchema.safeParse({ ...cfg, recordsOrigin: 'not a url' }).success;
  } catch {
    malformedUrlRejected = true;
  }
  assert.equal(malformedUrlRejected, true);
  assert.equal(configSchema.safeParse({ ...cfg, extra: true }).success, false);
});
