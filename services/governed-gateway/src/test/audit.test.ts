import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import {
  configuredSpecialistAuditSink,
  HttpAuditSink,
  MultiSink,
  SpecialistHttpAuditSink,
  StdoutAuditSink,
  specialistAuditProjection,
} from '../audit.js';
import { sha256Hex } from '../auth.js';
import { createGateway } from '../server.js';
import type { AuditRecord, PolicyDocument } from '../types.js';

const actor = '00000000-0000-0000-0000-0000000000a1';
const rec = (patch: Partial<AuditRecord> = {}): AuditRecord => ({
  type: 'axle.audit',
  ts: new Date().toISOString(),
  requestId: '65de88eb-a45b-4054-8954-8dd39aa37f90',
  tenant: 'sample',
  server: 'sharepoint',
  tool: 'sharepoint_get_doc',
  method: 'tools/call',
  tier: 'read',
  status: 200,
  decision: 'allow',
  latencyMs: 1,
  tenantHeaderIgnored: false,
  authMode: 'jwt',
  actor,
  persona: 'website',
  sourceReadAttempts: 1,
  passthrough: {
    specialist: 'website',
    via: 'channel',
    turn: 'turn-1',
    sourceMessage: 'message-1',
  },
  ...patch,
});

test('HTTP audit sends projected specialist metadata with dedicated bearer; stdout remains intact', async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const lines: string[] = [];
  const fetcher = (async (url, init) => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    sent.push({ url: String(url), init: init! });
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  const sink = new MultiSink([
    new StdoutAuditSink((line) => lines.push(line)),
    new SpecialistHttpAuditSink(
      'http://control-api/api/specialist-audit',
      'synthetic-test-credential',
      fetcher,
    ),
  ]);
  const record = {
    ...rec(),
    arguments: { content: 'private document', token: 'private token' },
    workspace: { secret: 'private workspace' },
  } as unknown as AuditRecord;
  sink.write(record);
  assert.equal(sent.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(sent[0]!.init.redirect, 'error');
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    (sent[0]!.init.headers as Record<string, string>).authorization,
    'Bearer synthetic-test-credential',
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const data = JSON.parse(String(sent[0]!.init.body));
  assert.deepEqual(
    Object.keys(data).sort(),
    [
      'tenant',
      'requestId',
      'persona',
      'specialist',
      'actor',
      'decision',
      'status',
      'sourceReadAttempts',
      'actorState',
      'via',
      'turn',
      'sourceMessage',
    ].sort(),
  );
  // biome-ignore-start lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  for (const secret of [
    'private document',
    'private token',
    'private workspace',
    'arguments',
    'synthetic-test-credential',
  ])
    assert.ok(!String(sent[0]!.init.body).includes(secret));
  // biome-ignore-end lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(lines.length, 1);
  sink.write(rec({ passthrough: undefined, actorDropped: undefined }));
  sink.write(rec({ tenant: null }));
  assert.equal(sent.length, 1, 'fleet and unauthenticated calls remain stdout only');
  assert.equal(lines.length, 3);
});

test('dropped and no-actor calls preserve only decision metadata and reject malformed identifiers', () => {
  const dropped = specialistAuditProjection(
    rec({
      passthrough: undefined,
      actorDropped: { specialist: 'website', reason: 'passthrough-off' },
    }),
  );
  assert.equal(dropped?.actorState, 'dropped');
  assert.ok(dropped && 'reason' in dropped);
  assert.equal(dropped.reason, 'passthrough-off');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.ok(!('turn' in dropped!) || dropped?.turn === undefined);
  assert.equal(
    specialistAuditProjection(
      rec({
        passthrough: undefined,
        actor: null,
        actorDropped: { specialist: 'website', reason: 'no-actor' },
      }),
    )?.actorState,
    'no-actor',
  );
  assert.equal(specialistAuditProjection(rec({ actor: 'not-a-uuid' })), null);
  assert.equal(
    specialistAuditProjection(
      rec({
        passthrough: {
          specialist: 'website',
          via: 'channel',
          turn: 'private text with spaces',
          sourceMessage: 'm',
        },
      }),
    ),
    null,
  );
});

