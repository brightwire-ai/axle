// teamspackage.js + zip.js: settings validation, manifest rendering against the Microsoft v1.25 schema, the zip
// layout and determinism, the not-configured reasons, the version-bump guard, the audit record, and the route's
// tenant binding.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import Ajv from 'ajv-draft-04';
import addFormats from 'ajv-formats';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import {
  BUILT_EVENT,
  fleetPath,
  loadTemplate,
  renderManifest,
  TeamsPackage,
  validateSettings,
} from '../src/teamspackage.js';
import { buildZip } from '../src/zip.js';
import { FakeAudit } from './fakes.js';

const APP_ID = '5224ad8d-6377-46ef-8f19-641cb23c922a';
const SHA = 'a'.repeat(40);
const FLEET = `version: 2.0.0
name:
  short: Acme Agent
  full: Acme Agent
description:
  short: Acme's AI team, in Teams.
  full: Chat with Acme's AI agents in Teams.
accentColor: "#2E1A5C"
validDomains:
  - acme.example.com
`;

const schema = JSON.parse(
  readFileSync(new URL('./fixtures/teams-v1.25.schema.json', import.meta.url), 'utf8'),
);
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validate = ajv.compile(schema);

/** Read a zip written by buildZip: [{ name, data }], checking each CRC. */
function readZip(buf) {
  const out = [];
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const crc = buf.readUInt32LE(p + 14);
    const csize = buf.readUInt32LE(p + 18);
    const nlen = buf.readUInt16LE(p + 26);
    const xlen = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 30, p + 30 + nlen).toString('utf8');
    const start = p + 30 + nlen + xlen;
    const data = inflateRawSync(buf.subarray(start, start + csize));
    assert.equal(crc32(data) >>> 0, crc, `crc of ${name}`);
    out.push({ name, data });
    p = start + csize;
  }
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50, 'end of central directory');
  assert.equal(buf.readUInt16LE(buf.length - 12), out.length, 'central directory count');
  return out;
}

function fakes({ fleetText = FLEET, appId = APP_ID } = {}) {
  const calls = [];
  const github = {
    // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
    headSha: async (repo, branch) => (calls.push(['headSha', repo, branch]), SHA),
    getFile: async (repo, path, ref) =>
      (
        // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
        calls.push(['getFile', repo, path, ref]),
        fleetText === null ? null : { text: fleetText, sha: 'blob' }
      ),
  };
  // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
  const gcp = { accessSecretValue: async (name) => (calls.push(['secret', name]), appId) };
  const audit = new FakeAudit();
  const tp = new TeamsPackage({ github, gcp, audit, fleet: { repo: 'org/fleet', base: 'main' } });
  return { tp, audit, calls };
}

test('the template is manifest 1.25 with tier1 and placeholder ids', () => {
  const { manifest, icons } = loadTemplate();
  assert.equal(manifest.manifestVersion, '1.25');
  assert.equal(manifest.supportsChannelFeatures, 'tier1');
  assert.equal(manifest.supportedChannelTypes, undefined);
  assert.equal(manifest.id, 'BOT_APP_ID');
  assert.ok(
    manifest.authorization.permissions.resourceSpecific.some(
      (p) => p.name === 'ChannelMember.Read.Group',
    ),
  );
  assert.ok(icons['color.png'].length > 100 && icons['outline.png'].length > 100);
});

test('the template icons are the Brightwire bulb at the Teams sizes (color 192x192, outline 32x32 with alpha)', () => {
  const { icons } = loadTemplate();
  // PNG IHDR: width and height at bytes 16-23, colour type at byte 25 (6 = RGBA).
  const ihdr = (b) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20), type: b[25] });
  assert.deepEqual(ihdr(icons['color.png']).w, 192);
  assert.deepEqual(ihdr(icons['color.png']).h, 192);
  assert.deepEqual(ihdr(icons['outline.png']), { w: 32, h: 32, type: 6 });
  // The grey 591-byte placeholder must not come back.
  assert.ok(
    icons['color.png'].length > 5000,
    'color.png is the Brightwire bulb, not the placeholder square',
  );
});

