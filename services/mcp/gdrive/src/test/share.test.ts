/**
 * Optional default domain share after gdrive_create_doc, gdrive_sheet_create and gdrive_create_folder.
 * Unset is a no-op (no permissions.create). A failed share is a warning and the file is still returned.
 * Invalid tenant domain/role is NotConfiguredError before any Google call. Each tenant's domain is its own.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { SHARE_DENIED_HINT } from '../drive.js';
import { createApp } from '../server.js';
import { FakeGoogle, FOLDER, GDOC, GSHEET } from './fake-google.js';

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

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
type ToolResult = { text: string; isError: boolean; json: any };

function permissions(fake: FakeGoogle) {
  return fake.seen.filter((s) => s.path.includes('/permissions'));
}

describe('default domain share', () => {
  const fake = new FakeGoogle();
  const logs: string[] = [];
  const origLog = console.log;
  let srv: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let port = 0;
  const env = {
    GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
    GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
    GDRIVE__BETA__DWD_GSA_EMAIL: BETA_SA,
    GDRIVE__BETA__DWD_SUBJECT: 'docs@beta.example.test',
    GDRIVE__BETA__FOLDER_ALLOWLIST: 'fld-beta-root',
    // Sharing is internal-only: the default domain must be one of these.
    GDRIVE_TENANT_POLICY__ALPHA: JSON.stringify({ internalDomains: ['example.com'] }),
    GDRIVE_TENANT_POLICY__BETA: JSON.stringify({ internalDomains: ['beta.example.test'] }),
  } as NodeJS.ProcessEnv;

  async function call(
    p: number,
    slug: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult> {
    const res = await fetch(`http://127.0.0.1:${p}/mcp`, {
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

  function mutationLines() {
    return logs.flatMap((line) => {
      const start = line.indexOf('{');
      if (start < 0) return [];
      try {
        const parsed = JSON.parse(line.slice(start));
        return parsed?.type === 'mcp.mutation' ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }

  function clearShare() {
    for (const slug of ['ALPHA', 'BETA']) {
      delete env[`GDRIVE__${slug}__DEFAULT_SHARE_DOMAIN`];
      delete env[`GDRIVE__${slug}__DEFAULT_SHARE_ROLE`];
    }
  }

  before(async () => {
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
      origLog.apply(console, args as []);
    };
    await fake.start();
    fake.registerKey(ALPHA_SA, PUB);
    Object.assign(env, fake.env());
    const { app } = createApp(env);
    srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    port = (srv.address() as AddressInfo).port;
  });
  after(() => {
    console.log = origLog;
    srv.close();
    fake.stop();
  });
  beforeEach(() => {
    logs.length = 0;
    fake.seen.length = 0;
    fake.permissionStatus = 200;
    clearShare();
  });

  it('unset is a no-op: create returns no share and makes no permissions call', async () => {
    const r = await call(port, 'alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Unshared',
      text: 'Body',
      format: 'plain',
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.json.id, /^doc-new-/);
    assert.ok(r.json.webViewLink);
    assert.equal(r.json.share, undefined);
    assert.equal(permissions(fake).length, 0);
    const line = mutationLines().find((l) => l.tool === 'gdrive_create_doc');
    assert.equal(line.fileId, r.json.id);
    assert.equal(line.share, undefined);
    assert.equal(JSON.stringify(line).includes('PRIVATE'), false);
  });

  it('applies a domain permission on a new doc, sheet and folder, and not on append or comment', async () => {
    env.GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN = 'example.com';
    const status = await call(port, 'alpha', 'gdrive_status');
    assert.deepEqual(status.json.defaultShare, {
      type: 'domain',
      domain: 'example.com',
      role: 'writer',
    });
    assert.equal(fake.seen.length, 0, 'status makes no Google call');

    const doc = await call(port, 'alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Shared memo',
      text: 'Hello',
      format: 'plain',
    });
    assert.equal(doc.isError, false, doc.text);
    assert.equal(doc.json.mimeType, GDOC);
    assert.deepEqual(doc.json.share, {
      type: 'domain',
      domain: 'example.com',
      role: 'writer',
      status: 'applied',
    });
    const docPerms = permissions(fake);
    assert.equal(docPerms.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const perm = docPerms[0]!;
    assert.equal(perm.method, 'POST');
    assert.match(perm.path, new RegExp(`/drive/v3/files/${doc.json.id}/permissions\\?`));
    assert.match(perm.path, /supportsAllDrives=true/);
    assert.match(perm.path, /sendNotificationEmail=false/);
    assert.deepEqual(perm.body, {
      type: 'domain',
      role: 'writer',
      domain: 'example.com',
      allowFileDiscovery: false,
    });
    assert.equal(perm.identity?.iss, ALPHA_SA);
    assert.equal(perm.identity?.sub, undefined);
    const line = mutationLines().find((l) => l.tool === 'gdrive_create_doc');
    assert.deepEqual(line.share, {
      type: 'domain',
      domain: 'example.com',
      role: 'writer',
      status: 'applied',
    });
    assert.equal(JSON.stringify(line).includes('ya29.'), false);
    assert.equal(JSON.stringify(line).includes('PRIVATE'), false);

    fake.seen.length = 0;
    const sheet = await call(port, 'alpha', 'gdrive_sheet_create', {
      folderId: 'fld-alpha-sub',
      title: 'Shared sheet',
      sheets: [{ title: 'Open', header: ['A'] }],
    });
    assert.equal(sheet.isError, false, sheet.text);
    assert.equal(sheet.json.mimeType, GSHEET);
    assert.equal(sheet.json.share.status, 'applied');
    assert.equal(sheet.json.share.role, 'writer');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const sheetPerm = permissions(fake)[0]!;
    assert.match(sheetPerm.path, new RegExp(`/files/${sheet.json.id}/permissions`));
    assert.equal(sheetPerm.body.domain, 'example.com');

    fake.seen.length = 0;
    env.GDRIVE__ALPHA__DEFAULT_SHARE_ROLE = 'commenter';
    const folder = await call(port, 'alpha', 'gdrive_create_folder', {
      parentId: 'fld-alpha-root',
      name: 'Shared project',
    });
    assert.equal(folder.isError, false, folder.text);
    assert.equal(folder.json.mimeType, FOLDER);
    assert.deepEqual(folder.json.share, {
      type: 'domain',
      domain: 'example.com',
      role: 'commenter',
      status: 'applied',
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(permissions(fake)[0]!.body.role, 'commenter');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(permissions(fake)[0]!.path, new RegExp(`/files/${folder.json.id}/permissions`));

    fake.seen.length = 0;
    const append = await call(port, 'alpha', 'gdrive_append_doc', {
      docId: doc.json.id,
      text: 'More',
      format: 'plain',
    });
    assert.equal(append.isError, false, append.text);
    assert.equal(append.json.share, undefined);
    const comment = await call(port, 'alpha', 'gdrive_comment', {
      fileId: doc.json.id,
      content: 'Note',
    });
    assert.equal(comment.isError, false, comment.text);
    assert.equal(permissions(fake).length, 0, 'append and comment do not share');
  });

  it('a 403 from permissions.create is a warning; the file id and link are still returned', async () => {
    env.GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN = 'example.com';
    fake.permissionStatus = 403;
    const r = await call(port, 'alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Members only',
      text: 'Body',
      format: 'plain',
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.json.id, /^doc-new-/);
    assert.ok(r.json.webViewLink);
    assert.equal(r.json.share.status, 'failed');
    assert.equal(r.json.share.domain, 'example.com');
    assert.equal(r.json.share.role, 'writer');
    assert.match(r.json.share.error, /HTTP 403/);
    assert.match(r.json.share.error, /driveMembersOnly/);
    assert.match(
      r.json.share.error,
      /Allow people who aren't shared drive members to access files/,
    );
    assert.match(r.json.warnings.join('\n'), /driveMembersOnly/);
    assert.match(r.json.warnings.join('\n'), /Sharing settings/);
    assert.match(r.text, /The file was still created/);
    assert.equal(/ya29\./.test(r.text), false, 'token in the Google body is scrubbed');
    assert.equal(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      fake.fixture.files.some((f: any) => f.id === r.json.id),
      true,
    );
    const line = mutationLines().find((l) => l.tool === 'gdrive_create_doc');
    assert.equal(line.share.status, 'failed');
    assert.equal(line.fileId, r.json.id);
    assert.match(line.share.error, /driveMembersOnly/);
    assert.equal(JSON.stringify(line).includes('ya29.'), false);
    assert.equal(JSON.stringify(line).includes('PRIVATE'), false);
    assert.ok(r.json.share.error.includes(SHARE_DENIED_HINT.slice(0, 40)));
  });

  it('a non-403 share failure is still only a warning, without the Shared Drive hint', async () => {
    env.GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN = 'example.com';
    fake.permissionStatus = 500;
    fake.permissionMessage = 'backend unavailable';
    try {
      const r = await call(port, 'alpha', 'gdrive_create_folder', {
        parentId: 'fld-alpha-root',
        name: 'Retry later',
      });
      assert.equal(r.isError, false, r.text);
      assert.equal(r.json.share.status, 'failed');
      assert.match(r.json.warnings.join('\n'), /HTTP 500/);
      assert.equal(r.json.warnings.join('\n').includes('driveMembersOnly'), false);
      assert.ok(r.json.id);
    } finally {
      fake.permissionMessage =
        'The user does not have permission to share the item because the shared drive restricts sharing. token=ya29.SECRET-TOKEN-should-not-leak';
    }
  });

  it('invalid domain or role fails the tenant closed before any Drive write', async () => {
    env.GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN = 'not a domain';
    const badDomain = await call(port, 'alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Nope',
    });
    assert.equal(badDomain.isError, true);
    assert.match(badDomain.text, /int--gdrive--alpha--DEFAULT_SHARE_DOMAIN/);
    assert.match(badDomain.text, /hostname/);
    assert.equal(
      fake.seen.some((s) => s.method === 'POST'),
      false,
      'no file is created',
    );
    assert.equal(mutationLines().length, 0);
    const status = await call(port, 'alpha', 'gdrive_status');
    assert.equal(status.json.configured, false);
    assert.match(status.json.reason, /DEFAULT_SHARE_DOMAIN/);

    fake.seen.length = 0;
    env.GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN = 'example.com';
    env.GDRIVE__ALPHA__DEFAULT_SHARE_ROLE = 'owner';
    const badRole = await call(port, 'alpha', 'gdrive_create_folder', {
      parentId: 'fld-alpha-root',
      name: 'Nope',
    });
    assert.equal(badRole.isError, true);
    assert.match(badRole.text, /int--gdrive--alpha--DEFAULT_SHARE_ROLE/);
    assert.match(badRole.text, /reader, commenter or writer/);
    assert.equal(
      fake.seen.some((s) => s.method === 'POST'),
      false,
    );
    assert.equal(fake.seen.length, 0, 'NotConfiguredError happens before any Google call');
  });

  it("tenant isolation: each create is shared with that tenant's domain by that tenant's identity", async () => {
    env.GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN = 'example.com';
    env.GDRIVE__ALPHA__DEFAULT_SHARE_ROLE = 'writer';
    env.GDRIVE__BETA__DEFAULT_SHARE_DOMAIN = 'beta.example.test';
    env.GDRIVE__BETA__DEFAULT_SHARE_ROLE = 'reader';
    const alpha = await call(port, 'alpha', 'gdrive_create_folder', {
      parentId: 'fld-alpha-root',
      name: 'Alpha only',
    });
    const beta = await call(port, 'beta', 'gdrive_create_folder', {
      parentId: 'fld-beta-root',
      name: 'Beta only',
    });
    assert.equal(alpha.isError, false, alpha.text);
    assert.equal(beta.isError, false, beta.text);
    assert.equal(alpha.json.share.domain, 'example.com');
    assert.equal(alpha.json.share.role, 'writer');
    assert.equal(beta.json.share.domain, 'beta.example.test');
    assert.equal(beta.json.share.role, 'reader');
    const perms = permissions(fake);
    assert.equal(perms.length, 2);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const alphaPerm = perms.find((p) => p.path.includes(alpha.json.id))!;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const betaPerm = perms.find((p) => p.path.includes(beta.json.id))!;
    assert.equal(alphaPerm.body.domain, 'example.com');
    assert.equal(alphaPerm.identity?.iss, ALPHA_SA);
    assert.equal(alphaPerm.identity?.sub, undefined);
    assert.equal(betaPerm.body.domain, 'beta.example.test');
    assert.deepEqual(betaPerm.identity, { iss: BETA_SA, sub: 'docs@beta.example.test' });
    assert.equal(alpha.text.includes('beta.example.test'), false);
    assert.equal(beta.text.includes('example.com'), false);
  });

  it("a domain outside the tenant's internal domains fails closed before any Drive write", async () => {
    env.GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN = 'other.example';
    const r = await call(port, 'alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'External',
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /internal domains/);
    assert.equal(
      fake.seen.some((s) => s.method === 'POST'),
      false,
    );
    assert.equal(mutationLines().length, 0);
  });

  it('a folder outside the allowlist is refused before any share call', async () => {
    env.GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN = 'example.com';
    const r = await call(port, 'alpha', 'gdrive_create_doc', {
      folderId: 'fld-elsewhere',
      title: 'Sneaky',
    });
    assert.equal(r.isError, true);
    assert.equal(permissions(fake).length, 0);
    assert.equal(
      fake.seen.some((s) => s.method === 'POST'),
      false,
    );
  });

  it('the writes kill switch runs before any share call', async () => {
    const { app } = createApp({
      ...env,
      ...fake.env(),
      GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: 'example.com',
      GDRIVE_WRITES_ENABLED: 'false',
    });
    const local = app.listen(0, '127.0.0.1');
    await new Promise((r) => local.once('listening', r));
    const p = (local.address() as AddressInfo).port;
    try {
      fake.seen.length = 0;
      const r = await call(p, 'alpha', 'gdrive_create_doc', {
        folderId: 'fld-alpha-sub',
        title: 'Blocked',
      });
      assert.equal(r.isError, true);
      assert.match(r.text, /GDRIVE_WRITES_ENABLED/);
      assert.equal(permissions(fake).length, 0);
      assert.equal(fake.seen.length, 0);
    } finally {
      local.close();
    }
  });

  it('server-wide env fallback applies only when the tenant domain is unset, and the tenant role does not inherit it', async () => {
    const { app } = createApp({
      ...fake.env(),
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE__BETA__DWD_GSA_EMAIL: BETA_SA,
      GDRIVE__BETA__DWD_SUBJECT: 'docs@beta.example.test',
      GDRIVE__BETA__FOLDER_ALLOWLIST: 'fld-beta-root',
      GDRIVE__BETA__DEFAULT_SHARE_DOMAIN: 'beta.example.test',
      GDRIVE_TENANT_POLICY__ALPHA: JSON.stringify({ internalDomains: ['example.com'] }),
      GDRIVE_TENANT_POLICY__BETA: JSON.stringify({ internalDomains: ['beta.example.test'] }),
      GDRIVE_DEFAULT_SHARE_DOMAIN: 'example.com',
      GDRIVE_DEFAULT_SHARE_ROLE: 'commenter',
    });
    const local = app.listen(0, '127.0.0.1');
    await new Promise((r) => local.once('listening', r));
    const p = (local.address() as AddressInfo).port;
    try {
      fake.seen.length = 0;
      const alpha = await call(p, 'alpha', 'gdrive_create_folder', {
        parentId: 'fld-alpha-root',
        name: 'Fallback',
      });
      assert.equal(alpha.isError, false, alpha.text);
      assert.deepEqual(alpha.json.share, {
        type: 'domain',
        domain: 'example.com',
        role: 'commenter',
        status: 'applied',
      });
      const beta = await call(p, 'beta', 'gdrive_create_folder', {
        parentId: 'fld-beta-root',
        name: 'Own domain',
      });
      assert.equal(beta.isError, false, beta.text);
      assert.deepEqual(
        beta.json.share,
        { type: 'domain', domain: 'beta.example.test', role: 'writer', status: 'applied' },
        'tenant domain uses writer, not the server role',
      );
    } finally {
      local.close();
    }
  });
});