test('HTTP audit opt-in requires URL and separate token file; never falls back to roster token', () => {
  const logs: string[] = [];
  const report = (s: string) => logs.push(s);
  assert.equal(
    configuredSpecialistAuditSink(
      {},
      () => {
        throw new Error();
      },
      report,
    ),
    null,
  );
  assert.equal(logs.length, 0);
  for (const env of [
    {
      SPECIALIST_AUDIT_SINK_URL: 'http://control-api/api/specialist-audit',
      SPECIALIST_ROSTER_TOKEN_FILE: '/roster',
    },
    {
      SPECIALIST_AUDIT_SINK_URL: 'http://control-api/api/tenants/sample/audit',
      SPECIALIST_AUDIT_TOKEN_FILE: '/audit',
    },
    {
      SPECIALIST_AUDIT_SINK_URL: 'http://user:secret@control-api/api/specialist-audit',
      SPECIALIST_AUDIT_TOKEN_FILE: '/audit',
    },
  ])
    assert.equal(
      configuredSpecialistAuditSink(env, () => 'g'.repeat(48), report),
      null,
    );
  const paths: string[] = [];
  assert.ok(
    configuredSpecialistAuditSink(
      {
        SPECIALIST_AUDIT_SINK_URL: 'http://control-api/api/specialist-audit',
        SPECIALIST_AUDIT_TOKEN_FILE: '/audit',
      },
      (path) => {
        paths.push(path);
        return 'g'.repeat(48);
      },
      report,
    ),
  );
  assert.deepEqual(paths, ['/audit']);
  assert.ok(!logs.join().includes('secret'));
});

test('HTTP rejections, synchronous throws and network failures report a gap and never fail the call', async () => {
  for (const fetcher of [
    async () => new Response(null, { status: 403 }),
    () => {
      throw new Error('secret');
    },
    async () => {
      throw new Error('secret');
    },
  ]) {
    const logs: string[] = [];
    const sink = new SpecialistHttpAuditSink(
      'http://control-api/api/specialist-audit',
      'example',
      fetcher as typeof fetch,
      (line) => logs.push(line),
    );
    assert.doesNotThrow(() => sink.write(rec()));
    await new Promise((r) => setImmediate(r));
    assert.equal(logs.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(logs[0]!, /audit-gap/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.ok(!logs[0]!.includes('secret'));
  }
});

test('gateway classifies read attempts in mixed batches and recognises no-actor specialist calls without changing deny authorization', async () => {
  const records: AuditRecord[] = [];
  const policy: PolicyDocument = {
    servers: {
      sharepoint: {
        upstream: 'http://unused.test',
        tools: { read_doc: 'read', write_doc: 'write' },
      },
    },
    tenants: { sample: { policySet: 'default', servers: ['sharepoint'], personas: ['main'] } },
    policySets: {
      default: {
        defaultDecision: 'deny',
        tiers: { read: { decision: 'deny' }, write: { decision: 'deny' } },
      },
    },
  };
  const handle = createGateway({
    policy: () => policy,
    tokens: () => ({ sample: { sha256: sha256Hex('example-tenant-token-0123456789') } }),
    runtimePersonas: () => ['website'],
    audit: new MultiSink([
      {
        write: () => {
          throw new Error('sink failure');
        },
      },
      { write: (r) => records.push(r) },
    ]),
  });
  const req = Readable.from([
    Buffer.from(
      JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'read_doc', arguments: { content: 'private' } },
        },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_doc' } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'write_doc' } },
        { jsonrpc: '2.0', id: 4, method: 'tools/list' },
      ]),
    ),
  ]);
  Object.assign(req, {
    method: 'POST',
    url: '/mcp/sharepoint',
    headers: {
      authorization: 'Bearer example-tenant-token-0123456789',
      'x-axle-persona': 'website',
    },
  });
  let status = 0;
  const res = {
    setHeader() {},
    writeHead(s: number) {
      status = s;
    },
    end() {},
  };
  await handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  assert.equal(status, 403);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(records[0]!.sourceReadAttempts, 2);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(records[0]!.actorDropped?.reason, 'no-actor');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(records[0]!.decision, 'deny:policy');
  assert.ok(!JSON.stringify(records).includes('private'));
});

test('legacy generic HttpAuditSink retains arbitrary URL, raw record transport and optional bearer', () => {
  const records = [rec(), rec({ passthrough: undefined, persona: 'main' }), rec({ tenant: null })];
  for (const bearer of [undefined, 'example-generic-bearer']) {
    const sent: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url, init) => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      sent.push({ url: String(url), init: init! });
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const sink = new HttpAuditSink('http://legacy.test/custom/audit?version=1', bearer, fetcher);
    for (const record of records) sink.write(record);
    assert.equal(sent.length, records.length);
    sent.forEach(({ url, init }, index) => {
      assert.equal(url, 'http://legacy.test/custom/audit?version=1');
      assert.equal(init.body, JSON.stringify(records[index]));
      assert.equal(
        (init.headers as Record<string, string>).authorization,
        bearer ? `Bearer ${bearer}` : undefined,
      );
      assert.equal(init.redirect, undefined, 'legacy redirect behavior unchanged');
    });
  }
});

