/**
 * Channel replies: teams_get_message and teams_read_attachment address a reply
 * under its root with root_message_id. The fixture has a root R with its own
 * root.docx and two replies P1 and P2 under it that both carry report.docx with
 * different text; a second root R2 has no such replies. A reply id sent as a
 * root id answers 404, as Graph does.
 *  1. a reply is fetched from /messages/R/replies/P1 and returned;
 *  2. each reply read returns that reply's document, never the sibling's;
 *  3. a wrong parent (Graph 404, or a reply whose replyToId is another root)
 *     is refused with no /content download;
 *  4. root_message_id equal to message_id, or holding '/' or '..', is refused
 *     before any Graph call;
 *  5. root-only reads are unchanged;
 *  6. no Microsoft user on the turn: NO_ACTOR, zero Graph calls.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../../../sharepoint/src/archive.js';
import { NO_ACTOR } from '../actor-access.js';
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
const OOXML_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const LIBRARY = 'https://contoso.sharepoint.com/sites/Corp/Shared%20Documents';

const ROOT_TEXT = 'Root sentence gamma-2768-root';
const P1_TEXT = 'Reply one sentence alpha-2768-p1';
const P2_TEXT = 'Reply two sentence beta-2768-p2';

/** Drive item id → file, keyed by the library path the attachment URL points at. */
const FILES: Record<string, { itemId: string; name: string; bytes: Buffer }> = {
  'General/root.docx': { itemId: 'item-root', name: 'root.docx', bytes: docx([ROOT_TEXT]) },
  'General/p1/report.docx': { itemId: 'item-p1', name: 'report.docx', bytes: docx([P1_TEXT]) },
  'General/p2/report.docx': { itemId: 'item-p2', name: 'report.docx', bytes: docx([P2_TEXT]) },
};

function attachment(path: string, name: string) {
  return { id: `att-${path}`, name, contentType: OOXML_DOCX, contentUrl: `${LIBRARY}/${path}` };
}

