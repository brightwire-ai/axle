import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { sha256Hex } from '../auth.js';
import { SpecialistRoster } from '../roster.js';
import { createGateway } from '../server.js';
import type { AuditRecord, PolicyDocument } from '../types.js';

const ENFORCED_TOKEN = 'EXAMPLE-token-enforced-0123456789';
const DEFAULT_TOKEN = 'EXAMPLE-token-default-0123456789';
const COLD_TOKEN = 'EXAMPLE-token-cold-0123456789';
const LOOPBACK_TOKEN = 'EXAMPLE-token-loopback-0123456789';

let upstream: http.Server;
let upstreamPort = 0;

before(async () => {
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      const tool = parsed?.params?.name;
      if (tool === 'gmail_get_message') {
        const raw = Buffer.from('hello attachment');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id ?? 1,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    id: parsed?.params?.arguments?.id ?? 'msg-1',
                    data: raw.toString('base64'),
                    size: raw.length,
                  }),
                },
              ],
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id ?? 1,
          result: { ok: true, tool, persona: req.headers['x-axle-persona'] ?? null },
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upstreamPort = (upstream.address() as { port: number }).port;
});

after(async () => {
  await new Promise<void>((r) => upstream.close(() => r()));
});

function basePolicy(): PolicyDocument {
  return {
    servers: {
      gmail: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: {
          gmail_search: 'read',
          gmail_get_message: 'read',
          gmail_create_draft: 'write',
          gmail_delete_draft: 'destructive',
        },
      },
      mercury: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: {
          mercury_status: 'read',
        },
      },
      gdrive: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: {
          gdrive_upload_file: 'write',
        },
      },
    },
    policySets: {
      default: {
        defaultDecision: 'deny',
        tiers: {
          read: { decision: 'allow' },
          write: { decision: 'allow' },
          destructive: { decision: 'allow' },
        },
      },
    },
    tenants: {
      enforced: {
        policySet: 'default',
        servers: ['gmail', 'mercury', 'gdrive'],
        personas: ['main', 'engineering'],
        specialistEnforcement: true,
      },
      plain: {
        policySet: 'default',
        servers: ['gmail', 'mercury'],
        personas: ['main'],
      },
      cold: {
        policySet: 'default',
        servers: ['gmail', 'mercury'],
        personas: ['main'],
        specialistEnforcement: true,
      },
      loopback: {
        policySet: 'default',
        servers: ['gmail', 'gdrive'],
        personas: ['main'],
        specialistEnforcement: true,
      },
    },
  };
}

