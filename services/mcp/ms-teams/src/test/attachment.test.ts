/**
 * teams_read_attachment (card 9000000000000001118, plan DR04): a Word file
 * attached to a Teams thread is read as text. Turns against the tool handler,
 * the way no-chats.test.ts drives every tool:
 *  1. a .docx attachment stored in the channel files folder is resolved through
 *     Graph (site → drive → item) and its text extracted in-process by the
 *     mcp-sharepoint extractor, with the download made on graph.microsoft.com
 *     and never on the SharePoint host;
 *  2. a name no attachment carries is refused before any download;
 *  3. actor ACL on and no Microsoft user on the turn: refused with NO_ACTOR
 *     before Graph is called at all;
 *  4. an attachment stored outside the channel files folder is refused and not
 *     downloaded, unless actor ACL is on and the actor is an ACL admin.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../../../sharepoint/src/archive.js';
import { clearActorAccessCache, NO_ACTOR } from '../actor-access.js';
import { sharePointUrlParts } from '../attachment.js';
import { clearTokenCache, setGraphFetchImpl } from '../graph.js';
import { DailyQuotaTracker, loadTeamsPolicy } from '../policy.js';
import { buildMcpServer, type TurnActor } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

/** Minimal deflated ZIP (same layout as the mcp-sharepoint document tests) so an OOXML package can be built in memory. */
function buildZip(members: { name: string; data: string }[]): Buffer {
  const locals: Buffer[] = [];
  const cens: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const data = Buffer.from(m.data, 'utf8');
    const body = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    cens.push(cen, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(cens);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function docx(paragraphs: string[]): Buffer {
  const body = paragraphs
    .map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`)
    .join('');
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    },
    {
      name: '_rels/.rels',
      data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
    },
  ]);
}

const TEAM = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CHANNEL = '19:sweep@thread.tacv2';
const MEMBER = '00000000-0000-0000-0000-0000000000a1';
const ADMIN = '00000000-0000-0000-0000-0000000000ad';
const OOXML_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MEMO_URL = 'https://contoso.sharepoint.com/sites/Corp/Shared%20Documents/General/memo.docx';
const RESTRICTED_URL =
  'https://contoso.sharepoint.com/sites/Restricted/Shared%20Documents/secret.docx';
const FOREIGN_HOST_URL = 'https://files.example.com/secret.docx';
const MEMO_DOCX = docx(['Unique sentence alpha-1347-docx']);
const RESTRICTED_DOCX = docx(['Restricted sentence omega-scope-secret']);
const SENTENCE = 'Unique sentence alpha-1347-docx';
const RESTRICTED_SENTENCE = 'Restricted sentence omega-scope-secret';
const OUTSIDE_CHANNEL =
  "the attachment is stored outside this channel's files, so it can't be read for you";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('teams_read_attachment', () => {
  const calls: string[] = [];
  /** The message GET m1 returns this; each turn sets the attachments it carries. */
  let message: unknown = {};

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    clearActorAccessCache();
    message = {
      id: 'm1',
      attachments: [
        { id: 'att-1', name: 'memo.docx', contentType: OOXML_DOCX, contentUrl: MEMO_URL },
      ],
    };
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      calls.push(url);
      const path = url.split('?')[0] ?? url;
      if (url.includes('login.microsoftonline.com')) {
        return json({
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }
      if (path.endsWith('/content')) {
        const restricted = path.includes('item-restricted');
        return new Response(new Uint8Array(restricted ? RESTRICTED_DOCX : MEMO_DOCX), {
          status: 200,
          headers: { 'content-type': OOXML_DOCX },
        });
      }
      if (url.includes('/joinedTeams')) {
        return json({ value: [{ id: TEAM, displayName: 'Corp' }] });
      }
      if (url.includes('/channels/') && url.includes('membershipType')) {
        return json({ id: CHANNEL, displayName: 'General', membershipType: 'standard' });
      }
      if (url.includes('/filesFolder')) {
        return json({
          id: 'folder-channel',
          webUrl: 'https://contoso.sharepoint.com/sites/Corp/Shared Documents/General',
          parentReference: { driveId: 'drive-docx', id: 'root-docx' },
        });
      }
      if (url.includes('/messages/m1') && !url.includes('/replies')) {
        return json(message);
      }
      if (/\/sites\/[^/]+:\//.test(url)) {
        return json({
          id: url.toLowerCase().includes('restricted') ? 'site-restricted' : 'site-docx',
        });
      }
      if (url.includes('/sites/') && url.includes('/drives')) {
        if (url.includes('site-restricted')) {
          return json({
            value: [
              {
                id: 'drive-restricted',
                webUrl: 'https://contoso.sharepoint.com/sites/Restricted/Shared Documents',
              },
            ],
          });
        }
        return json({
          value: [
            {
              id: 'drive-docx',
              webUrl: 'https://contoso.sharepoint.com/sites/Corp/Shared Documents',
            },
          ],
        });
      }
      if (url.includes('/drives/') && url.includes('/root:/')) {
        if (url.includes('drive-restricted')) {
          return json({
            id: 'item-restricted',
            name: 'secret.docx',
            size: RESTRICTED_DOCX.length,
            file: {},
            parentReference: { driveId: 'drive-restricted', id: 'folder-restricted' },
          });
        }
        return json({
          id: 'item-docx',
          name: 'memo.docx',
          size: MEMO_DOCX.length,
          file: {},
          parentReference: { driveId: 'drive-docx', id: 'folder-channel' },
        });
      }
      if (url.includes('/items/item-docx')) {
        return json({
          id: 'item-docx',
          parentReference: {
            driveId: 'drive-docx',
            id: 'folder-channel',
            path: '/drives/drive-docx/root:/General',
          },
        });
      }
      if (url.includes('/items/item-restricted')) {
        return json({
          id: 'item-restricted',
          parentReference: {
            driveId: 'drive-restricted',
            id: 'folder-restricted',
            path: '/drives/drive-restricted/root:',
          },
        });
      }
      if (url.includes('/items/folder-channel')) {
        return json({
          id: 'folder-channel',
          parentReference: { driveId: 'drive-docx', id: 'root-docx' },
        });
      }
      return json({});
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  function readAttachmentHandler(turn?: TurnActor) {
    const env = {
      MSFT__ALPHA__TENANT_ID: 'tid-att',
      MSFT__ALPHA__CLIENT_ID: 'cid-att',
      MSFT__ALPHA__CLIENT_SECRET: 'sec-att-never-sent-to-graph',
    };
    const policy = loadTeamsPolicy({});
    const mcp = buildMcpServer(
      'alpha',
      new TenantResolver(new EnvCredSource(env)),
      policy,
      new DailyQuotaTracker(),
      turn,
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    ) as any;
    // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
    return mcp._registeredTools['teams_read_attachment'].handler;
  }

  it("reads a Word attachment from the thread's SharePoint copy through Graph", async () => {
    const handler = readAttachmentHandler({
      actor: 'user-att',
      acl: { enabled: false, adminObjectIds: [], adminTeamIds: [] },
    });
    const res = await handler({
      team_id: TEAM,
      channel_id: CHANNEL,
      message_id: 'm1',
      name: 'memo.docx',
    });
    const text = res.content?.[0]?.text ?? '';
    assert.notEqual(res.isError, true, text);
    assert.ok(text.includes(SENTENCE), 'the Word text came back');
    assert.ok(text.includes('kind=docx'), 'the extractor reported a Word file');
    const downloads = calls.filter((u) => (u.split('?')[0] ?? u).endsWith('/content'));
    assert.ok(downloads.length >= 1, 'the attachment bytes were downloaded');
    for (const u of downloads) {
      assert.ok(u.startsWith('https://graph.microsoft.com/'), u);
      assert.equal(u.includes('contoso.sharepoint.com'), false, u);
    }
  });

  it('errors on a missing attachment name and never downloads anything', async () => {
    message = {
      id: 'm1',
      attachments: [
        {
          id: 'att-1',
          name: 'notes.txt',
          contentType: 'text/plain',
          contentUrl:
            'https://contoso.sharepoint.com/sites/Corp/Shared%20Documents/General/notes.txt',
        },
      ],
    };
    const handler = readAttachmentHandler({
      actor: 'user-att',
      acl: { enabled: false, adminObjectIds: [], adminTeamIds: [] },
    });
    const res = await handler({
      team_id: TEAM,
      channel_id: CHANNEL,
      message_id: 'm1',
      name: 'missing.docx',
    });
    const text = res.content?.[0]?.text ?? '';
    assert.equal(res.isError, true);
    assert.match(text, /no attachment named/);
    assert.equal(
      calls.some((u) => (u.split('?')[0] ?? u).endsWith('/content')),
      false,
      'no /content download was requested',
    );
  });

  it('refuses a turn without a Microsoft user even when actor ACL is off', async () => {
    const res = await readAttachmentHandler()({
      team_id: TEAM,
      channel_id: CHANNEL,
      message_id: 'm1',
      name: 'memo.docx',
    });
    assert.equal(res.isError, true);
    assert.ok(res.content[0].text.includes(NO_ACTOR));
    assert.equal(calls.length, 0);
  });

  it('refuses the turn when actor ACL is on and no Microsoft user is on it', async () => {
    const handler = readAttachmentHandler({
      actor: null,
      acl: { enabled: true, adminObjectIds: [], adminTeamIds: [] },
    });
    const res = await handler({
      team_id: TEAM,
      channel_id: CHANNEL,
      message_id: 'm1',
      name: 'memo.docx',
    });
    const text = res.content?.[0]?.text ?? '';
    assert.equal(res.isError, true);
    assert.ok(text.includes(NO_ACTOR), text);
    assert.equal(calls.length, 0, 'Graph was never called');
  });

  function restrictedMessage() {
    message = {
      id: 'm1',
      attachments: [
        {
          id: 'att-secret',
          name: 'secret.docx',
          contentType: OOXML_DOCX,
          contentUrl: RESTRICTED_URL,
        },
      ],
    };
  }

  const downloads = () => calls.filter((u) => (u.split('?')[0] ?? u).endsWith('/content'));

  it('refuses a different-site attachment for a member when actor ACL is on, with no download', async () => {
    restrictedMessage();
    const handler = readAttachmentHandler({
      actor: MEMBER,
      acl: { enabled: true, adminObjectIds: [], adminTeamIds: [] },
    });
    const res = await handler({
      team_id: TEAM,
      channel_id: CHANNEL,
      message_id: 'm1',
      name: 'secret.docx',
    });
    const text = res.content?.[0]?.text ?? '';
    assert.equal(res.isError, true, text);
    assert.match(text, new RegExp(OUTSIDE_CHANNEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(text.includes(RESTRICTED_SENTENCE), false, 'restricted text was not returned');
    assert.equal(downloads().length, 0, 'no /content request was made');
  });

  it('refuses a different-site attachment when actor ACL is off, with no download', async () => {
    restrictedMessage();
    const handler = readAttachmentHandler({
      actor: 'user-att',
      acl: { enabled: false, adminObjectIds: [], adminTeamIds: [] },
    });
    const res = await handler({
      team_id: TEAM,
      channel_id: CHANNEL,
      message_id: 'm1',
      name: 'secret.docx',
    });
    const text = res.content?.[0]?.text ?? '';
    assert.equal(res.isError, true, text);
    assert.match(text, new RegExp(OUTSIDE_CHANNEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(text.includes(RESTRICTED_SENTENCE), false, 'restricted text was not returned');
    assert.equal(downloads().length, 0, 'no /content request was made');
  });

  it('lets an ACL admin read a foreign-site attachment', async () => {
    restrictedMessage();
    const handler = readAttachmentHandler({
      actor: ADMIN,
      acl: { enabled: true, adminObjectIds: [ADMIN], adminTeamIds: [] },
    });
    const res = await handler({
      team_id: TEAM,
      channel_id: CHANNEL,
      message_id: 'm1',
      name: 'secret.docx',
    });
    const text = res.content?.[0]?.text ?? '';
    assert.notEqual(res.isError, true, text);
    assert.ok(text.includes(RESTRICTED_SENTENCE), 'the documented admin exception still reads');
    assert.ok(downloads().length >= 1, 'the admin download was made');
  });

  it('refuses a foreign host before any Graph call', () => {
    assert.throws(
      () => sharePointUrlParts(FOREIGN_HOST_URL),
      /not a file stored in this tenant's SharePoint/,
    );
  });

  it('refuses a SharePoint host that is not the team site host', () => {
    assert.throws(
      () =>
        sharePointUrlParts(
          'https://other.sharepoint.com/sites/Corp/Shared%20Documents/General/memo.docx',
          'contoso.sharepoint.com',
        ),
      new RegExp(OUTSIDE_CHANNEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
  });

  it('refuses a foreign-host attachment on the tool with no download', async () => {
    message = {
      id: 'm1',
      attachments: [
        {
          id: 'att-foreign',
          name: 'secret.docx',
          contentType: OOXML_DOCX,
          contentUrl: FOREIGN_HOST_URL,
        },
      ],
    };
    const handler = readAttachmentHandler({
      actor: 'user-att',
      acl: { enabled: false, adminObjectIds: [], adminTeamIds: [] },
    });
    const res = await handler({
      team_id: TEAM,
      channel_id: CHANNEL,
      message_id: 'm1',
      name: 'secret.docx',
    });
    const text = res.content?.[0]?.text ?? '';
    assert.equal(res.isError, true, text);
    assert.equal(downloads().length, 0, 'no /content request was made');
    assert.equal(
      calls.some((u) => u.includes('/sites/') || u.includes('/drives/')),
      false,
      'no site or drive resolution ran',
    );
  });
});
