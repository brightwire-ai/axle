/**
 * Read-only historical version download and Word review preflight.
 * Synthetic OOXML fixtures only.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { ACL_OFF, parseActorAcl } from '../actor-acl.js';
import { crc32 } from '../archive.js';
import { clearTokenCache, downloadItemVersion, SafetyError } from '../graph.js';
import { hubAgentToolRefusal } from '../hub-agent.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, type TenantCreds, TenantResolver } from '../tenants.js';
import {
  DESKTOP_WORD_FALLBACK,
  inspectWordReviewPackage,
  reviewPinnedWordPair,
  sha256Hex,
} from '../word-review.js';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const creds: TenantCreds = {
  slug: 'example',
  tenantId: 'tenant',
  clientId: 'client',
  clientSecret: 'secret',
  federatedGsaEmail: '',
  siteAllowlist: [],
  anonymousLinksEnabled: false,
  actorAcl: ACL_OFF,
};

function buildZip(members: { name: string; data: string | Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const cens: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const raw = Buffer.isBuffer(m.data) ? m.data : Buffer.from(m.data, 'utf8');
    const body = deflateRawSync(raw);
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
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
    cen.writeUInt32LE(raw.length, 24);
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

function makeDocx(bodyInner: string, extra: { name: string; data: string }[] = []): Buffer {
  return buildZip([
    {
      name: '[Content_Types].xml',
      data:
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'word/document.xml',
      data:
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<w:document xmlns:w="${W_NS}"><w:body>${bodyInner}</w:body></w:document>`,
    },
    ...extra,
  ]);
}

const CLEAN = makeDocx('<w:p><w:r><w:t>Clean clause.</w:t></w:r></w:p>');
const MARKED = makeDocx(
  '<w:p><w:r><w:t>Keep </w:t></w:r>' +
    '<w:del w:id="1"><w:r><w:delText>old</w:delText></w:r></w:del>' +
    '<w:ins w:id="2"><w:r><w:t>new</w:t></w:r></w:ins>' +
    '<w:sdt><w:sdtPr><w:tag w:val="PartyName"/><w:text/></w:sdtPr>' +
    '<w:sdtContent><w:r><w:t>Party</w:t></w:r></w:sdtContent></w:sdt>' +
    '</w:p>',
);
const MACRO = makeDocx('<w:p><w:r><w:t>Macro</w:t></w:r></w:p>', [
  { name: 'word/vbaProject.bin', data: 'macro' },
]);

afterEach(() => {
  clearTokenCache();
});

describe('downloadItemVersion', () => {
  it('returns the pinned historical bytes and never restores', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('/oauth2/')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      calls.push(`${method} ${new URL(u).pathname}`);
      if (method === 'GET' && u.includes('/sites/')) {
        return new Response(
          JSON.stringify({ id: 'site', webUrl: 'https://contoso.sharepoint.com/sites/firm' }),
          {
            status: 200,
          },
        );
      }
      if (method === 'GET' && /\/items\/item$/.test(new URL(u).pathname)) {
        return new Response(
          JSON.stringify({ id: 'item', name: 'Memo.docx', size: CLEAN.length, file: {} }),
          {
            status: 200,
          },
        );
      }
      if (method === 'GET' && u.includes('/versions/2.0/content')) {
        return new Response(new Uint8Array(CLEAN), {
          status: 200,
          headers: { 'content-type': DOCX_MIME },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const got = await downloadItemVersion(creds, 'site', 'drive', 'item', '2.0', 1024 * 1024);
    assert.equal(Buffer.from(got.buffer).equals(CLEAN), true);
    assert.equal(
      calls.some((c) => c.includes('restoreVersion')),
      false,
    );
    assert.ok(calls.some((c) => c === 'GET /v1.0/drives/drive/items/item/versions/2.0/content'));
  });

  it('refuses a denied Graph read without returning bytes or a download URL', async () => {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/oauth2/')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      if ((init?.method ?? 'GET') === 'GET' && u.includes('/sites/')) {
        return new Response(
          JSON.stringify({ id: 'site', webUrl: 'https://contoso.sharepoint.com/sites/firm' }),
          {
            status: 200,
          },
        );
      }
      if ((init?.method ?? 'GET') === 'GET' && /\/items\/item$/.test(new URL(u).pathname)) {
        return new Response(JSON.stringify({ id: 'item', name: 'Memo.docx', size: 4, file: {} }), {
          status: 200,
        });
      }
      if (u.includes('/versions/')) {
        return new Response('https://contoso.sharepoint.com/download?tempauth=secret-token', {
          status: 403,
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    await assert.rejects(
      () => downloadItemVersion(creds, 'site', 'drive', 'item', '2.0', 1024),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.match(e.message, /HTTP 403/);
        assert.doesNotMatch(e.message, /tempauth|secret-token|download\?/);
        return true;
      },
    );
  });

  it('refuses a version id that could change the Graph path', async () => {
    await assert.rejects(
      () => downloadItemVersion(creds, 'site', 'drive', 'item', '../root', 1024),
      SafetyError,
    );
  });
});

describe('Word review preflight', () => {
  it('reports revisions and tagged anchors on a marked fixture', async () => {
    const report = await reviewPinnedWordPair(MARKED, CLEAN);
    assert.equal(report.status, 'ok');
    assert.equal(report.desktopFallback, null);
    assert.equal(report.current.revisions.insertions, 1);
    assert.equal(report.current.revisions.deletions, 1);
    assert.deepEqual(
      report.current.editableAnchors.map((a) => a.tag),
      ['PartyName'],
    );
    assert.equal(report.pinned.revisions.insertions, 0);
    assert.equal(report.pinned.sha256, sha256Hex(CLEAN));
  });

  it('reports unsupported macros and a desktop Word fallback', async () => {
    const side = await inspectWordReviewPackage(MACRO);
    assert.equal(side.status, 'unsupported');
    assert.ok(side.reasons.includes('macros'));
    const report = await reviewPinnedWordPair(MACRO, CLEAN);
    assert.equal(report.status, 'unsupported');
    assert.equal(report.desktopFallback, DESKTOP_WORD_FALLBACK);
  });
});

describe('sharepoint_download_version and review MCP tools', () => {
  function setup(opts: { actor?: string | null; acl?: ReturnType<typeof parseActorAcl> } = {}) {
    const resolver = new TenantResolver(
      new EnvCredSource({
        MSFT__ALPHA__TENANT_ID: 't',
        MSFT__ALPHA__CLIENT_ID: 'c',
        MSFT__ALPHA__CLIENT_SECRET: 's',
      }),
    );
    const mcp = buildMcpServer(
      'alpha',
      {
        resolver,
        sitePolicy: loadSharePointSitePolicy({}),
        quotas: new DailyQuotaTracker(),
        maxDownloadBytes: 5 * 1024 * 1024,
        maxUploadBytes: 5 * 1024 * 1024,
      },
      { actor: opts.actor ?? null, acl: opts.acl ?? ACL_OFF },
      // biome-ignore lint/suspicious/noExplicitAny: server internal registration access in tests
    ) as any;
    return mcp;
  }

  function stubPair(opts: { denyVersion?: boolean } = {}) {
    const mutating: string[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? 'GET';
      if (u.href.includes('/oauth2/')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (method !== 'GET') mutating.push(`${method} ${u.pathname}`);
      if (method === 'GET' && u.pathname.includes('/sites/')) {
        return new Response(
          JSON.stringify({ id: 'site-1', webUrl: 'https://contoso.sharepoint.com/sites/Allowed' }),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.pathname.endsWith('/items/src-item')) {
        return new Response(
          JSON.stringify({
            id: 'src-item',
            name: 'Memo.docx',
            size: MARKED.length,
            file: { mimeType: DOCX_MIME },
          }),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.pathname.endsWith('/items/src-item/content')) {
        return new Response(new Uint8Array(MARKED), {
          status: 200,
          headers: { 'content-type': DOCX_MIME },
        });
      }
      if (method === 'GET' && u.pathname.endsWith('/versions/2.0/content')) {
        if (opts.denyVersion) {
          return new Response('denied https://contoso.sharepoint.com/?tempauth=abc', {
            status: 403,
          });
        }
        return new Response(new Uint8Array(CLEAN), {
          status: 200,
          headers: { 'content-type': DOCX_MIME },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;
    return mutating;
  }

  it('returns pinned bytes and the version hash', async () => {
    stubPair();
    const mcp = setup();
    const result = await mcp._registeredTools.sharepoint_download_version.handler(
      {
        site_id: 'site-1',
        drive_id: 'drive-1',
        item_id: 'src-item',
        version_id: '2.0',
      },
      {},
    );
    assert.equal(result.isError, undefined);
    const text = result.content[0].text as string;
    const digest = createHash('sha256').update(CLEAN).digest('hex');
    assert.match(text, new RegExp(`sha256=${digest}`));
    assert.match(text, /encoding=base64/);
    assert.equal(text.includes(CLEAN.toString('base64')), true);
    assert.doesNotMatch(text, /tempauth|https:\/\//);
  });

  it('refuses a denied version read', async () => {
    stubPair({ denyVersion: true });
    const mcp = setup();
    const result = await mcp._registeredTools.sharepoint_download_version.handler(
      {
        site_id: 'site-1',
        drive_id: 'drive-1',
        item_id: 'src-item',
        version_id: '2.0',
      },
      {},
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /HTTP 403/);
    assert.doesNotMatch(result.content[0].text, /tempauth|encoding=base64/);
  });

  it('refuses a stale expected hash', async () => {
    stubPair();
    const mcp = setup();
    const result = await mcp._registeredTools.sharepoint_download_version.handler(
      {
        site_id: 'site-1',
        drive_id: 'drive-1',
        item_id: 'src-item',
        version_id: '2.0',
        expected_sha256: '0'.repeat(64),
      },
      {},
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /stale/);
  });

  it('preflights the pinned pair without writing', async () => {
    const mutating = stubPair();
    const mcp = setup();
    const result = await mcp._registeredTools.sharepoint_word_review_preflight.handler(
      {
        site_id: 'site-1',
        drive_id: 'drive-1',
        item_id: 'src-item',
        version_id: '2.0',
      },
      {},
    );
    assert.equal(result.isError, undefined);
    const report = JSON.parse(result.content[0].text);
    assert.equal(report.status, 'ok');
    assert.equal(report.current.revisions.insertions, 1);
    assert.equal(report.pinned.sha256, sha256Hex(CLEAN));
    assert.deepEqual(mutating, []);
  });

  it('refuses review when membership checks are on and the turn has no Microsoft user', async () => {
    stubPair();
    const mcp = setup({
      actor: null,
      acl: parseActorAcl({ actorAcl: true, openSites: [] }),
    });
    const result = await mcp._registeredTools.sharepoint_download_version.handler(
      {
        site_id: 'site-1',
        drive_id: 'drive-1',
        item_id: 'src-item',
        version_id: '2.0',
      },
      {},
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /no Microsoft user|not a member|refusing/i);
  });
});

describe('hub agent cannot download historical versions', () => {
  it('refuses sharepoint_download_version before Graph', () => {
    const refusal = hubAgentToolRefusal(
      'sharepoint_download_version',
      { site_id: 's', drive_id: 'd', item_id: 'i' },
      'alpha',
      parseActorAcl({ actorAcl: false, hubAgent: true }),
    );
    assert.ok(refusal);
    assert.match(refusal ?? '', /not on the allowlist/);
  });
});