test('validateSettings normalises a good file and lists every problem in a bad one', () => {
  const s = validateSettings({
    version: '2.0.0',
    name: { short: 'A' },
    description: { short: 'x', full: 'y' },
  });
  assert.equal(s.nameFull, 'A');
  assert.equal(s.accentColor, '');
  assert.deepEqual(s.validDomains, []);
  try {
    validateSettings({
      version: '2.0',
      name: { short: 'x'.repeat(31) },
      description: { short: '' },
      accentColor: 'navy',
      icons: 'custom',
      validDomains: ['bad domain'],
    });
    assert.fail('expected 422');
  } catch (e) {
    assert.equal(e.status, 422);
    assert.equal(e.message, 'invalid_manifest');
    for (const needle of [
      'version',
      'name.short',
      'description.short',
      'description.full',
      'accentColor',
      'icons',
      'validDomains',
    ]) {
      assert.ok(
        e.details.errors.some((m) => m.startsWith(needle)),
        needle,
      );
    }
  }
});

test('renderManifest fills every id from the app id and validates against the v1.25 schema', () => {
  const { manifest: tpl } = loadTemplate();
  const m = renderManifest(
    tpl,
    validateSettings({
      version: '2.0.0',
      name: { short: 'Acme Agent' },
      description: { short: 's', full: 'f' },
      accentColor: '#2E1A5C',
      validDomains: ['acme.example.com'],
    }),
    APP_ID,
  );
  assert.equal(m.id, APP_ID);
  assert.deepEqual(
    m.bots.map((b) => b.botId),
    [APP_ID],
  );
  assert.deepEqual(m.webApplicationInfo, { id: APP_ID, resource: `api://botid-${APP_ID}` });
  assert.equal(m.version, '2.0.0');
  assert.equal(m.accentColor, '#2E1A5C');
  assert.ok(m.validDomains.includes('acme.example.com'));
  assert.ok(validate(m), JSON.stringify(validate.errors));
  assert.equal(tpl.id, 'BOT_APP_ID', 'template not mutated');
  assert.throws(
    () =>
      renderManifest(
        tpl,
        validateSettings({
          version: '2.0.0',
          name: { short: 'a' },
          description: { short: 's', full: 'f' },
        }),
        'not-a-guid',
      ),
    (e) => e.status === 422,
  );
  // An org catalog app that predates Axle keeps its own id; the bot id stays the secret's.
  const CATALOG = '00000000-0000-0000-0000-000000000004';
  const legacy = renderManifest(
    tpl,
    validateSettings({
      version: '2.0.0',
      appId: CATALOG,
      name: { short: 'a' },
      description: { short: 's', full: 'f' },
    }),
    APP_ID,
  );
  assert.equal(legacy.id, CATALOG);
  assert.deepEqual(
    legacy.bots.map((b) => b.botId),
    [APP_ID],
  );
  assert.equal(legacy.webApplicationInfo.id, APP_ID);
  assert.ok(validate(legacy), JSON.stringify(validate.errors));
  assert.throws(
    () =>
      validateSettings({
        version: '2.0.0',
        appId: 'x',
        name: { short: 'a' },
        description: { short: 's', full: 'f' },
      }),
    (e) => e.details.errors.some((m) => m.startsWith('appId')),
  );
});

test('a 30/100/80/4000-character edge case still validates against the schema', () => {
  const { manifest: tpl } = loadTemplate();
  const m = renderManifest(
    tpl,
    validateSettings({
      version: '10.20.30',
      name: { short: 'n'.repeat(30), full: 'f'.repeat(100) },
      description: { short: 's'.repeat(80), full: 'd'.repeat(4000) },
    }),
    APP_ID,
  );
  assert.ok(validate(m), JSON.stringify(validate.errors));
});

test('buildZip is deterministic and readable', () => {
  const entries = [
    { name: 'a.txt', data: Buffer.from('hello') },
    { name: 'b.bin', data: Buffer.alloc(1000, 7) },
  ];
  const z1 = buildZip(entries);
  assert.deepEqual(z1, buildZip(entries));
  assert.deepEqual(
    readZip(z1).map((e) => [e.name, e.data.length]),
    [
      ['a.txt', 5],
      ['b.bin', 1000],
    ],
  );
});