async function rpc(
  port: number,
  server: string,
  token: string,
  tool: string,
  {
    persona,
    args = {},
    extraHeaders = {},
  }: {
    persona?: string;
    args?: Record<string, unknown>;
    extraHeaders?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...extraHeaders,
  };
  if (persona) headers['x-axle-persona'] = persona;
  const res = await fetch(`http://127.0.0.1:${port}/mcp/${server}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test('SpecialistRoster.snapshot tracks warm state, claimedDomains, cold-start unavailable, and warm staleCount', async () => {
  let now = 1_000;
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 503, json: async () => ({}) } as Response;
    if (calls === 2) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          specialists: [
            {
              id: 'mail',
              status: 'active',
              claimedDomains: [
                {
                  domain: 'gmail',
                  server: 'gmail',
                  exclusivity: 'exclusive-write',
                  draftDeletes: false,
                },
              ],
            },
            {
              id: 'accounting',
              status: 'active',
              claimedDomains: [{ domain: 'bank', server: 'mercury', exclusivity: 'exclusive-all' }],
            },
          ],
        }),
      } as Response;
    }
    throw new Error('control-api unreachable');
  };

  const roster = new SpecialistRoster(
    'http://control-api:8080',
    'hub-token',
    30_000,
    fetchImpl,
    () => now,
  );

  // Cold-start failure -> unavailable, warm=false
  const cold = await roster.snapshot('enforced');
  assert.equal(cold.status, 'unavailable');
  assert.equal(cold.warm, false);
  assert.deepEqual(cold.ids, []);
  assert.deepEqual(cold.claims, []);

  // Recovers after TTL -> ok, warm=true, claims parsed
  now += 30_000;
  const ok = await roster.snapshot('enforced');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.warm, true);
  assert.equal(ok.staleCount, 0);
  assert.deepEqual(ok.ids, ['mail', 'accounting']);
  assert.equal(ok.claims.length, 2);
  assert.equal(ok.claims[0]?.specialistId, 'mail');
  assert.equal(ok.claims[0]?.exclusivity, 'exclusive-write');
  assert.equal(ok.claims[0]?.draftDeletes, false);

  // Subsequent outage -> stale, warm=true, staleCount increments, last-good claims preserved
  now += 30_000;
  const stale = await roster.snapshot('enforced');
  assert.equal(stale.status, 'stale');
  assert.equal(stale.warm, true);
  assert.equal(stale.staleCount, 1);
  assert.deepEqual(stale.ids, ['mail', 'accounting']);
  assert.equal(stale.claims.length, 2);
});

test('governed-gateway enforces exclusive-write and exclusive-all claims, fails closed 503 on cold start, retains warm cache, and secures gmail-attachment loopback', async () => {
  let now = 10_000;
  let enforcedFailing = false;
  let mailDraftDeletes = false;
  const fetchImpl: typeof fetch = async (url) => {
    const s = String(url);
    if (s.includes('/tenants/cold/')) {
      return { ok: false, status: 503, json: async () => ({}) } as Response;
    }
    if (s.includes('/tenants/loopback/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          specialists: [
            {
              id: 'mail',
              status: 'active',
              // Strictest case: exclusive-all on gmail proves internal loopback is verified separately from external callers.
              claimedDomains: [{ domain: 'gmail', server: 'gmail', exclusivity: 'exclusive-all' }],
            },
          ],
        }),
      } as Response;
    }
    if (enforcedFailing) throw new Error('control-api down');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        specialists: [
          {
            id: 'mail',
            status: 'active',
            claimedDomains: [
              {
                domain: 'gmail',
                server: 'gmail',
                exclusivity: 'exclusive-write',
                draftDeletes: mailDraftDeletes,
              },
            ],
          },
          {
            id: 'accounting',
            status: 'active',
            claimedDomains: [{ domain: 'bank', server: 'mercury', exclusivity: 'exclusive-all' }],
          },
        ],
      }),
    } as Response;
  };

  const roster = new SpecialistRoster(
    'http://control-api:8080',
    'hub-token',
    30_000,
    fetchImpl,
    () => now,
  );
  const audits: AuditRecord[] = [];
  const tokens = {
    enforced: { sha256: sha256Hex(ENFORCED_TOKEN) },
    plain: { sha256: sha256Hex(DEFAULT_TOKEN) },
    cold: { sha256: sha256Hex(COLD_TOKEN) },
    loopback: { sha256: sha256Hex(LOOPBACK_TOKEN) },
  };
  const policy = basePolicy();
  const handle = createGateway({
    policy: () => policy,
    tokens: () => tokens,
    audit: { write: (r) => audits.push(r) },
    specialistRoster: roster,
    now: () => now,
  });
  const srv = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;

  try {
    // 1. Default-off tenant ('plain') is completely unaffected
    const plainWrite = await rpc(port, 'gmail', DEFAULT_TOKEN, 'gmail_create_draft', {
      persona: 'main',
    });
    assert.equal(plainWrite.status, 200);
    const plainBank = await rpc(port, 'mercury', DEFAULT_TOKEN, 'mercury_status');
    assert.equal(plainBank.status, 200);

    // 2. Cold-start outage on enforced tenant ('cold') returns 503 roster_unavailable (never fails open)
    const coldRes = await rpc(port, 'gmail', COLD_TOKEN, 'gmail_search', { persona: 'main' });
    assert.equal(coldRes.status, 503);
    assert.equal(
      (coldRes.body.error as { data?: { type?: string } })?.data?.type,
      'roster_unavailable',
    );
    assert.equal(audits.at(-1)?.decision, 'deny:roster-unavailable');

    // 3. Enforced tenant ('enforced'): exclusive-write on gmail (owned by mail)
    // Owner succeeds on read and draft write
    assert.equal(
      (await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_search', { persona: 'mail' })).status,
      200,
    );
    assert.equal(
      (await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_create_draft', { persona: 'mail' })).status,
      200,
    );
    // Owner denied on gmail_delete_draft while draftDeletes=false
    const unapprovedDel = await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_delete_draft', {
      persona: 'mail',
    });
    assert.equal(unapprovedDel.status, 403);
    assert.equal(
      (unapprovedDel.body.error as { data?: { type?: string } })?.data?.type,
      'persona_server_denied',
    );

    // Non-owner persona ('main') and header-less v1 caller: read allowed, write 403 persona_server_denied
    assert.equal(
      (await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_search', { persona: 'main' })).status,
      200,
    );
    assert.equal((await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_search')).status, 200);
    const mainDraft = await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_create_draft', {
      persona: 'main',
    });
    assert.equal(mainDraft.status, 403);
    assert.equal(
      (mainDraft.body.error as { data?: { type?: string } })?.data?.type,
      'persona_server_denied',
    );
    assert.equal(audits.at(-1)?.decision, 'deny:persona-server');
    const headerlessDraft = await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_create_draft');
    assert.equal(headerlessDraft.status, 403);
    assert.equal(
      (headerlessDraft.body.error as { data?: { type?: string } })?.data?.type,
      'persona_server_denied',
    );

    // Entitled non-owner pack persona: read allowed, claimed write still 403 (execution backstop)
    assert.equal(
      (await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_search', { persona: 'engineering' })).status,
      200,
    );
    const packDraft = await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_create_draft', {
      persona: 'engineering',
    });
    assert.equal(packDraft.status, 403);
    assert.equal(
      (packDraft.body.error as { data?: { type?: string } })?.data?.type,
      'persona_server_denied',
    );
    assert.equal(audits.at(-1)?.decision, 'deny:persona-server');

    // 4. Enforced tenant ('enforced'): exclusive-all on bank/mercury (owned by accounting)
    assert.equal(
      (await rpc(port, 'mercury', ENFORCED_TOKEN, 'mercury_status', { persona: 'accounting' }))
        .status,
      200,
    );
    const mainBank = await rpc(port, 'mercury', ENFORCED_TOKEN, 'mercury_status', {
      persona: 'main',
    });
    assert.equal(mainBank.status, 403);
    assert.equal(
      (mainBank.body.error as { data?: { type?: string } })?.data?.type,
      'persona_server_denied',
    );
    const headerlessBank = await rpc(port, 'mercury', ENFORCED_TOKEN, 'mercury_status');
    assert.equal(headerlessBank.status, 403);

    // 5. Warm-cache outage retains last-good enforcement and marks audit rosterStatus='stale'
    enforcedFailing = true;
    now += 30_000;
    const staleDenied = await rpc(port, 'mercury', ENFORCED_TOKEN, 'mercury_status', {
      persona: 'main',
    });
    assert.equal(staleDenied.status, 403);
    assert.equal(audits.at(-1)?.rosterStatus, 'stale');
    const staleOwner = await rpc(port, 'mercury', ENFORCED_TOKEN, 'mercury_status', {
      persona: 'accounting',
    });
    assert.equal(staleOwner.status, 200);
    assert.equal(audits.at(-1)?.rosterStatus, 'stale');

    // Recover with mailDraftDeletes=true -> owner delete now allowed
    enforcedFailing = false;
    mailDraftDeletes = true;
    now += 30_000;
    assert.equal(
      (await rpc(port, 'gmail', ENFORCED_TOKEN, 'gmail_delete_draft', { persona: 'mail' })).status,
      200,
    );

    // 6. Internal gmail-attachment loopback succeeds while spoofed external header is rejected with 403
    const spoofed = await rpc(port, 'gmail', LOOPBACK_TOKEN, 'gmail_get_message', {
      persona: 'main',
      extraHeaders: { 'x-axle-internal-loopback': 'true' },
    });
    assert.equal(spoofed.status, 403);
    assert.equal(
      (spoofed.body.error as { data?: { type?: string } })?.data?.type,
      'persona_server_denied',
    );

    const attachmentTransfer = await rpc(port, 'gdrive', LOOPBACK_TOKEN, 'gdrive_upload_file', {
      persona: 'main',
      args: {
        name: 'report.txt',
        gmailAttachment: { mailbox: 'inbox@example.test', id: 'msg-1', filename: 'report.txt' },
      },
    });
    assert.equal(attachmentTransfer.status, 200);
    assert.equal((attachmentTransfer.body.result as { isError?: boolean })?.isError, undefined);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
