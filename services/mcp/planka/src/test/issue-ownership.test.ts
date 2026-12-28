/**
 * #2575: Direct spoke Planka MCP client issue-ownership guard tests.
 * Proves spoke persona calls to planka_create_card and ## DISPATCH handoff comments
 * invoke the canonical Control API issue-ownership coordinator under the actual spoke
 * identity, fail closed when conflicted or unreachable, reconcile timeout+replay without
 * duplicating cards, and leave unrelated boards and non-issue cards unaffected.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  createIssueOwnershipGuard,
  extractCanonicalIssue,
  isDispatchHandoffComment,
} from '../issue-ownership.js';
import { buildMcpServer, createApp } from '../server.js';
import { type TenantCreds, TenantResolver } from '../tenants.js';
import { FakePlanka, FIXTURE } from './fake-planka.js';

const ISSUE_KEY = 'example-org/platform-repo#2575';
const GUARD_TOKEN = 't'.repeat(40);

function issueCardDescription(issueKey: string, owner = 'maint-a'): string {
  return [
    '## STATE',
    '```json',
    JSON.stringify({ issue: issueKey, owner, status: 'ready' }),
    '```',
    '## BRIEF',
    `Implement ${issueKey} fix cleanly.`,
    '## SCOPE',
    'repo: example-org/platform-repo',
    'base: main',
    'owns:',
    '- docs/**',
  ].join('\n');
}

interface GuardCall {
  op: string;
  slug: string;
  persona: string | null;
  auth: string | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: test fixture payload
  body: any;
}

class FakeControlApiGuard {
  private server: http.Server | null = null;
  url = '';
  readonly calls: GuardCall[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: test state
  readonly reservations = new Map<string, any>();
  mode: 'normal' | 'conflict' | 'unavailable' | 'timeout-after-create' = 'normal';
  conflictPayload = {
    error: `${ISSUE_KEY} is actively claimed by dana`,
    code: 'issue_ownership_conflict',
    hold: true,
    existingOwner: 'dana',
    existingCardId: 'c-existing',
  };
  private gen = 0;

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const match = /^\/api\/tenants\/([^/]+)\/issue-ownership\/([a-z-]+)$/.exec(req.url || '');
        if (!match) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        const slug = decodeURIComponent(match[1] ?? '');
        const op = match[2] ?? '';
        const auth = req.headers.authorization;
        if (auth !== `Bearer ${GUARD_TOKEN}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const persona =
          typeof req.headers['x-axle-persona'] === 'string' ? req.headers['x-axle-persona'] : null;
        const body = raw ? JSON.parse(raw) : {};
        this.calls.push({ op, slug, persona, auth, body });

        if (this.mode === 'unavailable') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'GitHub claim verification source unavailable; failing closed',
              code: 'issue_ownership_hold',
              hold: true,
            }),
          );
          return;
        }
        if (this.mode === 'conflict') {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify(this.conflictPayload));
          return;
        }

        const key = String(body.canonicalIssue || '');
        const owner = persona ? `tenant:${slug}/${persona}` : `tenant:${slug}`;

        if (op === 'reserve') {
          const existing = this.reservations.get(key);
          if (existing) {
            if (
              existing.owner === owner &&
              existing.idempotencyKey &&
              existing.idempotencyKey ===
                (body.idempotencyKey || `${owner}:${body.listId}:${body.cardName}`)
            ) {
              if (existing.cardId) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                  JSON.stringify({
                    ...existing,
                    reconciled: true,
                    existingCardId: existing.cardId,
                  }),
                );
                return;
              }
              res.writeHead(409, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: `${key} card creation is already in progress by ${existing.owner}`,
                  code: 'issue_ownership_in_progress',
                  hold: true,
                  existingOwner: existing.owner,
                }),
              );
              return;
            }
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: `${key} is already reserved by ${existing.owner}`,
                code: 'issue_ownership_conflict',
                hold: true,
                existingOwner: existing.owner,
                existingCardId: existing.cardId || undefined,
              }),
            );
            return;
          }
          const rec = {
            slug,
            canonicalIssue: key,
            generation: ++this.gen,
            owner,
            cardId: null as string | null,
            idempotencyKey: body.idempotencyKey || `${owner}:${body.listId}:${body.cardName}`,
            reconciled: false,
          };
          this.reservations.set(key, rec);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(rec));
          return;
        }

        if (op === 'bind-card') {
          const existing = this.reservations.get(key);
          if (existing && existing.generation === body.generation) {
            existing.cardId = String(body.cardId);
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (op === 'handoff') {
          const existing = this.reservations.get(key);
          if (existing && existing.owner !== owner) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: `${key} is owned by ${existing.owner}`,
                code: 'issue_ownership_conflict',
                hold: true,
                existingOwner: existing.owner,
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, owner }));
          return;
        }

        if (op === 'release') {
          const existing = this.reservations.get(key);
          if (existing && existing.generation === body.generation) {
            this.reservations.delete(key);
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (op === 'verify') {
          const existing = this.reservations.get(key);
          if (existing && existing.owner !== owner) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: `${key} is owned by ${existing.owner}`,
                code: 'issue_ownership_conflict',
                hold: true,
                existingOwner: existing.owner,
                existingCardId: existing.cardId || undefined,
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, owner }));
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown op' }));
      });
    });
    const srv = this.server;
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    this.url = `http://127.0.0.1:${port}`;
    return this;
  }

  stop(): void {
    this.server?.close();
  }
}

let planka: FakePlanka;
let guardSrv: FakeControlApiGuard;
let resolver: TenantResolver;

before(async () => {
  planka = await new FakePlanka(['key-main', 'key-eng'], FIXTURE).start();
  guardSrv = await new FakeControlApiGuard().start();
  resolver = new TenantResolver(
    new Map<string, TenantCreds>([
      [
        'maint-a',
        {
          slug: 'maint-a',
          apiUrl: planka.apiUrl,
          apiKey: '',
          personaKeys: {
            MAIN: 'key-main',
            ENGINEERING: 'key-eng',
          },
        },
      ],
      [
        'maint-b',
        {
          slug: 'maint-b',
          apiUrl: planka.apiUrl,
          apiKey: '',
          personaKeys: {
            MAIN: 'key-main',
          },
        },
      ],
    ]),
  );
});

after(() => {
  planka.stop();
  guardSrv.stop();
});

async function invokeTool(
  tool: string,
  args: Record<string, unknown>,
  opts: {
    slug?: string;
    persona?: string | null;
    guard?: ReturnType<typeof createIssueOwnershipGuard> | null;
  } = {},
) {
  const mcp = buildMcpServer(
    opts.slug ?? 'maint-a',
    resolver,
    true,
    opts.persona ?? 'main',
    null,
    undefined,
    { actorKind: 'autonomous', directHuman: false, requestId: 'req-1' },
    opts.guard ?? null,
  ) as unknown as {
    _registeredTools?: Record<
      string,
      {
        handler: (
          a: Record<string, unknown>,
          ctx: unknown,
        ) => Promise<{
          content?: { text?: string }[];
          structuredContent?: Record<string, unknown>;
          isError?: boolean;
        }>;
      }
    >;
  };
  const reg = mcp._registeredTools?.[tool];
  assert.ok(reg, `tool ${tool} registered`);
  const res = await reg.handler(args, {});
  return {
    text: String(res.content?.[0]?.text ?? ''),
    structuredContent: res.structuredContent ?? null,
    isError: res.isError === true,
  };
}

test('#2575: extractCanonicalIssue ignores ## BRIEF spoofing and recognizes non-issue cards', () => {
  assert.equal(
    extractCanonicalIssue({
      name: 'Quarterly newsletter',
      description:
        '## STATE\n```json\n{"status":"ready"}\n```\n## BRIEF\nFixes example-org/repo#999',
    }),
    null,
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'Fix bug',
      description: issueCardDescription(ISSUE_KEY),
    })?.key,
    ISSUE_KEY,
  );
  assert.equal(isDispatchHandoffComment('## DISPATCH\nagent: engineering\nPlease implement'), true);
  assert.equal(isDispatchHandoffComment('Regular progress update'), false);
});

test('#2575: direct spoke planka_create_card enforces guard, reconciles replay, blocks concurrent duplicate & competing owner, and fails closed when unreachable', async () => {
  const guard = createIssueOwnershipGuard({
    MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED: 'true',
    MCP_PLANKA_ISSUE_OWNERSHIP_BOARDS: 'Runway dashboard',
    CONTROL_API_URL: guardSrv.url,
    CONTROL_API_TOKEN: GUARD_TOKEN,
  });

  // 1. Two concurrent spoke requests for the same issue -> exactly 1 card created!
  const beforeCreates = planka.seen.filter(
    (s) => s.method === 'POST' && /^\/lists\/[^/]+\/cards$/.test(s.path),
  ).length;
  const [rA, rB] = await Promise.all([
    invokeTool(
      'planka_create_card',
      {
        listId: 'l1',
        name: `Fix ${ISSUE_KEY}`,
        description: issueCardDescription(ISSUE_KEY, 'maint-a'),
        idempotencyKey: 'idem-concurrent-1',
      },
      { slug: 'maint-a', persona: 'main', guard },
    ),
    invokeTool(
      'planka_create_card',
      {
        listId: 'l1',
        name: `Fix ${ISSUE_KEY}`,
        description: issueCardDescription(ISSUE_KEY, 'maint-b'),
        idempotencyKey: 'idem-concurrent-2',
      },
      { slug: 'maint-b', persona: 'main', guard },
    ),
  ]);
  const afterCreates = planka.seen.filter(
    (s) => s.method === 'POST' && /^\/lists\/[^/]+\/cards$/.test(s.path),
  ).length;
  assert.equal(afterCreates - beforeCreates, 1, 'at most 1 Planka card created under concurrency');
  assert.equal([rA, rB].filter((r) => !r.isError).length, 1);
  assert.equal([rA, rB].filter((r) => r.isError).length, 1);
  const winner = rA.isError ? rB : rA;
  assert.equal(winner.structuredContent?.reconciled, false);
  assert.ok(
    typeof winner.structuredContent?.id === 'string' && winner.structuredContent.id.length > 0,
  );
  const loser = rA.isError ? rA : rB;
  assert.match(loser.text, /No data was modified/i);
  assert.match(loser.text, /tenant:maint-[ab]\/main/);

  // 2. Timeout followed by replay by the winning spoke -> returns existing card with ZERO new createCard!
  const winnerSlug = rA.isError ? 'maint-b' : 'maint-a';
  const winnerKey = rA.isError ? 'idem-concurrent-2' : 'idem-concurrent-1';
  const beforeReplay = planka.seen.filter(
    (s) => s.method === 'POST' && /^\/lists\/[^/]+\/cards$/.test(s.path),
  ).length;
  const replay = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: `Fix ${ISSUE_KEY}`,
      description: issueCardDescription(ISSUE_KEY, winnerSlug),
      idempotencyKey: winnerKey,
    },
    { slug: winnerSlug, persona: 'main', guard },
  );
  assert.equal(replay.isError, false, replay.text);
  assert.equal(replay.structuredContent?.reconciled, true);
  assert.equal(replay.structuredContent?.id, winner.structuredContent?.id);
  const afterReplay = planka.seen.filter(
    (s) => s.method === 'POST' && /^\/lists\/[^/]+\/cards$/.test(s.path),
  ).length;
  assert.equal(afterReplay, beforeReplay, 'replay must NOT create a duplicate card');

  // 3. Competing owner / competing card -> refused with existingOwner and ZERO Planka writes!
  guardSrv.mode = 'conflict';
  const beforeConflict = planka.seen.length;
  const blocked = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: 'Fix example-org/platform-repo#2576',
      description: issueCardDescription('example-org/platform-repo#2576', 'maint-a'),
    },
    { slug: 'maint-a', persona: 'main', guard },
  );
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /dana/);
  assert.match(blocked.text, /c-existing/);
  assert.ok(
    planka.since(beforeConflict).every((s) => s.method === 'GET'),
    'no Planka mutation on conflict',
  );

  // 4. Unreachable or 503 guard -> fails closed with explicit hold and ZERO Planka writes!
  guardSrv.mode = 'unavailable';
  const before503 = planka.seen.length;
  const held = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: 'Fix example-org/platform-repo#2577',
      description: issueCardDescription('example-org/platform-repo#2577', 'maint-a'),
    },
    { slug: 'maint-a', persona: 'main', guard },
  );
  assert.equal(held.isError, true);
  assert.match(held.text, /fail|hold|unavailable/i);
  assert.ok(
    planka.since(before503).every((s) => s.method === 'GET'),
    'no Planka mutation when guard returns 503',
  );

  // Unreachable network endpoint -> fails closed!
  const deadGuard = createIssueOwnershipGuard({
    MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED: 'true',
    CONTROL_API_URL: 'http://127.0.0.1:1',
    CONTROL_API_TOKEN: GUARD_TOKEN,
    CONTROL_API_TIMEOUT_MS: '1000',
  });
  const beforeDead = planka.seen.length;
  const deadRes = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: 'Fix example-org/platform-repo#2578',
      description: issueCardDescription('example-org/platform-repo#2578', 'maint-a'),
    },
    { slug: 'maint-a', persona: 'main', guard: deadGuard },
  );
  assert.equal(deadRes.isError, true);
  assert.match(deadRes.text, /No data was modified/i);
  assert.ok(
    planka.since(beforeDead).every((s) => s.method === 'GET'),
    'no Planka mutation when guard unreachable',
  );

  // 5. Unrelated board ('Content', list m1) and non-issue cards succeed unaffected even while guard is 503!
  const nonIssue = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: 'Team retro notes',
      description: 'Action items for Friday standup',
    },
    { slug: 'maint-a', persona: 'main', guard },
  );
  assert.equal(nonIssue.isError, false, nonIssue.text);

  const unrelatedBoard = await invokeTool(
    'planka_create_card',
    {
      listId: 'm1',
      name: 'Blog post referencing example-org/platform-repo#2579',
      description: issueCardDescription('example-org/platform-repo#2579', 'maint-a'),
    },
    { slug: 'maint-a', persona: 'main', guard },
  );
  assert.equal(unrelatedBoard.isError, false, unrelatedBoard.text);

  // 6. ## DISPATCH handoff comment on guarded issue card invokes /handoff and fails closed when conflicted/503!
  guardSrv.mode = 'conflict';
  const cardDocs = Object.values(planka.fixture.cards) as {
    item?: { id?: string; name?: string };
  }[];
  const matchedCard = cardDocs.find((c) => String(c?.item?.name || '').includes(ISSUE_KEY));
  const createdCardId = String(matchedCard?.item?.id ?? '');
  assert.ok(createdCardId, 'created issue card exists in fake Planka');
  const blockedDispatch = await invokeTool(
    'planka_create_comment',
    { cardId: createdCardId, text: '## DISPATCH\nagent: engineering\nPlease run tests.' },
    { slug: 'maint-b', persona: 'main', guard },
  );
  assert.equal(blockedDispatch.isError, true);
  assert.match(blockedDispatch.text, /dana/);

  // 7. Blank-card-then-update-attach bypass is blocked by planka_update_card!
  const beforeUpdateBypass = planka.seen.length;
  const blockedUpdate = await invokeTool(
    'planka_update_card',
    {
      cardId: createdCardId,
      description: issueCardDescription('example-org/platform-repo#2599', 'maint-b'),
    },
    { slug: 'maint-b', persona: 'main', guard },
  );
  assert.equal(blockedUpdate.isError, true);
  assert.match(blockedUpdate.text, /dana/);
  assert.ok(
    planka.since(beforeUpdateBypass).every((s) => s.method === 'GET'),
    'no PATCH /cards mutation when issue-backed update is refused',
  );
});

test('#2575: default-off leaves planka_create_card untouched; enabled without token fails closed; CONTROL_API_TOKEN_FILE works via HTTP /mcp', async () => {
  // 1. Default off: zero guard calls even if guardSrv is in unavailable mode.
  guardSrv.mode = 'unavailable';
  const callsBeforeOff = guardSrv.calls.length;
  const offGuard = createIssueOwnershipGuard({});
  assert.equal(offGuard.enabled, false);
  const offRes = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: 'Unchecked example-org/platform-repo#2580',
      description: issueCardDescription('example-org/platform-repo#2580', 'maint-a'),
    },
    { slug: 'maint-a', persona: 'main', guard: offGuard },
  );
  assert.equal(offRes.isError, false, offRes.text);
  assert.equal(guardSrv.calls.length, callsBeforeOff, 'zero guard calls when default-off');

  // 2. Enabled without token -> fails closed BEFORE any Planka createCard!
  const noTokGuard = createIssueOwnershipGuard({
    MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED: 'true',
    CONTROL_API_URL: guardSrv.url,
  });
  const beforeNoTok = planka.seen.length;
  const noTokRes = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: 'No token example-org/platform-repo#2581',
      description: issueCardDescription('example-org/platform-repo#2581', 'maint-a'),
    },
    { slug: 'maint-a', persona: 'main', guard: noTokGuard },
  );
  assert.equal(noTokRes.isError, true);
  assert.match(noTokRes.text, /CONTROL_API_TOKEN/);
  assert.ok(
    planka.since(beforeNoTok).every((s) => s.method === 'GET'),
    'no Planka mutation when token missing',
  );

  // 3. Full HTTP createApp with CONTROL_API_TOKEN_FILE and X-Axle-Tenant / X-Axle-Persona headers.
  const tmpDir = mkdtempSync(join(tmpdir(), 'mcp-planka-guard-'));
  const tokenFile = join(tmpDir, 'token');
  writeFileSync(tokenFile, `${GUARD_TOKEN}\n`, 'utf8');
  guardSrv.mode = 'normal';
  const { app } = createApp({
    MCP_PLANKA_ALLOW_WRITES: 'true',
    MCP_TENANT_SLUGS: 'maint-a',
    PLANKA__MAINT_A__URL: planka.apiUrl,
    PLANKA__MAINT_A__PERSONA__MAIN__KEY: 'key-main',
    MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED: 'true',
    CONTROL_API_URL: guardSrv.url,
    CONTROL_API_TOKEN_FILE: tokenFile,
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const hz = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
    assert.equal(hz.issueOwnershipEnabled, true);

    const callsBefore = guardSrv.calls.length;
    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'maint-a',
        'x-axle-persona': 'main',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'planka_create_card',
          arguments: {
            listId: 'l1',
            name: 'HTTP guard example-org/platform-repo#2582',
            description: issueCardDescription('example-org/platform-repo#2582', 'maint-a'),
          },
        },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const bodyText = await mcpRes.text();
    assert.match(bodyText, /Created card/);
    const ops = guardSrv.calls.slice(callsBefore).map((c) => `${c.op}:${c.slug}/${c.persona}`);
    assert.deepEqual(ops, ['reserve:maint-a/main', 'bind-card:maint-a/main']);
  } finally {
    srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#2575 Finding 3: STATE parser parity, partial planka_update_card merge, and planka_move_card onto guarded board', async () => {
  // 1. STATE block parser parity: blank lines, ~~~ fences, flat YAML, numeric issue, issue_url, issue: #N + scopeRepo.
  assert.equal(
    extractCanonicalIssue({
      name: 'Blank line state',
      description:
        '## STATE\n\n```json\n{"issue": 2599}\n```\n## SCOPE\nrepo: example-org/platform-repo',
    })?.key,
    'example-org/platform-repo#2599',
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'Tilde fence YAML state',
      description: '## STATE\n\n~~~yaml\nrepo: example-org/platform-repo\nissue: 2600\n~~~',
    })?.key,
    'example-org/platform-repo#2600',
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'Hash ref in STATE paired with SCOPE repo',
      description:
        '## STATE\n```yaml\nissue: "#2601"\n```\n## SCOPE\nrepo: example-org/platform-repo',
    })?.key,
    'example-org/platform-repo#2601',
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'issue_url metadata line',
      description: 'issue_url: https://github.com/example-org/platform-repo/issues/2602',
    })?.key,
    'example-org/platform-repo#2602',
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'issue: #N metadata line with scope repo',
      description: 'issue: #2603\n## SCOPE\nrepo: example-org/platform-repo',
    })?.key,
    'example-org/platform-repo#2603',
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'No issue outside BRIEF',
      description:
        '## BRIEF\n~~~yaml\nissue: example-org/platform-repo#9999\n~~~\n## SCOPE\nrepo: example-org/platform-repo',
    }),
    null,
  );
  // Round-2 parser parity: fenced JSON without ## STATE or under a later heading returns null;
  // non-issue `source:` metadata line above `issue:` never masks the issue line!
  assert.equal(
    extractCanonicalIssue({
      name: 'Notes card',
      description: '```json\n{"canonical_issue":"example-org/platform-repo#2620"}\n```',
    }),
    null,
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'Later heading card',
      description:
        '## STATE\nstatus: ready\n## NOTES\n```json\n{"canonical_issue":"example-org/platform-repo#2621"}\n```',
    }),
    null,
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'Intake card',
      description: 'source: chat\nissue: example-org/platform-repo#2623',
    })?.key,
    'example-org/platform-repo#2623',
  );
  assert.equal(
    extractCanonicalIssue({
      name: 'Intake card with scope repo',
      description: 'source: intake\nissue: #2624\n## SCOPE\nrepo: example-org/platform-repo',
    })?.key,
    'example-org/platform-repo#2624',
  );

  const guard = createIssueOwnershipGuard({
    MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED: 'true',
    MCP_PLANKA_ISSUE_OWNERSHIP_BOARDS: 'Runway dashboard',
    CONTROL_API_URL: guardSrv.url,
    CONTROL_API_TOKEN: GUARD_TOKEN,
  });

  // 2. Partial planka_update_card bypass: existing description has SCOPE repo, patch sets ONLY name "#2610"!
  guardSrv.mode = 'normal';
  const seedNonIssue = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: 'Draft work item',
      description: '## SCOPE\nrepo: example-org/platform-repo\nbase: main',
    },
    { slug: 'maint-a', persona: 'main', guard },
  );
  assert.equal(seedNonIssue.isError, false, seedNonIssue.text);
  const partialCardId = String(seedNonIssue.structuredContent?.id ?? '');
  assert.ok(partialCardId, 'seeded card id returned in structuredContent');

  guardSrv.mode = 'conflict';
  const beforePartial = planka.seen.length;
  const blockedPartial = await invokeTool(
    'planka_update_card',
    { cardId: partialCardId, name: 'Fix #2610' },
    { slug: 'maint-b', persona: 'main', guard },
  );
  assert.equal(
    blockedPartial.isError,
    true,
    'partial name-only update must resolve merged issue and block',
  );
  assert.match(blockedPartial.text, /dana/);
  assert.ok(
    planka.since(beforePartial).every((s) => s.method === 'GET'),
    'no PATCH /cards mutation on blocked partial update',
  );

  // 3. Cross-board planka_move_card bypass: create issue card on unguarded board ('Content', list m1),
  // then attempt to move it onto guarded board ('Runway dashboard', list l1)!
  guardSrv.mode = 'conflict';
  const unguardedCreate = await invokeTool(
    'planka_create_card',
    {
      listId: 'm1',
      name: 'Bypass attempt example-org/platform-repo#2611',
      description: issueCardDescription('example-org/platform-repo#2611', 'maint-b'),
    },
    { slug: 'maint-b', persona: 'main', guard },
  );
  assert.equal(unguardedCreate.isError, false, unguardedCreate.text);
  const bypassCardId = String(unguardedCreate.structuredContent?.id ?? '');
  assert.ok(bypassCardId);

  const beforeMoveConflict = planka.seen.length;
  const blockedMove = await invokeTool(
    'planka_move_card',
    { cardId: bypassCardId, listId: 'l1' },
    { slug: 'maint-b', persona: 'main', guard },
  );
  assert.equal(
    blockedMove.isError,
    true,
    'moving issue card onto guarded board must invoke ownership guard',
  );
  assert.match(blockedMove.text, /dana/);
  assert.ok(
    planka.since(beforeMoveConflict).every((s) => s.method === 'GET'),
    'no PATCH /cards mutation when cross-board move is conflicted',
  );

  // Also fail closed when guard is 503 unavailable on cross-board move!
  guardSrv.mode = 'unavailable';
  const beforeMove503 = planka.seen.length;
  const heldMove = await invokeTool(
    'planka_move_card',
    { cardId: bypassCardId, listId: 'l1' },
    { slug: 'maint-b', persona: 'main', guard },
  );
  assert.equal(heldMove.isError, true);
  assert.match(heldMove.text, /hold=true/);
  assert.ok(
    planka.since(beforeMove503).every((s) => s.method === 'GET'),
    'no PATCH /cards mutation when guard is 503 during move',
  );

  // Moving within a guarded board succeeds when guard verifies ownership cleanly!
  guardSrv.mode = 'normal';
  const guardedCard = await invokeTool(
    'planka_create_card',
    {
      listId: 'l1',
      name: 'Owned move example-org/platform-repo#2612',
      description: issueCardDescription('example-org/platform-repo#2612', 'maint-a'),
    },
    { slug: 'maint-a', persona: 'main', guard },
  );
  assert.equal(guardedCard.isError, false, guardedCard.text);
  const guardedCardId = String(guardedCard.structuredContent?.id ?? '');
  const verifyCallsBefore = guardSrv.calls.filter((c) => c.op === 'verify').length;
  const allowedMove = await invokeTool(
    'planka_move_card',
    { cardId: guardedCardId, listId: 'l2' },
    { slug: 'maint-a', persona: 'main', guard },
  );
  assert.equal(allowedMove.isError, false, allowedMove.text);
  assert.equal(
    guardSrv.calls.filter((c) => c.op === 'verify').length,
    verifyCallsBefore + 1,
    'planka_move_card on guarded board must call /verify before moving',
  );
});
