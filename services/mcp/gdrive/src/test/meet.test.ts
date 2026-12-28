/**
 * Meet transcript tools against the fake Google: organizer allowlist fails closed before any
 * Google call, the Meet token's scopes are only the two Meet scopes (keyless signJwt and
 * service-account-key RS256), conference and entry pagination, entries formatted with
 * participant display names, and a 403 names those DWD scopes.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { clearTokenCache } from '../google-auth.js';
import {
  documentIdFromDestination,
  ENTRIES_EXPIRED_NOTE,
  formatTranscriptEntries,
  MEET_SCOPES,
} from '../meet.js';
import { createApp } from '../server.js';
import { FakeGoogle, GDOC } from './fake-google.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const PUB = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const ALPHA_SA = 'alpha-docs@example-project.iam.gserviceaccount.com';
const BETA_SA = 'beta-docs@example-project.iam.gserviceaccount.com';
const SA_JSON = JSON.stringify({
  type: 'service_account',
  private_key_id: 'k1',
  private_key: PEM,
  client_email: ALPHA_SA,
  token_uri: 'https://oauth2.googleapis.com/token',
});
const ORGANIZER = 'organizer@example.test';
const OTHER = 'other@example.test';
const MEET_SCOPE = MEET_SCOPES.join(' ');
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const SEP = { timeMin: '2026-09-01', timeMax: '2026-09-03' };

const ENTRIES_TEXT = [
  '[2026-09-01T15:01:00Z] Alex Rivera: Hello from Alex',
  '[2026-09-01T15:01:08Z] Jordan Lee: Thanks Jordan',
  '[2026-09-01T15:02:00Z] Alex Rivera: See you tomorrow',
].join('\n');

describe('transcript formatting', () => {
  it('formats entries as time, display name and text, and drops blank turns', () => {
    const names = new Map([
      ['conferenceRecords/rec1/participants/p1', 'Alex Rivera'],
      ['conferenceRecords/rec1/participants/p2', 'Jordan Lee'],
    ]);
    const text = formatTranscriptEntries(
      [
        {
          participant: 'conferenceRecords/rec1/participants/p1',
          text: 'Hello from Alex',
          startTime: '2026-09-01T15:01:00Z',
        },
        {
          participant: 'conferenceRecords/rec1/participants/p2',
          text: '  ',
          startTime: '2026-09-01T15:01:04Z',
        },
        {
          participant: 'conferenceRecords/rec1/participants/p2',
          text: 'Thanks  Jordan',
          startTime: '2026-09-01T15:01:08Z',
        },
        {
          participant: 'conferenceRecords/rec1/participants/p9',
          text: 'Who was that?',
          startTime: '',
        },
      ],
      names,
    );
    assert.equal(
      text,
      [
        '[2026-09-01T15:01:00Z] Alex Rivera: Hello from Alex',
        '[2026-09-01T15:01:08Z] Jordan Lee: Thanks Jordan',
        'Unknown participant: Who was that?',
      ].join('\n'),
    );
    assert.equal(documentIdFromDestination('docs/doc-meet-standup'), 'doc-meet-standup');
    assert.equal(documentIdFromDestination('doc-meet-standup'), 'doc-meet-standup');
  });
});

describe('meet transcript tools (fake Google)', () => {
  const fake = new FakeGoogle();
  let srv: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let port = 0;

  async function call(slug: string, name: string, args: Record<string, unknown> = {}) {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': slug,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200, `${name}: HTTP ${res.status}`);
    const raw = await res.text();
    const data =
      raw
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .find((l) => l.startsWith('{')) ?? raw;
    const msg = JSON.parse(data);
    assert.ok(msg.result, `${name}: ${JSON.stringify(msg).slice(0, 400)}`);
    const text = msg.result.content?.[0]?.text ?? '';
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { text, isError: msg.result.isError === true, json };
  }

  function oauthClaims(): { scope?: string; sub?: string; iss?: string }[] {
    return fake.seen
      .filter((s) => s.path === '/oauth/token')
      .map((s) => {
        const assertion = new URLSearchParams(s.body as string).get('assertion') ?? '';
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        return JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString());
      });
  }

  function meetDoc(id: string, name: string, modifiedTime: string, text: string): void {
    fake.fixture.files.push({
      id,
      name,
      mimeType: GDOC,
      parents: ['meet-recordings'],
      modifiedTime,
      webViewLink: `https://docs.google.com/document/d/${id}/edit`,
      meetArtifact: true,
    });
    fake.fixture.docs[id] = {
      documentId: id,
      title: name,
      body: { content: [{ paragraph: { elements: [{ textRun: { content: text } }] } }] },
    };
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
      {
        name: 'conferenceRecords/rec2',
        startTime: '2026-09-02T15:00:00.000Z',
        endTime: '2026-09-02T16:00:00.000Z',
        expireTime: '2026-10-02T16:00:00.000Z',
        space: 'spaces/space2',
      },
    ];
    fake.meetSpaces.set('spaces/space1', {
      meetingCode: 'abc-defg-hij',
      meetingUri: 'https://meet.google.com/abc-defg-hij',
    });
    fake.meetSpaces.set('spaces/space2', {
      meetingCode: 'xyz-uvwx-rst',
      meetingUri: 'https://meet.google.com/xyz-uvwx-rst',
    });
    fake.meetTranscripts.set('conferenceRecords/rec1', [
      {
        name: 'conferenceRecords/rec1/transcripts/tr1',
        state: 'FILE_GENERATED',
        startTime: '2026-09-01T15:00:00.000Z',
        endTime: '2026-09-01T16:00:00.000Z',
        docsDestination: {
          document: 'doc-meet-standup',
          exportUri: 'https://docs.google.com/document/d/doc-meet-standup/edit',
        },
      },
    ]);
    fake.meetTranscripts.set('conferenceRecords/rec2', [
      {
        name: 'conferenceRecords/rec2/transcripts/tr2',
        state: 'FILE_GENERATED',
        startTime: '2026-09-02T15:00:00.000Z',
        endTime: '2026-09-02T16:00:00.000Z',
        docsDestination: {
          document: 'doc-meet-design',
          exportUri: 'https://docs.google.com/document/d/doc-meet-design/edit',
        },
      },
    ]);
    fake.meetParticipants.set('conferenceRecords/rec1', [
      {
        name: 'conferenceRecords/rec1/participants/p1',
        signedinUser: { user: 'users/1', displayName: 'Alex Rivera' },
      },
      {
        name: 'conferenceRecords/rec1/participants/p2',
        anonymousUser: { displayName: 'Jordan Lee' },
      },
    ]);
    fake.meetEntries.set('conferenceRecords/rec1/transcripts/tr1', [
      {
        participant: 'conferenceRecords/rec1/participants/p1',
        text: 'Hello from Alex',
        startTime: '2026-09-01T15:01:00Z',
      },
      {
        participant: 'conferenceRecords/rec1/participants/p2',
        text: 'Thanks Jordan',
        startTime: '2026-09-01T15:01:08Z',
      },
      {
        participant: 'conferenceRecords/rec1/participants/p1',
        text: 'See you tomorrow',
        startTime: '2026-09-01T15:02:00Z',
      },
    ]);
    meetDoc(
      'doc-meet-standup',
      'Weekly standup transcript',
      '2026-09-01T16:05:00.000Z',
      'Alex Rivera: Hello from the doc\n',
    );
    meetDoc(
      'doc-meet-design',
      'Design review transcript',
      '2026-09-02T16:05:00.000Z',
      'Design notes\n',
    );
    meetDoc(
      'doc-meet-old',
      'January pipeline review transcript',
      '2026-01-15T18:00:00.000Z',
      'January notes from the doc\n',
    );
    const env = {
      ...fake.env(),
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE__ALPHA__MEET_ORGANIZERS: 'Organizer@Example.test, other@example.test',
      GDRIVE__BETA__DWD_GSA_EMAIL: BETA_SA,
      GDRIVE__BETA__DWD_SUBJECT: 'docs@beta.example.test',
      GDRIVE__BETA__FOLDER_ALLOWLIST: 'fld-beta-root',
      GDRIVE__BETA__MEET_ORGANIZERS: ORGANIZER,
      GDRIVE__BARE__DWD_GSA_EMAIL: BETA_SA,
      GDRIVE__BARE__FOLDER_ALLOWLIST: 'fld-beta-root',
      GDRIVE__BAD__DWD_GSA_EMAIL: BETA_SA,
      GDRIVE__BAD__FOLDER_ALLOWLIST: 'fld-beta-root',
      GDRIVE__BAD__MEET_ORGANIZERS: 'not-an-email',
      GDRIVE__READER__DWD_GSA_EMAIL: BETA_SA,
      GDRIVE__READER__AUTH_PROFILE: 'shared-drive-reader',
      GDRIVE__READER__FOLDER_ALLOWLIST: 'fld-beta-root',
      GDRIVE__READER__MEET_ORGANIZERS: ORGANIZER,
    } as NodeJS.ProcessEnv;
    const { app } = createApp(env);
    srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    port = (srv.address() as { port: number }).port;
  });
  after(() => {
    srv.close();
    fake.stop();
  });
  beforeEach(() => {
    clearTokenCache();
    fake.seen.length = 0;
    fake.signRequests.length = 0;
    fake.meetStatus = 200;
    fake.exchangeStatus = 200;
    fake.signJwtStatus = 200;
    fake.meetEntryPageCap = 0;
  });

  it('allowlist fails closed: missing, malformed, or a non-matching organizer makes no Google call', async () => {
    const missing = await call('bare', 'meet_list_conferences', { organizer: ORGANIZER, ...SEP });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /int--gdrive--bare--MEET_ORGANIZERS/);
    assert.match(missing.text, /No Google call was made/);
    assert.equal(fake.seen.length, 0, 'missing list: no Google call');

    for (const organizer of [
      'stranger@example.test',
      'organizer@example.test.com',
      'not-organizer@example.test',
    ]) {
      fake.seen.length = 0;
      const off = await call('alpha', 'meet_list_transcripts', { organizer, ...SEP });
      assert.equal(off.isError, true, organizer);
      assert.match(off.text, /not on the allowlist/);
      assert.match(off.text, /No Google call was made/);
      assert.equal(fake.seen.length, 0, organizer);
    }

    fake.seen.length = 0;
    const malformed = await call('bad', 'meet_get_transcript', {
      organizer: ORGANIZER,
      documentId: 'doc-meet-old',
    });
    assert.equal(malformed.isError, true);
    assert.match(malformed.text, /malformed/);
    assert.match(malformed.text, /int--gdrive--bad--MEET_ORGANIZERS/);
    assert.equal(fake.seen.length, 0, 'malformed list: no Google call');
    const drive = await call('bad', 'gdrive_list_folder');
    assert.equal(drive.isError, false, drive.text);
    assert.equal(drive.json.folderId, 'fld-beta-root');

    fake.seen.length = 0;
    const reader = await call('reader', 'meet_list_conferences', { organizer: ORGANIZER, ...SEP });
    assert.equal(reader.isError, true);
    assert.match(reader.text, /cannot impersonate/);
    assert.match(reader.text, /No Google call was made/);
    assert.equal(fake.seen.length, 0, 'reader profile: no Google call');
  });

  it('service-account-key and keyless-dwd each mint a Meet-only token for the organizer, not the Drive subject or scope', async () => {
    const alpha = await call('alpha', 'meet_list_conferences', {
      organizer: 'Organizer@Example.test',
      ...SEP,
      maxResults: 20,
    });
    assert.equal(alpha.isError, false, alpha.text);
    assert.equal(fake.signRequests.length, 0, 'key mode does not call signJwt');
    const alphaClaims = oauthClaims();
    assert.equal(alphaClaims.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(alphaClaims[0]!.scope, MEET_SCOPE);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(alphaClaims[0]!.sub, ORGANIZER);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(alphaClaims[0]!.scope!.split(' '), [...MEET_SCOPES]);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(alphaClaims[0]!.scope!.split(' ').includes(DRIVE_SCOPE), false);
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      alphaClaims[0]!.scope!.split(' ').includes('https://www.googleapis.com/auth/drive.readonly'),
      false,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const assertion = new URLSearchParams(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      fake.seen.find((s) => s.path === '/oauth/token')!.body as string,
    ).get('assertion')!;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(Buffer.from(assertion.split('.')[0]!, 'base64url').toString()), {
      alg: 'RS256',
      typ: 'JWT',
    });
    assert.equal(alpha.json.conferences.length, 2);
    assert.equal(alpha.json.conferences[0].meetingCode, 'abc-defg-hij');

    fake.seen.length = 0;
    const again = await call('alpha', 'meet_list_conferences', { organizer: ORGANIZER, ...SEP });
    assert.equal(again.isError, false, again.text);
    assert.equal(
      fake.seen.filter((s) => s.path === '/oauth/token').length,
      0,
      'same organizer and scopes reuse the cached token',
    );
    const other = await call('alpha', 'meet_list_conferences', { organizer: OTHER, ...SEP });
    assert.equal(other.isError, false, other.text);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(oauthClaims().at(-1)!.sub, OTHER);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(oauthClaims().at(-1)!.scope, MEET_SCOPE);

    fake.seen.length = 0;
    fake.signRequests.length = 0;
    clearTokenCache();
    const beta = await call('beta', 'meet_list_conferences', { organizer: ORGANIZER, ...SEP });
    assert.equal(beta.isError, false, beta.text);
    assert.equal(fake.signRequests.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.signRequests[0]!.gsa, BETA_SA);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.signRequests[0]!.claims.sub, ORGANIZER);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.signRequests[0]!.claims.scope, MEET_SCOPE);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.notEqual(fake.signRequests[0]!.claims.sub, 'docs@beta.example.test');
    const folder = await call('beta', 'gdrive_list_folder');
    assert.equal(folder.isError, false, folder.text);
    const driveSign = fake.signRequests.find((s) => s.claims.scope === DRIVE_SCOPE);
    assert.ok(driveSign, 'Drive still requests the Drive scope');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(driveSign!.claims.sub, 'docs@beta.example.test');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(String(driveSign!.claims.scope).includes('meetings.space.readonly'), false);
    const meetCall = fake.seen.find((s) => s.path.startsWith('/meet/v2/conferenceRecords'));
    const driveCall = fake.seen.find((s) => s.path.startsWith('/drive/v3/files?'));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(meetCall!.identity?.sub, ORGANIZER);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(driveCall!.identity?.sub, 'docs@beta.example.test');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.notEqual(meetCall!.bearer, driveCall!.bearer);
  });

  it('conference records and transcript entries paginate; entries become speaker lines and the Doc is exported', async () => {
    const first = await call('alpha', 'meet_list_conferences', {
      organizer: ORGANIZER,
      ...SEP,
      maxResults: 1,
    });
    assert.equal(first.isError, false, first.text);
    assert.equal(first.json.conferences.length, 1);
    assert.equal(first.json.conferences[0].name, 'conferenceRecords/rec1');
    assert.equal(first.json.nextPageToken, '1');
    const second = await call('alpha', 'meet_list_conferences', {
      organizer: ORGANIZER,
      ...SEP,
      maxResults: 1,
      pageToken: first.json.nextPageToken,
    });
    assert.equal(second.json.conferences.length, 1);
    assert.equal(second.json.conferences[0].name, 'conferenceRecords/rec2');
    assert.equal(second.json.nextPageToken, undefined);
    const listed = fake.seen.filter((s) => s.path.startsWith('/meet/v2/conferenceRecords?'));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(decodeURIComponent(listed[1]!.path), /pageToken=1/);

    fake.meetEntryPageCap = 1;
    fake.seen.length = 0;
    const got = await call('alpha', 'meet_get_transcript', {
      organizer: ORGANIZER,
      name: 'conferenceRecords/rec1/transcripts/tr1',
    });
    assert.equal(got.isError, false, got.text);
    assert.equal(got.json.entriesText, ENTRIES_TEXT);
    assert.equal(got.json.entryCount, 3);
    assert.equal(got.json.entriesTruncated, false);
    assert.deepEqual(got.json.attendees, ['Alex Rivera', 'Jordan Lee']);
    assert.equal(got.json.title, 'Weekly standup transcript');
    assert.match(got.json.docText, /Hello from the doc/);
    assert.equal(got.json.docText.includes('\uFEFF'), false, 'export BOM stripped');
    assert.equal(
      fake.seen.filter((s) => s.path.includes('/entries')).length,
      3,
      'entry pages are followed',
    );
    const docGet = fake.seen.find((s) => s.path.startsWith('/drive/v3/files/doc-meet-standup'));
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      docGet!.identity?.sub,
      ORGANIZER,
      "the Doc is read with the organizer's Meet token",
    );
  });

  it('searches by title, date and attendee; expired meetings are the exported Doc', async () => {
    const titled = await call('alpha', 'meet_list_transcripts', {
      organizer: ORGANIZER,
      ...SEP,
      title: 'standup',
    });
    assert.equal(titled.isError, false, titled.text);
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      titled.json.transcripts.map((t: any) => t.title),
      ['Weekly standup transcript'],
    );
    assert.equal(titled.json.transcripts[0].documentId, 'doc-meet-standup');
    assert.equal(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      titled.json.transcripts.some((t: any) => t.title.includes('PRD')),
      false,
    );

    const byPerson = await call('alpha', 'meet_list_transcripts', {
      organizer: ORGANIZER,
      ...SEP,
      attendee: 'alex',
    });
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      byPerson.json.transcripts.map((t: any) => t.conferenceRecord),
      ['conferenceRecords/rec1'],
    );
    const nobody = await call('alpha', 'meet_list_transcripts', {
      organizer: ORGANIZER,
      ...SEP,
      attendee: 'Nobody',
    });
    assert.deepEqual(nobody.json.transcripts, []);

    fake.seen.length = 0;
    const coded = await call('alpha', 'meet_list_transcripts', {
      organizer: ORGANIZER,
      ...SEP,
      meetingCode: 'ABC-DEFG-HIJ',
    });
    assert.equal(coded.json.transcripts.length, 1);
    assert.equal(coded.json.transcripts[0].name, 'conferenceRecords/rec1/transcripts/tr1');
    const filter = decodeURIComponent(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      fake.seen
        .find((s) => s.path.startsWith('/meet/v2/conferenceRecords?'))!
        .path.replace(/\+/g, ' '),
    );
    assert.match(filter, /space\.meeting_code = "abc-defg-hij"/);

    const old = await call('alpha', 'meet_list_transcripts', {
      organizer: ORGANIZER,
      timeMin: '2026-01-01',
      timeMax: '2026-01-31',
    });
    assert.equal(old.isError, false, old.text);
    assert.equal(old.json.transcripts.length, 1);
    assert.equal(old.json.transcripts[0].source, 'drive');
    assert.equal(old.json.transcripts[0].entriesAvailable, false);
    assert.equal(old.json.transcripts[0].documentId, 'doc-meet-old');
    assert.equal(old.json.transcripts[0].title, 'January pipeline review transcript');

    fake.seen.length = 0;
    const docOnly = await call('alpha', 'meet_get_transcript', {
      organizer: ORGANIZER,
      documentId: 'doc-meet-old',
    });
    assert.equal(docOnly.isError, false, docOnly.text);
    assert.match(docOnly.json.docText, /January notes from the doc/);
    assert.match(docOnly.json.entriesNote, /30 days/);
    assert.equal(docOnly.json.entriesText, '');
    assert.equal(
      fake.seen.some((s) => s.path.includes('/entries')),
      false,
      'an expired Doc is not an entries call',
    );

    const expiredEntries = await call('alpha', 'meet_get_transcript', {
      organizer: ORGANIZER,
      name: 'conferenceRecords/rec2/transcripts/tr2',
    });
    assert.equal(expiredEntries.isError, false, expiredEntries.text);
    assert.equal(expiredEntries.json.entriesNote, ENTRIES_EXPIRED_NOTE);
    assert.match(expiredEntries.json.docText, /Design notes/);

    const project = await call('alpha', 'meet_get_transcript', {
      organizer: ORGANIZER,
      documentId: 'doc-alpha-prd',
    });
    assert.equal(project.isError, true);
    assert.match(project.text, /drive\.meet\.readonly/);
    assert.equal(
      project.text.includes('Runway dashboard PRD'),
      false,
      'the Meet token cannot read a project Doc',
    );

    fake.seen.length = 0;
    const outside = await call('alpha', 'gdrive_get_doc', { fileId: 'doc-meet-standup' });
    assert.equal(outside.isError, true);
    assert.match(outside.text, /FOLDER_ALLOWLIST/);
    assert.equal(
      fake.seen.some((s) => s.path.includes('/export')),
      false,
      'Drive tools do not export a Meet Recording outside the folder allowlist',
    );
  });

  it('a 403 names the Meet DWD scopes and leaves the Drive token alone', async () => {
    fake.signJwtStatus = 403;
    const signed = await call('beta', 'meet_list_conferences', { organizer: ORGANIZER, ...SEP });
    assert.equal(signed.isError, true);
    assert.match(signed.text, /signJwt failed HTTP 403/);
    assert.match(signed.text, /https:\/\/www\.googleapis\.com\/auth\/meetings\.space\.readonly/);
    assert.match(signed.text, /https:\/\/www\.googleapis\.com\/auth\/drive\.meet\.readonly/);
    assert.match(signed.text, /Security, then API controls, then Domain-wide delegation/);
    assert.doesNotMatch(signed.text, /allowlisted folder/);
    assert.equal(
      fake.seen.some((s) => s.path === '/oauth/token'),
      false,
      'signJwt 403 does not exchange',
    );

    fake.signJwtStatus = 200;
    fake.meetStatus = 403;
    clearTokenCache();
    const api = await call('beta', 'meet_list_conferences', { organizer: ORGANIZER, ...SEP });
    assert.equal(api.isError, true);
    assert.match(api.text, /Meet conferenceRecords\.list failed HTTP 403/);
    assert.match(api.text, /https:\/\/www\.googleapis\.com\/auth\/meetings\.space\.readonly/);
    assert.match(api.text, /https:\/\/www\.googleapis\.com\/auth\/drive\.meet\.readonly/);

    fake.meetStatus = 200;
    fake.exchangeStatus = 401;
    clearTokenCache();
    const exchanged = await call('beta', 'meet_list_conferences', { organizer: ORGANIZER, ...SEP });
    assert.equal(exchanged.isError, true);
    assert.match(exchanged.text, /unauthorized_client/);
    assert.match(exchanged.text, /https:\/\/www\.googleapis\.com\/auth\/meetings\.space\.readonly/);
    assert.match(exchanged.text, /https:\/\/www\.googleapis\.com\/auth\/drive\.meet\.readonly/);
    assert.equal(exchanged.text.includes('sig-'), false, 'assertion scrubbed');

    fake.exchangeStatus = 200;
    clearTokenCache();
    fake.seen.length = 0;
    fake.signRequests.length = 0;
    const folder = await call('beta', 'gdrive_list_folder');
    assert.equal(folder.isError, false, folder.text);
    assert.equal(oauthClaims().length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(oauthClaims()[0]!.scope, DRIVE_SCOPE);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(oauthClaims()[0]!.sub, 'docs@beta.example.test');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.signRequests[0]!.claims.scope, DRIVE_SCOPE);
  });

  it('gdrive_status reports the organizer allowlist and the Meet scopes separately from the Drive scope', async () => {
    const status = await call('alpha', 'gdrive_status');
    assert.equal(status.isError, false);
    assert.deepEqual(status.json.meetOrganizers, [ORGANIZER, OTHER]);
    assert.deepEqual(status.json.meetScopes, [...MEET_SCOPES]);
    assert.deepEqual(status.json.scopes, [DRIVE_SCOPE]);
    assert.equal(fake.seen.length, 0);
  });
});
