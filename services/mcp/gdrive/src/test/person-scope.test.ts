/**
 * Opt-in personScope for Meet transcripts. Drive tools stay unchanged.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { clearTokenCache } from '../google-auth.js';
import { createApp } from '../server.js';
import { parseTenantPolicy } from '../tenant-policy.js';
import { FakeGoogle, GDOC } from './fake-google.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const PUB = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const ALPHA_SA = 'alpha-docs@example-project.iam.gserviceaccount.com';
const SA_JSON = JSON.stringify({
  type: 'service_account',
  private_key_id: 'k1',
  private_key: PEM,
  client_email: ALPHA_SA,
  token_uri: 'https://oauth2.googleapis.com/token',
});
const ORGANIZER = 'organizer@example.test';

describe('gdrive personScope parse', () => {
  it('keeps internalDomains and accepts personScope keys', () => {
    assert.deepEqual(parseTenantPolicy({ internalDomains: ['example.com'] }), {
      internalDomains: ['example.com'],
    });
    assert.deepEqual(
      parseTenantPolicy({
        internalDomains: ['example.com'],
        personScope: 'enforce',
        personScopeServiceIdentities: ['ingest'],
      }),
      {
        internalDomains: ['example.com'],
        personScope: 'enforce',
        personScopeServiceIdentities: ['ingest'],
      },
    );
  });
});

describe('meet personScope (fake Google)', () => {
  const fake = new FakeGoogle();
  let srv: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let port = 0;
  let policy: Record<string, unknown> = { internalDomains: ['example.test'] };

  async function call(
    name: string,
    args: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const raw = await res.text();
    const data =
      raw
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .find((l) => l.startsWith('{')) ?? raw;
    const msg = JSON.parse(data);
    const text = msg.result?.content?.[0]?.text ?? '';
    return { text, isError: msg.result?.isError === true };
  }

  async function restart() {
    if (srv) srv.close();
    const env = {
      ...fake.env(),
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE__ALPHA__MEET_ORGANIZERS: ORGANIZER,
      GDRIVE_TENANT_POLICY__ALPHA: JSON.stringify(policy),
    } as NodeJS.ProcessEnv;
    const { app } = createApp(env);
    srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    port = (srv.address() as { port: number }).port;
  }

  before(async () => {
    await fake.start();
    fake.registerKey(ALPHA_SA, PUB);
    fake.meetRecords = [
      {
        name: 'conferenceRecords/rec1',
        startTime: '2026-09-01T15:00:00.000Z',
        endTime: '2026-09-01T16:00:00.000Z',
        expireTime: '2026-10-01T16:00:00.000Z',
        space: 'spaces/space1',
      },
    ];
    fake.meetSpaces.set('spaces/space1', {
      meetingCode: 'abc-defg-hij',
      meetingUri: 'https://meet.google.com/abc-defg-hij',
    });
    fake.meetTranscripts.set('conferenceRecords/rec1', [
      {
        name: 'conferenceRecords/rec1/transcripts/tr1',
        state: 'FILE_GENERATED',
        startTime: '2026-09-01T15:00:00.000Z',
        endTime: '2026-09-01T16:00:00.000Z',
        docsDestination: { document: 'doc-meet-standup' },
      },
    ]);
    fake.meetParticipants.set('conferenceRecords/rec1', [
      {
        name: 'conferenceRecords/rec1/participants/p1',
        signedinUser: {
          user: 'users/alice',
          displayName: 'Alice Example',
          email: 'alice@example.com',
        },
      },
      {
        name: 'conferenceRecords/rec1/participants/p2',
        signedinUser: {
          user: 'users/user-b',
          displayName: 'User B',
          email: 'user-b@example.com',
        },
      },
    ]);
    fake.meetEntries.set('conferenceRecords/rec1/transcripts/tr1', [
      {
        participant: 'conferenceRecords/rec1/participants/p1',
        text: 'Hello from Alice',
        startTime: '2026-09-01T15:01:00Z',
      },
    ]);
    fake.fixture.files.push({
      id: 'doc-meet-standup',
      name: 'Weekly standup transcript',
      mimeType: GDOC,
      parents: ['meet-recordings'],
      modifiedTime: '2026-09-01T16:05:00.000Z',
      webViewLink: 'https://docs.google.com/document/d/doc-meet-standup/edit',
      meetArtifact: true,
    });
    fake.fixture.docs['doc-meet-standup'] = {
      documentId: 'doc-meet-standup',
      title: 'Weekly standup transcript',
      body: {
        content: [{ paragraph: { elements: [{ textRun: { content: 'Secret standup text\n' } }] } }],
      },
    };
    await restart();
  });
  after(() => {
    srv.close();
    fake.stop();
  });
  beforeEach(() => {
    clearTokenCache();
    fake.seen.length = 0;
  });

  const alice = {
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'alice',
    'x-axle-human-email': 'alice@example.com',
  };
  const userA = {
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'user-a',
    'x-axle-human-email': 'user-a@example.com',
  };

  it('off is unchanged with or without a verified human actor', async () => {
    policy = { internalDomains: ['example.test'] };
    await restart();
    const without = await call('meet_get_transcript', {
      organizer: ORGANIZER,
      name: 'conferenceRecords/rec1/transcripts/tr1',
    });
    const withHuman = await call(
      'meet_get_transcript',
      { organizer: ORGANIZER, name: 'conferenceRecords/rec1/transcripts/tr1' },
      userA,
    );
    assert.equal(withHuman.text, without.text);
    assert.equal(without.isError, false, without.text);
    assert.match(without.text, /Hello from Alice/);
    policy = { internalDomains: ['example.test'], personScope: 'off' };
    await restart();
    const explicitOff = await call(
      'meet_get_transcript',
      { organizer: ORGANIZER, name: 'conferenceRecords/rec1/transcripts/tr1' },
      userA,
    );
    assert.equal(explicitOff.text, without.text);
  });

  it('enforce allows an attendee and denies a non-attendee before transcript download', async () => {
    policy = { internalDomains: ['example.test'], personScope: 'enforce' };
    await restart();
    const allowed = await call(
      'meet_get_transcript',
      { organizer: ORGANIZER, name: 'conferenceRecords/rec1/transcripts/tr1' },
      alice,
    );
    assert.equal(allowed.isError, false, allowed.text);
    assert.match(allowed.text, /Hello from Alice/);
    fake.seen.length = 0;
    const denied = await call(
      'meet_get_transcript',
      { organizer: ORGANIZER, name: 'conferenceRecords/rec1/transcripts/tr1' },
      userA,
    );
    assert.equal(denied.isError, true);
    assert.match(denied.text, /outside this person's meeting scope/);
    assert.doesNotMatch(denied.text, /Hello from Alice|Secret standup text/);
    assert.equal(
      fake.seen.some(
        (s) => String(s.path).includes('/entries') || String(s.path).includes('/export'),
      ),
      false,
      'denied get does not download entries or the Doc',
    );
  });

  it('enforce lets an allowlisted service identity keep tenant-wide Meet reads', async () => {
    policy = {
      internalDomains: ['example.test'],
      personScope: 'enforce',
      personScopeServiceIdentities: ['ingest'],
    };
    await restart();
    const out = await call(
      'meet_get_transcript',
      { organizer: ORGANIZER, name: 'conferenceRecords/rec1/transcripts/tr1' },
      { 'x-axle-persona': 'ingest' },
    );
    assert.equal(out.isError, false, out.text);
    assert.match(out.text, /Hello from Alice/);
  });

  it('enforce refuses a persona turn with no verified human actor', async () => {
    policy = { internalDomains: ['example.test'], personScope: 'enforce' };
    await restart();
    fake.seen.length = 0;
    const out = await call(
      'meet_get_transcript',
      { organizer: ORGANIZER, name: 'conferenceRecords/rec1/transcripts/tr1' },
      { 'x-axle-persona': 'main', 'x-axle-actor-kind': 'autonomous' },
    );
    assert.equal(out.isError, true);
    assert.match(out.text, /no verified human actor/);
    assert.doesNotMatch(out.text, /Hello from Alice|Secret standup text/);
    assert.equal(fake.seen.length, 0, 'missing actor makes no Google call');
  });
});