const ROOT = {
  id: 'R',
  replyToId: null,
  attachments: [attachment('General/root.docx', 'root.docx')],
};
const REPLIES: Record<string, unknown> = {
  'R/P1': {
    id: 'P1',
    replyToId: 'R',
    attachments: [attachment('General/p1/report.docx', 'report.docx')],
  },
  'R/P2': {
    id: 'P2',
    replyToId: 'R',
    attachments: [attachment('General/p2/report.docx', 'report.docx')],
  },
  // Graph answering for root R3 with a reply that names another root as its parent.
  'R3/P1': {
    id: 'P1',
    replyToId: 'R',
    attachments: [attachment('General/p1/report.docx', 'report.docx')],
  },
  // Graph answering with a different reply than the one addressed.
  'R/P9': {
    id: 'P2',
    replyToId: 'R',
    attachments: [attachment('General/p2/report.docx', 'report.docx')],
  },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const notFound = () => json({ error: { code: 'NotFound', message: 'not found' } }, 404);

describe('channel reply lookup with root_message_id', () => {
  const calls: string[] = [];
  const ACTOR: TurnActor = {
    actor: 'user-reply',
    acl: { enabled: false, adminObjectIds: [], adminTeamIds: [] },
  };

  const pathOf = (u: string) => u.split('?')[0] ?? u;
  const downloads = () => calls.filter((u) => pathOf(u).endsWith('/content'));
  const messageCalls = () => calls.filter((u) => u.includes('/messages/'));

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      calls.push(url);
      if (url.includes('login.microsoftonline.com')) {
        return json({
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }
      const path = pathOf(url);
      const content = /\/items\/([^/]+)\/content$/.exec(path);
      if (content) {
        const file = Object.values(FILES).find((f) => f.itemId === content[1]);
        if (!file) return notFound();
        return new Response(new Uint8Array(file.bytes), {
          status: 200,
          headers: { 'content-type': OOXML_DOCX },
        });
      }
      const reply = /\/messages\/([^/]+)\/replies\/([^/]+)$/.exec(path);
      if (reply) {
        const found = REPLIES[`${reply[1]}/${reply[2]}`];
        return found ? json(found) : notFound();
      }
      const root = /\/messages\/([^/]+)$/.exec(path);
      if (root) return root[1] === 'R' ? json(ROOT) : notFound();
      if (url.includes('/filesFolder')) {
        return json({
          id: 'folder-channel',
          webUrl: 'https://contoso.sharepoint.com/sites/Corp/Shared Documents/General',
          parentReference: { driveId: 'drive-docx', id: 'root-docx' },
        });
      }
      if (/\/sites\/[^/]+:\//.test(url)) return json({ id: 'site-docx' });
      if (url.includes('/sites/') && url.includes('/drives')) {
        return json({
          value: [
            {
              id: 'drive-docx',
              webUrl: 'https://contoso.sharepoint.com/sites/Corp/Shared Documents',
            },
          ],
        });
      }
      const item = /\/drives\/[^/]+\/root:\/(.+)$/.exec(path);
      if (item) {
        const file = FILES[decodeURIComponent(item[1] ?? '')];
        if (!file) return notFound();
        return json({
          id: file.itemId,
          name: file.name,
          size: file.bytes.length,
          file: {},
          parentReference: { driveId: 'drive-docx', id: 'folder-channel' },
        });
      }
      if (/\/items\/[^/]+$/.test(path) && !path.endsWith('/content')) {
        return json({
          id: path.split('/').pop(),
          parentReference: { driveId: 'drive-docx', id: 'folder-channel' },
        });
      }
      return json({});
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  function tool(name: 'teams_get_message' | 'teams_read_attachment', turn?: TurnActor) {
    const env = {
      MSFT__ALPHA__TENANT_ID: 'tid-reply',
      MSFT__ALPHA__CLIENT_ID: 'cid-reply',
      MSFT__ALPHA__CLIENT_SECRET: 'sec-reply-never-sent-to-graph',
    };
    const mcp = buildMcpServer(
      'alpha',
      new TenantResolver(new EnvCredSource(env)),
      loadTeamsPolicy({}),
      new DailyQuotaTracker(),
      turn,
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    ) as any;
    return mcp._registeredTools[name].handler;
  }

  const textOf = (res: { content?: Array<{ text?: string }> }) => res.content?.[0]?.text ?? '';
  const base = { team_id: TEAM, channel_id: CHANNEL };

  it('teams_get_message fetches a reply under its root', async () => {
    const res = await tool(
      'teams_get_message',
      ACTOR,
    )({
      ...base,
      message_id: 'P1',
      root_message_id: 'R',
    });
    const text = textOf(res);
    assert.notEqual(res.isError, true, text);
    assert.match(text, /"id": "P1"/);
    assert.match(text, /"replyToId": "R"/);
    assert.equal(text.includes('root.docx'), false, 'the root message was not returned');
    const msgs = messageCalls();
    assert.equal(msgs.length, 1, msgs.join(' '));
    assert.ok(
      pathOf(msgs[0] ?? '').endsWith(
        `/teams/${TEAM}/channels/${encodeURIComponent(CHANNEL)}/messages/R/replies/P1`,
      ),
      msgs[0],
    );
  });

  it('teams_get_message with a reply id and no root_message_id still fails as a root lookup', async () => {
    const res = await tool('teams_get_message', ACTOR)({ ...base, message_id: 'P1' });
    assert.equal(res.isError, true);
    const msgs = messageCalls();
    assert.equal(msgs.length, 1, 'one root lookup, no parent discovery');
    assert.ok(pathOf(msgs[0] ?? '').endsWith('/messages/P1'), msgs[0]);
  });

  it("reads each reply's own attachment when two replies carry the same file name", async () => {
    const handler = tool('teams_read_attachment', ACTOR);

    const one = await handler({ ...base, message_id: 'P1', root_message_id: 'R', index: 1 });
    const oneText = textOf(one);
    assert.notEqual(one.isError, true, oneText);
    assert.ok(oneText.includes(P1_TEXT), 'reply one text came back');
    assert.equal(oneText.includes(P2_TEXT), false, 'the sibling reply file was not returned');
    assert.equal(oneText.includes(ROOT_TEXT), false, 'the root file was not returned');
    assert.deepEqual(
      downloads().map((u) => /\/items\/([^/]+)\/content/.exec(u)?.[1]),
      ['item-p1'],
    );

    calls.length = 0;
    const two = await handler({
      ...base,
      message_id: 'P2',
      root_message_id: 'R',
      name: 'report.docx',
    });
    const twoText = textOf(two);
    assert.notEqual(two.isError, true, twoText);
    assert.ok(twoText.includes(P2_TEXT), 'reply two text came back');
    assert.equal(twoText.includes(P1_TEXT), false, 'the sibling reply file was not returned');
    assert.equal(twoText.includes(ROOT_TEXT), false, 'the root file was not returned');
    assert.deepEqual(
      downloads().map((u) => /\/items\/([^/]+)\/content/.exec(u)?.[1]),
      ['item-p2'],
    );
    for (const u of downloads()) assert.ok(u.startsWith('https://graph.microsoft.com/'), u);
  });

  it('refuses a wrong parent that Graph answers 404 for, with no download or fallback', async () => {
    for (const name of ['teams_read_attachment', 'teams_get_message'] as const) {
      calls.length = 0;
      const res = await tool(
        name,
        ACTOR,
      )({
        ...base,
        message_id: 'P1',
        root_message_id: 'R2',
        index: 1,
      });
      const text = textOf(res);
      assert.equal(res.isError, true, name);
      assert.equal(text.includes(P1_TEXT), false);
      assert.equal(text.includes('report.docx'), false);
      assert.equal(downloads().length, 0, 'no /content download was requested');
      const msgs = messageCalls();
      assert.equal(msgs.length, 1, 'no second lookup under another root or as a root');
      assert.ok(pathOf(msgs[0] ?? '').endsWith('/messages/R2/replies/P1'), msgs[0]);
      assert.equal(
        calls.some((u) => u.includes('/sites/') || u.includes('/drives/')),
        false,
        'SharePoint was never resolved',
      );
    }
  });

  it('refuses a returned reply whose parent or id does not match, and returns nothing from it', async () => {
    const cases = [
      { message_id: 'P1', root_message_id: 'R3' }, // replyToId is R, not R3
      { message_id: 'P9', root_message_id: 'R' }, // Graph returned P2, not P9
    ];
    for (const ids of cases) {
      for (const name of ['teams_read_attachment', 'teams_get_message'] as const) {
        calls.length = 0;
        const res = await tool(name, ACTOR)({ ...base, ...ids, index: 1 });
        const text = textOf(res);
        assert.equal(res.isError, true, `${name} ${JSON.stringify(ids)}`);
        assert.match(text, /reply does not belong to root_message_id/);
        assert.equal(text.includes(P1_TEXT), false);
        assert.equal(text.includes(P2_TEXT), false);
        assert.equal(text.includes('report.docx'), false, 'no field of the message leaked');
        assert.equal(downloads().length, 0, 'no /content download was requested');
        assert.equal(messageCalls().length, 1, 'no second lookup');
      }
    }
  });

  it('refuses root_message_id equal to message_id or holding path characters before any Graph call', async () => {
    const bad = [
      {
        message_id: 'R',
        root_message_id: 'R',
        error: /root_message_id must be the parent root id/,
      },
      {
        message_id: 'P1',
        root_message_id: 'R/replies/P2',
        error: /rootMessageId contains invalid characters/,
      },
      {
        message_id: 'P1',
        root_message_id: '..',
        error: /rootMessageId contains invalid characters/,
      },
    ];
    for (const { error, ...ids } of bad) {
      for (const name of ['teams_read_attachment', 'teams_get_message'] as const) {
        calls.length = 0;
        const res = await tool(name, ACTOR)({ ...base, ...ids, index: 1 });
        assert.equal(res.isError, true, `${name} ${JSON.stringify(ids)}`);
        assert.match(textOf(res), error);
        assert.equal(
          calls.filter((u) => u.includes('graph.microsoft.com')).length,
          0,
          'Graph was never called',
        );
      }
    }
  });

  it('keeps root-only reads unchanged', async () => {
    const got = await tool('teams_get_message', ACTOR)({ ...base, message_id: 'R' });
    assert.notEqual(got.isError, true, textOf(got));
    assert.match(textOf(got), /"id": "R"/);
    let msgs = messageCalls();
    assert.equal(msgs.length, 1);
    assert.ok(
      pathOf(msgs[0] ?? '').endsWith(
        `/teams/${TEAM}/channels/${encodeURIComponent(CHANNEL)}/messages/R`,
      ),
      msgs[0],
    );

    calls.length = 0;
    const read = await tool(
      'teams_read_attachment',
      ACTOR,
    )({
      ...base,
      message_id: 'R',
      name: 'root.docx',
    });
    const text = textOf(read);
    assert.notEqual(read.isError, true, text);
    assert.ok(text.includes(ROOT_TEXT), 'the root file came back');
    assert.equal(text.includes(P1_TEXT) || text.includes(P2_TEXT), false);
    msgs = messageCalls();
    assert.equal(msgs.length, 1);
    assert.ok(pathOf(msgs[0] ?? '').endsWith('/messages/R'), msgs[0]);

    // An empty root_message_id is the same root-only request.
    calls.length = 0;
    const empty = await tool(
      'teams_read_attachment',
      ACTOR,
    )({
      ...base,
      message_id: 'R',
      root_message_id: '',
      name: 'root.docx',
    });
    assert.ok(textOf(empty).includes(ROOT_TEXT));
    assert.ok(pathOf(messageCalls()[0] ?? '').endsWith('/messages/R'));
  });

  it('refuses a reply read without a Microsoft user on the turn before Graph is called', async () => {
    const turns: Array<TurnActor | undefined> = [
      undefined,
      { actor: null, acl: { enabled: true, adminObjectIds: [], adminTeamIds: [] } },
    ];
    for (const turn of turns) {
      calls.length = 0;
      const res = await tool(
        'teams_read_attachment',
        turn,
      )({
        ...base,
        message_id: 'P1',
        root_message_id: 'R',
        index: 1,
      });
      assert.equal(res.isError, true);
      assert.ok(textOf(res).includes(NO_ACTOR), textOf(res));
      assert.equal(calls.length, 0, 'Graph was never called');
    }
  });
});