test('build: three root files, schema-valid manifest, stable sha256, audited with onBehalfOf', async () => {
  const { tp, audit, calls } = fakes();
  const out = await tp.build('acme', { actor: 'tenant:acme', onBehalfOf: 'admin@acme.example' });
  assert.equal(out.configured, true);
  assert.equal(out.version, '2.0.0');
  assert.equal(out.filename, 'acme-teams-2.0.0.zip');
  assert.equal(out.sourceSha, SHA);
  assert.equal(out.appId, APP_ID);
  assert.equal(out.botId, APP_ID);
  assert.equal(out.appName, 'Acme Agent');
  assert.deepEqual(
    calls[1],
    ['getFile', 'org/fleet', fleetPath('acme'), SHA],
    'fleet file read at the head commit',
  );
  assert.deepEqual(calls[2], ['secret', 'tenant--acme--TENANT_MSTEAMS_APP_ID']);
  const zip = Buffer.from(out.zipBase64, 'base64');
  assert.equal(zip.length, out.size);
  const files = readZip(zip);
  assert.deepEqual(
    files.map((f) => f.name),
    ['manifest.json', 'color.png', 'outline.png'],
  );
  const manifest = JSON.parse(files[0].data.toString('utf8'));
  assert.ok(validate(manifest), JSON.stringify(validate.errors));
  assert.equal(manifest.supportsChannelFeatures, 'tier1');
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].event, BUILT_EVENT);
  assert.deepEqual(audit.events[0].data, {
    version: '2.0.0',
    sourceSha: SHA,
    sha256: out.sha256,
    size: out.size,
    onBehalfOf: 'admin@acme.example',
  });

  const again = await tp.build('acme', { meta: true });
  assert.equal(again.sha256, out.sha256, 'same inputs, same bytes');
  assert.equal(again.zipBase64, undefined);
  assert.equal(audit.events.length, 1, 'meta writes no audit record');
});

test('build: not configured without the fleet file or the app id', async () => {
  assert.deepEqual(await fakes({ fleetText: null }).tp.build('acme'), {
    configured: false,
    reason: 'no_fleet_file',
  });
  assert.deepEqual(await fakes({ appId: null }).tp.build('acme'), {
    configured: false,
    reason: 'no_app_id',
  });
  assert.deepEqual(await fakes({ appId: '  ' }).tp.build('acme'), {
    configured: false,
    reason: 'no_app_id',
  });
});

test('build: changed bytes under an already-built version answer 409; a bumped version builds', async () => {
  const { tp, audit } = fakes();
  await tp.build('acme', { actor: 'a' });
  await audit.append({
    slug: 'acme',
    event: BUILT_EVENT,
    actor: 'a',
    data: { version: '2.0.0', sha256: 'f'.repeat(64) },
  });
  await assert.rejects(
    tp.build('acme', { meta: true }),
    (e) =>
      e.status === 409 && e.message === 'version_bump_required' && e.details.version === '2.0.0',
  );
  tp.github.getFile = async () => ({ text: FLEET.replace('2.0.0', '2.0.1'), sha: 'blob' });
  assert.equal((await tp.build('acme', { meta: true })).version, '2.0.1');
});

test('build: a bad fleet file answers 422 with its errors', async () => {
  const { tp } = fakes({ fleetText: 'version: two\nname:\n  short: x\n' });
  await assert.rejects(tp.build('acme'), (e) => e.status === 422 && e.details.errors.length >= 2);
});