test('specialist sink refuses generic/roster/hub credential reuse and ignores legacy-only configuration', () => {
  const report = () => {};
  const token = 's'.repeat(48);
  assert.equal(
    configuredSpecialistAuditSink(
      { AUDIT_SINK_URL: 'http://legacy.test/audit', AUDIT_SINK_TOKEN_FILE: '/generic' },
      () => token,
      report,
    ),
    null,
  );
  for (const extra of [
    { AUDIT_SINK_TOKEN_FILE: '/generic' },
    { SPECIALIST_ROSTER_TOKEN_FILE: '/roster' },
    { AUDIT_SINK_TOKEN_FILE: '/specialist' },
    { HUB_TOKEN: token },
  ]) {
    assert.equal(
      configuredSpecialistAuditSink(
        {
          SPECIALIST_AUDIT_SINK_URL: 'http://control-api/api/specialist-audit',
          SPECIALIST_AUDIT_TOKEN_FILE: '/specialist',
          ...extra,
        },
        () => token,
        report,
      ),
      null,
    );
  }
  assert.ok(
    configuredSpecialistAuditSink(
      {
        SPECIALIST_AUDIT_SINK_URL: 'http://control-api/api/specialist-audit',
        SPECIALIST_AUDIT_TOKEN_FILE: '/specialist',
        AUDIT_SINK_TOKEN_FILE: '/generic',
      },
      (path) => (path === '/specialist' ? token : 'g'.repeat(48)),
      report,
    ),
  );
});

test('persona override audit uses resolved identity; refused mixed batches never reach upstream', async () => {
  const policy: PolicyDocument = {
    servers: {
      akaunting: {
        upstream: 'http://unused.test',
        tools: { akaunting_delete_contact: 'destructive', refused_delete: 'financial' },
      },
    },
    tenants: { sample: { servers: ['akaunting'], personas: ['accounting', 'main'] } },
    policySets: {
      default: {
        personaOverrides: {
          accounting: {
            tiers: { destructive: { decision: 'allow', audit: true, servers: ['akaunting'] } },
          },
        },
      },
    },
  };
  for (const [persona, names, expected] of [
    [' Accounting ', ['akaunting_delete_contact'], 200],
    ['main', ['akaunting_delete_contact'], 403],
    [undefined, ['akaunting_delete_contact'], 403],
    ['unknown', ['akaunting_delete_contact'], 403],
    ['accounting', ['akaunting_delete_contact', 'refused_delete'], 403],
    ['accounting', ['refused_delete', 'akaunting_delete_contact'], 403],
  ] as const) {
    const records: AuditRecord[] = [];
    let forwarded = 0;
    const request: typeof import('node:http').request = ((
      _url: unknown,
      options: { headers: Record<string, string> },
      callback: (response: unknown) => void,
    ) => {
      forwarded++;
      assert.equal(options.headers['x-axle-persona'], 'accounting');
      const upstream = new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      });
      upstream.on('finish', () => {
        const response = Readable.from([Buffer.from('{"jsonrpc":"2.0","id":1,"result":{}}')]);
        Object.assign(response, { statusCode: 200, headers: {} });
        callback(response);
      });
      return upstream;
    }) as typeof import('node:http').request;
    const handle = createGateway({
      policy: () => policy,
      tokens: () => ({ sample: { sha256: sha256Hex('synthetic-policy-test-token') } }),
      request,
      audit: { write: (record) => records.push(record) },
    });
    const req = Readable.from([
      Buffer.from(
        JSON.stringify(
          names.map((name, index) => ({
            jsonrpc: '2.0',
            id: index + 1,
            method: 'tools/call',
            params: { name, arguments: { private: 'must-not-appear' } },
          })),
        ),
      ),
    ]);
    Object.assign(req, {
      method: 'POST',
      url: '/mcp/akaunting',
      headers: {
        authorization: 'Bearer synthetic-policy-test-token',
        ...(persona === undefined ? {} : { 'x-axle-persona': persona }),
      },
    });
    let status = 0;
    const res = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    Object.assign(res, {
      setHeader() {},
      writeHead(value: number) {
        status = value;
      },
    });
    await handle(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    assert.equal(status, expected);
    assert.equal(forwarded, expected === 200 ? 1 : 0, 'batch authorization is all-or-nothing');
    assert.equal(records.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.ok(records[0]!.requestId);
    if (expected === 200) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(records[0]!.persona, 'accounting');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(records[0]!.override, 'persona-tier');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal(records[0]!.decision, 'allow');
    }
    assert.ok(!JSON.stringify(records).includes('must-not-appear'));
    assert.ok(!JSON.stringify(records).includes('arguments'));
  }
});