test('route: tenant binding, meta flag, on-behalf-of header, 503 when not configured', async () => {
  const acme = mintTenantToken('acme');
  const other = mintTenantToken('other');
  const lookupTenantToken = async (h) =>
    h === acme.hash
      ? { id: 't1', slug: 'acme' }
      : h === other.hash
        ? { id: 't2', slug: 'other' }
        : null;
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const serve = async (teamspackage) => {
    const router = buildRouter({
      tenants,
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit: new FakeAudit(),
      breakglass: {},
      teamspackage,
    });
    const server = createServer(
      createHandler({
        router,
        authenticator: createAuthenticator({ hubToken: 'H'.repeat(48), lookupTenantToken }),
        readiness: async () => true,
      }),
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  };
  const { tp, audit } = fakes();
  const { server, base } = await serve(tp);
  try {
    const get = (path, tok, headers = {}) =>
      fetch(base + path, { headers: { authorization: `Bearer ${tok.token}`, ...headers } });
    let res = await get('/api/tenants/acme/teams/package?meta=1', acme);
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.configured, true);
    assert.equal(body.zipBase64, undefined);
    res = await get('/api/tenants/acme/teams/package', acme, {
      'x-axle-on-behalf-of': 'admin@acme.example',
    });
    body = await res.json();
    assert.ok(body.zipBase64.length > 100);
    assert.equal(audit.events.at(-1).actor, 'tenant:acme');
    assert.equal(audit.events.at(-1).data.onBehalfOf, 'admin@acme.example');
    res = await get('/api/tenants/acme/teams/package', other);
    assert.equal(res.status, 403);
  } finally {
    server.close();
  }
  const off = await serve(null);
  try {
    const res = await fetch(`${off.base}/api/tenants/acme/teams/package`, {
      headers: { authorization: `Bearer ${acme.token}` },
    });
    assert.equal(res.status, 503);
  } finally {
    off.server.close();
  }
});

test('build: hub package names a disabled chat provider and clears the notice when Teams is on', async () => {
  const files = {
    'hub/teams-app.yaml': FLEET,
    'hub/values.yaml': 'controlApi:\n  chat:\n    provider: none\n',
  };
  const github = {
    headSha: async () => SHA,
    getFile: async (_repo, path) => (files[path] ? { text: files[path], sha: 'blob' } : null),
  };
  const gcp = { accessSecretValue: async () => APP_ID };
  const tp = new TeamsPackage({
    github,
    gcp,
    audit: new FakeAudit(),
    fleet: { repo: 'org/fleet', base: 'main' },
    hub: { slug: 'hub' },
  });
  const off = await tp.build('hub', { meta: true });
  assert.equal(off.configured, true);
  assert.equal(off.channelReady, false);
  assert.match(off.channelNotice, /chat.provider/);
  files['hub/values.yaml'] = 'controlApi:\n  chat:\n    provider: teams\n';
  const on = await tp.build('hub', { meta: true });
  assert.equal(on.channelReady, true);
  assert.equal(on.channelNotice, undefined);
});

test('route: hub-admin human principal downloads spoke package and audits teams.package.built with hub admin actor and spoke slug', async () => {
  const { tp, audit } = fakes();
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [{ slug: 'hub' }, { slug: 'acme' }],
    get: async (slug) => ({ slug }),
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    teamspackage: tp,
  });
  const server = createServer(
    createHandler({
      router,
      authenticator: createAuthenticator({
        hubToken: 'H'.repeat(48),
        lookupTenantToken: async () => null,
        oidc: {
          verify: async () => ({
            kind: 'human',
            role: 'hub-admin',
            binding: 'hub',
            email: 'admin@example.test',
            client: 'pulse',
            scopes: ['requests:read'],
          }),
        },
      }),
      readiness: async () => true,
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const auth = { authorization: 'Bearer header.payload.sig' };
    const metaRes = await fetch(`${base}/api/tenants/acme/teams/package?meta=1`, { headers: auth });
    assert.equal(metaRes.status, 200);
    const metaBody = await metaRes.json();
    assert.equal(metaBody.configured, true);
    assert.equal(metaBody.filename, 'acme-teams-2.0.0.zip');
    assert.equal(metaBody.zipBase64, undefined);
    assert.equal(audit.events.length, 0);

    const zipRes = await fetch(`${base}/api/tenants/acme/teams/package`, { headers: auth });
    assert.equal(zipRes.status, 200);
    const zipBody = await zipRes.json();
    assert.equal(zipBody.filename, metaBody.filename);
    assert.equal(zipBody.version, metaBody.version);
    assert.ok(zipBody.zipBase64.length > 100);
    const built = audit.events.filter((e) => e.event === BUILT_EVENT);
    assert.equal(built.length, 1);
    assert.equal(built[0].slug, 'acme');
    assert.equal(built[0].actor, 'human:admin@example.test via pulse');
    assert.equal(built[0].subject, 'acme-teams-2.0.0.zip');
  } finally {
    server.close();
  }
});
