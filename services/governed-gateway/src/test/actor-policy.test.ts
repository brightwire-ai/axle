/**
 * Phase 3C tests: `axle.actor.v1` turn-token verification, `403 actor_tenant_mismatch`,
 * declarative `actorPolicies` (Q1 raw+built-in groups, Q2 hub-admin cross-spoke default-true /
 * opt-out false + mandatory audit), `h2` signed upstream propagation, and D5 compat (`h1` + `a1`/`a3`).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject, sign, verify } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { sha256Hex } from '../auth.js';
import { parsePlankaH2Enabled, validatePolicy } from '../config.js';
import {
  HUMAN_PLANKA_JWT_AUDIENCE,
  TENANT_JWT_AUDIENCE,
  TENANT_JWT_ISSUER,
  TenantJwtVerifier,
  TURN_TOKEN_AUDIENCE,
} from '../jwt.js';
import { decideActorPolicy } from '../policy.js';
import { createGateway } from '../server.js';
import { TenantSigner } from '../signing.js';
import type { ActorContext, AuditRecord, PolicyDocument } from '../types.js';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const FIXED_NOW_MS = 1_800_000_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

function mintJwt(
  priv: KeyObject,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: 'EdDSA', typ: 'JWT' },
): string {
  const h = b64(header);
  const p = b64(claims);
  const s = sign(null, Buffer.from(`${h}.${p}`), priv).toString('base64url');
  return `${h}.${p}.${s}`;
}

function baseTurnClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: TENANT_JWT_ISSUER,
    aud: TURN_TOKEN_AUDIENCE,
    ver: TURN_TOKEN_AUDIENCE,
    sub: 'kc-sub-alice',
    tenant: 'alpha',
    realm: 'client-alpha',
    persona: 'engineering',
    actorKind: 'human',
    human: {
      sub: 'kc-sub-alice',
      email: 'alice@example.test',
      idp: 'keycloak',
    },
    groups: ['repo-maintainers', 'Finance Team'],
    roles: ['spoke-users'],
    turnId: 'turn-100',
    msgId: 'msg-200',
    via: 'pulse',
    iat: FIXED_NOW_SEC - 5,
    nbf: FIXED_NOW_SEC - 30,
    exp: FIXED_NOW_SEC + 900,
    jti: 'jti-turn-1',
    ...over,
  };
}

test('TenantJwtVerifier.verifyTurnToken validates axle.actor.v1 claims and fails closed on every defect', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  const verifier = new TenantJwtVerifier([
    publicKey.export({ type: 'spki', format: 'pem' }) as string,
  ]);

  const goodToken = mintJwt(privateKey, baseTurnClaims());
  const ok = verifier.verifyTurnToken(goodToken, FIXED_NOW_MS);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.token.tenant, 'alpha');
    assert.equal(ok.token.realm, 'client-alpha');
    assert.equal(ok.token.persona, 'engineering');
    assert.equal(ok.token.human.subject, 'kc-sub-alice');
    assert.equal(ok.token.human.email, 'alice@example.test');
    assert.deepEqual(ok.token.groups, ['repo-maintainers', 'Finance Team']);
    assert.deepEqual(ok.token.roles, ['spoke-users']);
    assert.equal(ok.token.turnId, 'turn-100');
    assert.equal(ok.token.msgId, 'msg-200');
    assert.equal(ok.token.via, 'pulse');
  }

  // A turn token MUST NOT verify as a Bearer tenant JWT.
  const asBearer = verifier.verify(goodToken, FIXED_NOW_MS);
  assert.equal(asBearer.ok, false);

  // Every fail-closed rejection reason
  const badCases: Array<[string, string, string]> = [
    ['wrong alg', mintJwt(privateKey, baseTurnClaims(), { alg: 'HS256', typ: 'JWT' }), 'alg'],
    ['wrong signature key', mintJwt(otherKey, baseTurnClaims()), 'signature'],
    ['expired', mintJwt(privateKey, baseTurnClaims({ exp: FIXED_NOW_SEC })), 'expired'],
    ['future iat', mintJwt(privateKey, baseTurnClaims({ iat: FIXED_NOW_SEC + 31 })), 'iat'],
    [
      'overlong ttl > 1800s',
      mintJwt(privateKey, baseTurnClaims({ iat: FIXED_NOW_SEC, exp: FIXED_NOW_SEC + 1801 })),
      'lifetime',
    ],
    ['wrong issuer', mintJwt(privateKey, baseTurnClaims({ iss: 'other-issuer' })), 'issuer'],
    ['wrong aud', mintJwt(privateKey, baseTurnClaims({ aud: TENANT_JWT_AUDIENCE })), 'audience'],
    ['wrong ver', mintJwt(privateKey, baseTurnClaims({ ver: 'axle.actor.v2' })), 'version'],
    ['empty jti', mintJwt(privateKey, baseTurnClaims({ jti: '' })), 'jti'],
    [
      'non-human actorKind',
      mintJwt(privateKey, baseTurnClaims({ actorKind: 'autonomous' })),
      'actor-kind',
    ],
    [
      'uppercase email',
      mintJwt(
        privateKey,
        baseTurnClaims({ human: { sub: 'kc-sub-alice', email: 'Alice@example.test' } }),
      ),
      'human',
    ],
    [
      'sub/human.sub mismatch',
      mintJwt(privateKey, baseTurnClaims({ sub: 'kc-sub-other' })),
      'subject',
    ],
    [
      'too many groups (>64)',
      mintJwt(
        privateKey,
        baseTurnClaims({ groups: Array.from({ length: 65 }, (_, i) => `grp-${i}`) }),
      ),
      'groups',
    ],
    [
      'comma in group name',
      mintJwt(privateKey, baseTurnClaims({ groups: ['bad,group'] })),
      'groups',
    ],
    [
      'unknown built-in role',
      mintJwt(privateKey, baseTurnClaims({ roles: ['super-root'] })),
      'roles',
    ],
    ['via=cron rejected', mintJwt(privateKey, baseTurnClaims({ via: 'cron' })), 'via'],
    ['via=heartbeat rejected', mintJwt(privateKey, baseTurnClaims({ via: 'heartbeat' })), 'via'],
    ['bad tenant', mintJwt(privateKey, baseTurnClaims({ tenant: 'BAD_TENANT' })), 'tenant'],
    ['bad realm', mintJwt(privateKey, baseTurnClaims({ realm: 'BAD REALM' })), 'realm'],
    ['bad persona', mintJwt(privateKey, baseTurnClaims({ persona: 'BAD PERSONA' })), 'persona'],
    ['malformed string', 'not-a-jwt', 'malformed'],
  ];

  for (const [label, tok, expectedReason] of badCases) {
    const res = verifier.verifyTurnToken(tok, FIXED_NOW_MS);
    assert.equal(res.ok, false, `expected reject for ${label}`);
    if (!res.ok) assert.equal(res.reason, expectedReason, label);
  }

  const noKeys = new TenantJwtVerifier([]);
  const noKeysRes = noKeys.verifyTurnToken(goodToken, FIXED_NOW_MS);
  assert.deepEqual(noKeysRes, { ok: false, reason: 'no-keys' });
});

test('validatePolicy marks invalid actorPolicies / tenant actor config fail-closed without breaking other tenants', () => {
  const warnings: string[] = [];
  const doc = validatePolicy(
    {
      servers: {
        github: {
          upstream: 'http://mcp-github.platform.svc:8080',
          tools: { github_pull_merge: 'destructive' },
        },
      },
      policySets: {
        good: {
          actorPolicies: [
            {
              servers: ['github'],
              tiers: ['destructive'],
              requireHuman: true,
              allowedGroups: ['release-managers', 'hub-admins'],
              deniedGroups: ['contractors'],
              autonomousCeiling: 'read',
            },
          ],
        },
        badKey: {
          actorPolicies: [{ requireHuman: true, futureUnknownFlag: true }],
        },
        badCeiling: {
          actorPolicies: [{ autonomousCeiling: 'super-admin' }],
        },
      },
      tenants: {
        alpha: {
          policySet: 'good',
          servers: ['github'],
          allowHubAdmins: false,
          requiredGroups: ['legal-staff'],
        },
        beta: { policySet: 'badKey', servers: ['github'] },
        gamma: { policySet: 'good', servers: ['github'], allowHubAdmins: 'yes' },
      },
    },
    (w) => warnings.push(w),
  );

  assert.equal(doc.policySets.good?.actorPoliciesError, undefined);
  assert.ok(doc.policySets.badKey?.actorPoliciesError?.includes('futureUnknownFlag'));
  assert.ok(doc.policySets.badCeiling?.actorPoliciesError?.includes('autonomousCeiling'));
  assert.equal(doc.tenants.alpha?.actorConfigError, undefined);
  assert.ok(doc.tenants.gamma?.actorConfigError?.includes('allowHubAdmins'));
  assert.equal(warnings.length, 3);

  const humanCtx: ActorContext = {
    actorKind: 'human',
    subject: 'u1',
    email: 'u1@example.test',
    realm: 'client-beta',
    groups: ['release-managers'],
    roles: ['spoke-admins'],
    isHubAdmin: false,
    hubAdminCrossSpoke: false,
  };
  const badSetDecision = decideActorPolicy(
    doc,
    'beta',
    'github',
    'github_pull_merge',
    'destructive',
    humanCtx,
  );
  assert.equal(badSetDecision.ok, false);
  if (!badSetDecision.ok) assert.equal(badSetDecision.code, 'unreadable_policy');

  const badTenantDecision = decideActorPolicy(
    doc,
    'gamma',
    'github',
    'github_pull_merge',
    'destructive',
    humanCtx,
  );
  assert.equal(badTenantDecision.ok, false);
  if (!badTenantDecision.ok) assert.equal(badTenantDecision.code, 'unreadable_policy');
});

test('decideActorPolicy enforces requireHuman, autonomousCeiling, Q1 groups/roles, deniedGroups precedence, and Q2 hub-admin override', () => {
  const doc: PolicyDocument = {
    servers: {
      github: {
        upstream: 'http://mcp-github.platform.svc:8080',
        tools: {
          github_get_file: 'read',
          github_create_comment: 'write',
          github_pull_merge: 'destructive',
        },
      },
    },
    policySets: {
      strict: {
        actorPolicies: [
          {
            servers: ['github'],
            autonomousCeiling: 'read',
          },
          {
            servers: ['github'],
            tools: ['github_pull_merge'],
            requireHuman: true,
            allowedGroups: ['release-managers', 'spoke-admins'],
            deniedGroups: ['blocked-users'],
          },
          {
            servers: ['github'],
            tools: ['github_create_comment'],
            allowedRoles: ['spoke-admins'],
            deniedGroups: ['hub-admins'],
          },
        ],
      },
    },
    tenants: {
      ops: { policySet: 'strict', servers: ['github'] },
      legal: { policySet: 'strict', servers: ['github'], allowHubAdmins: false },
    },
  };

  const autonomous: ActorContext = {
    actorKind: 'autonomous',
    groups: [],
    roles: [],
    isHubAdmin: false,
    hubAdminCrossSpoke: false,
    dropReason: 'missing',
  };
  assert.deepEqual(decideActorPolicy(doc, 'ops', 'github', 'github_get_file', 'read', autonomous), {
    ok: true,
  });
  const autoWrite = decideActorPolicy(
    doc,
    'ops',
    'github',
    'github_create_comment',
    'write',
    autonomous,
  );
  assert.equal(autoWrite.ok, false);
  if (!autoWrite.ok) assert.equal(autoWrite.code, 'autonomous_ceiling');

  // Q1: raw IdP group matches directly
  const rawGroupHuman: ActorContext = {
    actorKind: 'human',
    subject: 'u-rel',
    email: 'rel@example.test',
    realm: 'client-ops',
    groups: ['release-managers'],
    roles: ['spoke-users'],
    isHubAdmin: false,
    hubAdminCrossSpoke: false,
  };
  assert.deepEqual(
    decideActorPolicy(doc, 'ops', 'github', 'github_pull_merge', 'destructive', rawGroupHuman),
    { ok: true },
  );

  // Q1: built-in role matches allowedGroups too
  const spokeAdmin: ActorContext = {
    ...rawGroupHuman,
    groups: [],
    roles: ['spoke-admins'],
  };
  assert.deepEqual(
    decideActorPolicy(doc, 'ops', 'github', 'github_pull_merge', 'destructive', spokeAdmin),
    { ok: true },
  );

  // Q1: deniedGroups wins over allowedGroups
  const deniedHuman: ActorContext = {
    ...rawGroupHuman,
    groups: ['release-managers', 'blocked-users'],
  };
  const deniedRes = decideActorPolicy(
    doc,
    'ops',
    'github',
    'github_pull_merge',
    'destructive',
    deniedHuman,
  );
  assert.equal(deniedRes.ok, false);
  if (!deniedRes.ok) assert.equal(deniedRes.code, 'group_denied');

  // Q2: hub-admin satisfies allowedGroups on standard spoke with hubAdminOverride=true
  const hubAdmin: ActorContext = {
    actorKind: 'human',
    subject: 'u-hub',
    email: 'hub-admin@example.test',
    realm: 'hub',
    groups: [],
    roles: ['hub-admins'],
    isHubAdmin: true,
    hubAdminCrossSpoke: true,
  };
  assert.deepEqual(
    decideActorPolicy(doc, 'ops', 'github', 'github_pull_merge', 'destructive', hubAdmin),
    { ok: true, hubAdminOverride: true },
  );

  // Q2: deniedGroups explicitly naming hub-admins STILL denies hub-admin
  const hubDenied = decideActorPolicy(
    doc,
    'ops',
    'github',
    'github_create_comment',
    'write',
    hubAdmin,
  );
  assert.equal(hubDenied.ok, false);
  if (!hubDenied.ok) assert.equal(hubDenied.code, 'group_denied');

  // Q2: confidential spoke with allowHubAdmins=false does NOT grant hub-admin override
  const legalDenied = decideActorPolicy(
    doc,
    'legal',
    'github',
    'github_pull_merge',
    'destructive',
    hubAdmin,
  );
  assert.equal(legalDenied.ok, false);
  if (!legalDenied.ok) assert.equal(legalDenied.code, 'group_not_allowed');
});

test('HTTP E2E: turn-token verification, 403 actor_tenant_mismatch, actorPolicies, tools/list visibility, h2 signing, and D5 compat', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  let lastUpstreamHeaders: http.IncomingHttpHeaders = {};
  const upstream = http.createServer((req, res) => {
    lastUpstreamHeaders = req.headers;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (parsed.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: {
              tools: [
                { name: 'github_get_file' },
                { name: 'github_create_comment' },
                { name: 'github_pull_merge' },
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
          id: parsed.id,
          result: { content: [{ type: 'text', text: '{"ok":true}' }] },
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upPort = (upstream.address() as { port: number }).port;

  const audits: AuditRecord[] = [];
  const verifier = new TenantJwtVerifier([pubPem]);
  const signer = new TenantSigner(privPem);
  const ALPHA_TOK = 'EXAMPLE-alpha-token-0123456789abcdef';
  const LEGAL_TOK = 'EXAMPLE-legal-token-0123456789abcdef';
  const GUARDED_TOK = 'EXAMPLE-guarded-token-0123456789abcd';
  const HUB_TOK = 'EXAMPLE-hub-token-0123456789abcdef01';
  const ENTRA_USER = '00000000-0000-0000-0000-0000000000a1';

  const policy: PolicyDocument = {
    servers: {
      github: {
        upstream: `http://127.0.0.1:${upPort}`,
        tools: {
          github_get_file: 'read',
          github_create_comment: 'write',
          github_pull_merge: 'destructive',
        },
      },
      planka: {
        upstream: `http://127.0.0.1:${upPort}`,
        tools: { planka_create_comment: 'write' },
      },
      sharepoint: {
        upstream: `http://127.0.0.1:${upPort}`,
        tools: { sharepoint_get_doc: 'read' },
      },
    },
    policySets: {
      standard: {
        defaultDecision: 'deny',
        tiers: {
          read: { decision: 'allow' },
          write: { decision: 'allow' },
          destructive: { decision: 'allow' },
        },
        actorPolicies: [
          {
            servers: ['github'],
            autonomousCeiling: 'read',
          },
          {
            servers: ['github'],
            tools: ['github_pull_merge'],
            requireHuman: true,
            allowedGroups: ['release-managers'],
          },
        ],
      },
    },
    tenants: {
      alpha: {
        policySet: 'standard',
        servers: ['github', 'planka', 'sharepoint'],
        personas: ['engineering', 'main'],
        actorPassthrough: true,
        rateLimitPerMinute: 1000,
      },
      legal: {
        policySet: 'standard',
        servers: ['github'],
        personas: ['counsel'],
        allowHubAdmins: false,
        rateLimitPerMinute: 1000,
      },
      guarded: {
        policySet: 'standard',
        servers: ['github'],
        personas: ['engineering'],
        realm: 'custom-guarded',
        requiredGroups: ['guarded-members'],
        rateLimitPerMinute: 1000,
      },
      hub: {
        policySet: 'standard',
        servers: ['github', 'planka'],
        personas: ['reviewer'],
        rateLimitPerMinute: 1000,
      },
    },
  };

  const handle = createGateway({
    policy: () => policy,
    tokens: () => ({
      alpha: { sha256: sha256Hex(ALPHA_TOK) },
      legal: { sha256: sha256Hex(LEGAL_TOK) },
      guarded: { sha256: sha256Hex(GUARDED_TOK) },
      hub: { sha256: sha256Hex(HUB_TOK) },
    }),
    audit: { write: (r) => audits.push(r) },
    signer,
    jwt: () => verifier,
    now: () => FIXED_NOW_MS,
    runtimePersonas: () => ['marketing'],
  });
  const gateway = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()));
  const gPort = (gateway.address() as { port: number }).port;

  const callTool = (
    server: string,
    token: string,
    tool: string,
    extraHeaders: Record<string, string> = {},
  ) =>
    fetch(`http://127.0.0.1:${gPort}/mcp/${server}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...extraHeaders,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: {} },
      }),
    });

  try {
    // 1. tools/list with NO turn token (startup autonomous discovery) MUST still expose human-gated tools.
    const listRes = await fetch(`http://127.0.0.1:${gPort}/mcp/github`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ALPHA_TOK}`,
        'content-type': 'application/json',
        'x-axle-persona': 'engineering',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(listBody.result.tools.map((t) => t.name).sort(), [
      'github_create_comment',
      'github_get_file',
      'github_pull_merge',
    ]);

    // 2. Valid human turn token + persona -> allowed, signed v2 + h2, forged caller headers stripped.
    audits.length = 0;
    const validTurn = mintJwt(
      privateKey,
      baseTurnClaims({
        groups: ['zeta-team', 'release-managers'],
      }),
    );
    const okHuman = await callTool('github', ALPHA_TOK, 'github_pull_merge', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': validTurn,
      'x-axle-human-subject': 'forged-sub',
      'x-axle-human-email': 'forged@evil.test',
      'x-axle-actor-kind': 'autonomous',
      'x-axle-turn-id': 'forged-turn',
    });
    assert.equal(okHuman.status, 200);
    assert.equal(lastUpstreamHeaders['x-axle-turn-token'], undefined);
    assert.equal(lastUpstreamHeaders['x-axle-actor-kind'], 'human');
    assert.equal(lastUpstreamHeaders['x-axle-human-subject'], 'kc-sub-alice');
    assert.equal(lastUpstreamHeaders['x-axle-human-email'], 'alice@example.test');
    assert.equal(lastUpstreamHeaders['x-axle-human-groups'], 'release-managers,zeta-team');
    assert.equal(lastUpstreamHeaders['x-axle-turn-id'], 'turn-100');
    assert.ok(String(lastUpstreamHeaders['x-axle-tenant-signature']).startsWith('v2.'));
    const h2Parts = String(lastUpstreamHeaders['x-axle-human-signature']).split('.');
    assert.equal(h2Parts[0], 'h2');
    const h2Payload = `alpha\nhuman\nkc-sub-alice\nalice@example.test\nrelease-managers,zeta-team\nturn-100\n${lastUpstreamHeaders['x-axle-request-id']}\n${h2Parts[1]}`;
    assert.equal(
      verify(
        null,
        Buffer.from(h2Payload, 'utf8'),
        publicKey,
        Buffer.from(h2Parts[2] ?? '', 'base64url'),
      ),
      true,
    );
    assert.equal(audits.at(-1)?.actorKind, 'human');
    assert.equal(audits.at(-1)?.humanSubject, 'kc-sub-alice');
    assert.equal(audits.at(-1)?.humanEmail, 'alice@example.test');
    assert.equal(audits.at(-1)?.humanRealm, 'client-alpha');
    assert.equal(audits.at(-1)?.humanGroupsCount, 2);
    assert.equal(audits.at(-1)?.turnId, 'turn-100');
    assert.equal(audits.at(-1)?.via, 'pulse');

    // 3. Autonomous read allowed with signed h2 autonomous; autonomous write denied 403 actor_policy_denied.
    audits.length = 0;
    const autoRead = await callTool('github', ALPHA_TOK, 'github_get_file', {
      'x-axle-persona': 'engineering',
      'x-axle-human-subject': 'forged',
      'x-axle-human-email': 'forged@evil.test',
    });
    assert.equal(autoRead.status, 200);
    assert.equal(lastUpstreamHeaders['x-axle-actor-kind'], 'autonomous');
    assert.equal(lastUpstreamHeaders['x-axle-human-subject'], undefined);
    assert.equal(lastUpstreamHeaders['x-axle-human-email'], undefined);
    const autoH2 = String(lastUpstreamHeaders['x-axle-human-signature']).split('.');
    assert.equal(autoH2[0], 'h2');
    const autoPayload = `alpha\nautonomous\n\n\n\n\n${lastUpstreamHeaders['x-axle-request-id']}\n${autoH2[1]}`;
    assert.equal(
      verify(
        null,
        Buffer.from(autoPayload, 'utf8'),
        publicKey,
        Buffer.from(autoH2[2] ?? '', 'base64url'),
      ),
      true,
    );
    assert.equal(audits.at(-1)?.actorKind, 'autonomous');
    assert.equal(audits.at(-1)?.actorDroppedReason, 'missing');

    // 4. Spawned worker, cron, heartbeat, expired, bad-sig, persona-mismatch all drop to autonomous and get denied on requireHuman tool!
    const dropCases: Array<[Record<string, string>, string]> = [
      [
        {
          'x-axle-persona': 'engineering',
          'x-axle-turn-token': validTurn,
          'x-axle-origin-persona': 'main',
        },
        'spawned-worker',
      ],
      [
        {
          'x-axle-persona': 'engineering',
          'x-axle-turn-token': validTurn,
          'x-axle-turn': 'v1;via=cron;persona=engineering;turn=c1;approver=ops-admin',
        },
        'cron',
      ],
      [
        {
          'x-axle-persona': 'engineering',
          'x-axle-turn-token': validTurn,
          'x-axle-turn': 'v1;via=heartbeat;persona=engineering',
        },
        'heartbeat',
      ],
      [
        {
          'x-axle-persona': 'engineering',
          'x-axle-turn-token': mintJwt(privateKey, baseTurnClaims({ exp: FIXED_NOW_SEC - 10 })),
        },
        'expired',
      ],
      [{ 'x-axle-persona': 'engineering', 'x-axle-turn-token': 'bad.jwt.token' }, 'malformed'],
      [{ 'x-axle-persona': 'main', 'x-axle-turn-token': validTurn }, 'persona-mismatch'],
    ];
    for (const [hdrs, expectedDrop] of dropCases) {
      audits.length = 0;
      const r = await callTool('github', ALPHA_TOK, 'github_pull_merge', hdrs);
      assert.equal(r.status, 403, expectedDrop);
      const j = (await r.json()) as {
        error: { code: number; data: { type: string; code: string } };
      };
      assert.equal(j.error.code, -32017, expectedDrop);
      assert.equal(j.error.data.type, 'actor_policy_denied', expectedDrop);
      assert.equal(audits.at(-1)?.actorKind, 'autonomous', expectedDrop);
      assert.equal(audits.at(-1)?.actorDroppedReason, expectedDrop, expectedDrop);
      assert.equal(audits.at(-1)?.decision, 'deny:actor-policy', expectedDrop);
    }

    // 5. Cross-tenant / cross-realm hard boundary: 403 actor_tenant_mismatch (-32016)
    audits.length = 0;
    const foreignTurn = mintJwt(
      privateKey,
      baseTurnClaims({ tenant: 'beta', realm: 'client-beta', persona: 'engineering' }),
    );
    const foreignRes = await callTool('github', ALPHA_TOK, 'github_get_file', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': foreignTurn,
    });
    assert.equal(foreignRes.status, 403);
    const foreignJson = (await foreignRes.json()) as {
      error: { code: number; data: { type: string } };
    };
    assert.equal(foreignJson.error.code, -32016);
    assert.equal(foreignJson.error.data.type, 'actor_tenant_mismatch');
    assert.equal(audits.at(-1)?.decision, 'deny:actor-tenant-mismatch');

    // Custom realm + requiredGroups on `guarded` tenant
    const missingReqGroup = mintJwt(
      privateKey,
      baseTurnClaims({ tenant: 'guarded', realm: 'custom-guarded', groups: ['other-group'] }),
    );
    const missingReqRes = await callTool('github', GUARDED_TOK, 'github_get_file', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': missingReqGroup,
    });
    assert.equal(missingReqRes.status, 403);
    assert.equal(
      ((await missingReqRes.json()) as { error: { data: { type: string } } }).error.data.type,
      'actor_tenant_mismatch',
    );

    const hasReqGroup = mintJwt(
      privateKey,
      baseTurnClaims({ tenant: 'guarded', realm: 'custom-guarded', groups: ['guarded-members'] }),
    );
    const hasReqRes = await callTool('github', GUARDED_TOK, 'github_get_file', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': hasReqGroup,
    });
    assert.equal(hasReqRes.status, 200);

    // 6. Q2 hub-admins cross-spoke: allowed on standard spoke (audited hubAdminCrossSpoke + hubAdminOverride),
    //    hard 403 actor_tenant_mismatch on confidential spoke (`allowHubAdmins: false`, still audited hubAdminCrossSpoke).
    audits.length = 0;
    const hubAdminTurn = mintJwt(
      privateKey,
      baseTurnClaims({
        tenant: 'hub',
        realm: 'hub',
        persona: 'engineering',
        groups: [],
        roles: ['hub-admins'],
      }),
    );
    const crossOk = await callTool('github', ALPHA_TOK, 'github_pull_merge', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': hubAdminTurn,
    });
    assert.equal(crossOk.status, 200);
    assert.equal(audits.at(-1)?.hubAdminCrossSpoke, true);
    assert.equal(audits.at(-1)?.hubAdminOverride, true);

    // Hub-admin turn token minted specifically for alpha works on alpha when allowHubAdmins !== false.
    audits.length = 0;
    const hubAdminForAlpha = mintJwt(
      privateKey,
      baseTurnClaims({
        tenant: 'alpha',
        realm: 'hub',
        persona: 'engineering',
        groups: [],
        roles: ['hub-admins'],
      }),
    );
    const alphaScopedOk = await callTool('github', ALPHA_TOK, 'github_pull_merge', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': hubAdminForAlpha,
    });
    assert.equal(alphaScopedOk.status, 200);
    assert.equal(audits.at(-1)?.hubAdminCrossSpoke, true);
    assert.equal(audits.at(-1)?.hubAdminOverride, true);

    // Hub-admin turn token minted for spoke `beta` MUST NOT replay on spoke `alpha` -> 403 actor_tenant_mismatch.
    audits.length = 0;
    const hubAdminForBeta = mintJwt(
      privateKey,
      baseTurnClaims({
        tenant: 'beta',
        realm: 'hub',
        persona: 'engineering',
        groups: [],
        roles: ['hub-admins'],
      }),
    );
    const replayBlocked = await callTool('github', ALPHA_TOK, 'github_get_file', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': hubAdminForBeta,
    });
    assert.equal(replayBlocked.status, 403);
    const replayJson = (await replayBlocked.json()) as {
      error: { code: number; data: { type: string } };
    };
    assert.equal(replayJson.error.code, -32016);
    assert.equal(replayJson.error.data.type, 'actor_tenant_mismatch');
    assert.equal(audits.at(-1)?.hubAdminCrossSpoke, true);
    assert.equal(audits.at(-1)?.decision, 'deny:actor-tenant-mismatch');

    audits.length = 0;
    const hubAdminForLegal = mintJwt(
      privateKey,
      baseTurnClaims({
        tenant: 'hub',
        realm: 'hub',
        persona: 'counsel',
        groups: [],
        roles: ['hub-admins'],
      }),
    );
    const legalBlocked = await callTool('github', LEGAL_TOK, 'github_get_file', {
      'x-axle-persona': 'counsel',
      'x-axle-turn-token': hubAdminForLegal,
    });
    assert.equal(legalBlocked.status, 403);
    const legalJson = (await legalBlocked.json()) as {
      error: { code: number; data: { type: string } };
    };
    assert.equal(legalJson.error.code, -32016);
    assert.equal(legalJson.error.data.type, 'actor_tenant_mismatch');
    assert.equal(audits.at(-1)?.hubAdminCrossSpoke, true);
    assert.equal(audits.at(-1)?.decision, 'deny:actor-tenant-mismatch');

    // 7. D5 compat: legacy h1 HUMAN_PLANKA_JWT_AUDIENCE -> planka keeps h1; non-h1 calls to planka
    //    stay off h2 (and omit unsigned x-axle-actor-kind) by default while plankaH2Enabled is false.
    const h1Jwt = mintJwt(privateKey, {
      iss: TENANT_JWT_ISSUER,
      aud: HUMAN_PLANKA_JWT_AUDIENCE,
      sub: 'tenant:hub',
      slug: 'hub',
      iat: FIXED_NOW_SEC,
      nbf: FIXED_NOW_SEC - 30,
      exp: FIXED_NOW_SEC + 900,
      jti: 'jti-h1',
      human: { sub: 'kc-hub-admin', email: 'admin@example.test' },
    });
    const plankaH1 = await callTool('planka', h1Jwt, 'planka_create_comment');
    assert.equal(plankaH1.status, 200);
    assert.ok(String(lastUpstreamHeaders['x-axle-human-signature']).startsWith('h1.'));
    assert.equal(lastUpstreamHeaders['x-axle-human-subject'], 'kc-hub-admin');

    const plankaAuto = await callTool('planka', HUB_TOK, 'planka_create_comment');
    assert.equal(plankaAuto.status, 200);
    assert.equal(lastUpstreamHeaders['x-axle-actor-kind'], undefined);
    assert.equal(lastUpstreamHeaders['x-axle-human-signature'], undefined);

    const plankaHumanDefaultOff = await callTool('planka', ALPHA_TOK, 'planka_create_comment', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': mintJwt(privateKey, baseTurnClaims({ turnId: 'planka-turn-1' })),
    });
    assert.equal(plankaHumanDefaultOff.status, 200);
    assert.equal(lastUpstreamHeaders['x-axle-actor-kind'], undefined);
    assert.equal(lastUpstreamHeaders['x-axle-human-signature'], undefined);
    assert.equal(lastUpstreamHeaders['x-axle-human-subject'], undefined);

    // 8. D5 compat: Teams a3 passthrough to sharepoint keeps a3 + x-axle-turn-id untouched;
    //    when a verified axle.actor.v1 human turn token with a distinct turnId is also present,
    //    a3 keeps x-axle-turn-id = b.turn while h2 emits x-axle-human-turn-id = actorCtx.turnId
    //    and signs h2 over actorCtx.turnId so BOTH a3 and h2 verify cleanly!
    const spTurn = `v1;via=delegated;persona=marketing;turn=run-99;msg=m-12;exp=${FIXED_NOW_MS + 60_000}`;
    const spRes = await callTool('sharepoint', ALPHA_TOK, 'sharepoint_get_doc', {
      'x-axle-persona': 'marketing',
      'x-axle-actor': ENTRA_USER,
      'x-axle-turn': spTurn,
    });
    assert.equal(spRes.status, 200);
    assert.equal(lastUpstreamHeaders['x-axle-actor'], ENTRA_USER);
    assert.equal(lastUpstreamHeaders['x-axle-turn-id'], 'run-99');
    assert.equal(lastUpstreamHeaders['x-axle-human-turn-id'], undefined);
    assert.ok(String(lastUpstreamHeaders['x-axle-actor-signature']).startsWith('a3.'));

    const spHumanTurn = mintJwt(
      privateKey,
      baseTurnClaims({ persona: 'marketing', turnId: 'signed-turn-77', groups: ['eng'] }),
    );
    const spBothRes = await callTool('sharepoint', ALPHA_TOK, 'sharepoint_get_doc', {
      'x-axle-persona': 'marketing',
      'x-axle-actor': ENTRA_USER,
      'x-axle-turn': spTurn,
      'x-axle-turn-token': spHumanTurn,
    });
    assert.equal(spBothRes.status, 200);
    // a3's x-axle-turn-id MUST NOT be overwritten, and its a3 signature MUST still verify over run-99!
    assert.equal(lastUpstreamHeaders['x-axle-turn-id'], 'run-99');
    assert.equal(lastUpstreamHeaders['x-axle-human-turn-id'], 'signed-turn-77');
    const spA3 = String(lastUpstreamHeaders['x-axle-actor-signature']).split('.');
    assert.equal(spA3[0], 'a3');
    const spA3Payload = `alpha\n${ENTRA_USER}\n${lastUpstreamHeaders['x-axle-request-id']}\n${spA3[1]}\nmarketing\ndelegated\nrun-99\nm-12`;
    assert.equal(
      verify(
        null,
        Buffer.from(spA3Payload, 'utf8'),
        publicKey,
        Buffer.from(spA3[2] ?? '', 'base64url'),
      ),
      true,
    );
    const spH2 = String(lastUpstreamHeaders['x-axle-human-signature']).split('.');
    assert.equal(spH2[0], 'h2');
    const spH2Payload = `alpha\nhuman\nkc-sub-alice\nalice@example.test\neng\nsigned-turn-77\n${lastUpstreamHeaders['x-axle-request-id']}\n${spH2[1]}`;
    assert.equal(
      verify(
        null,
        Buffer.from(spH2Payload, 'utf8'),
        publicKey,
        Buffer.from(spH2[2] ?? '', 'base64url'),
      ),
      true,
    );

    // When a3 and h2 share the same turnId, keep emitting x-axle-turn-id only (no x-axle-human-turn-id).
    const spSameTurn = mintJwt(
      privateKey,
      baseTurnClaims({ persona: 'marketing', turnId: 'run-99', groups: ['eng'] }),
    );
    const spSameRes = await callTool('sharepoint', ALPHA_TOK, 'sharepoint_get_doc', {
      'x-axle-persona': 'marketing',
      'x-axle-actor': ENTRA_USER,
      'x-axle-turn': spTurn,
      'x-axle-turn-token': spSameTurn,
    });
    assert.equal(spSameRes.status, 200);
    assert.equal(lastUpstreamHeaders['x-axle-turn-id'], 'run-99');
    assert.equal(lastUpstreamHeaders['x-axle-human-turn-id'], undefined);
    const spSameH2 = String(lastUpstreamHeaders['x-axle-human-signature']).split('.');
    assert.equal(spSameH2[0], 'h2');
    const spSameH2Payload = `alpha\nhuman\nkc-sub-alice\nalice@example.test\neng\nrun-99\n${lastUpstreamHeaders['x-axle-request-id']}\n${spSameH2[1]}`;
    assert.equal(
      verify(
        null,
        Buffer.from(spSameH2Payload, 'utf8'),
        publicKey,
        Buffer.from(spSameH2[2] ?? '', 'base64url'),
      ),
      true,
    );
  } finally {
    upstream.close();
    gateway.close();
  }
});

test('plankaH2Enabled opt-in toggle emits h2 to planka while keeping sign H1-only and legacy h1 intact', async () => {
  assert.equal(parsePlankaH2Enabled({}), false);
  assert.equal(parsePlankaH2Enabled({ GOVERNED_GATEWAY_PLANKA_H2_ENABLED: 'false' }), false);
  assert.equal(parsePlankaH2Enabled({ GOVERNED_GATEWAY_PLANKA_H2_ENABLED: '1' }), false);
  assert.equal(parsePlankaH2Enabled({ GOVERNED_GATEWAY_PLANKA_H2_ENABLED: 'true' }), true);

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const signer = new TenantSigner(privPem);
  const verifier = new TenantJwtVerifier([pubPem]);

  let lastUpstreamHeaders: http.IncomingHttpHeaders = {};
  const upstream = http.createServer((req, res) => {
    lastUpstreamHeaders = req.headers;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const uPort = (upstream.address() as { port: number }).port;

  const ALPHA_TOK = 'tok-alpha-planka-h2';
  const HUB_TOK = 'tok-hub-planka-h2';
  const policy: PolicyDocument = {
    servers: {
      planka: {
        upstream: `http://127.0.0.1:${uPort}`,
        tools: { planka_create_comment: 'write' },
      },
      sign: {
        upstream: `http://127.0.0.1:${uPort}`,
        tools: { sign_status: 'read' },
      },
    },
    policySets: {
      standard: {
        defaultDecision: 'deny',
        tiers: {
          read: { decision: 'allow' },
          write: { decision: 'allow' },
        },
      },
    },
    tenants: {
      alpha: {
        policySet: 'standard',
        servers: ['planka', 'sign'],
        personas: ['engineering'],
        rateLimitPerMinute: 1000,
      },
      hub: {
        policySet: 'standard',
        servers: ['planka', 'sign'],
        personas: ['reviewer'],
        rateLimitPerMinute: 1000,
      },
    },
  };

  const handle = createGateway({
    policy: () => policy,
    tokens: () => ({
      alpha: { sha256: sha256Hex(ALPHA_TOK) },
      hub: { sha256: sha256Hex(HUB_TOK) },
    }),
    audit: { write: () => {} },
    signer,
    jwt: () => verifier,
    now: () => FIXED_NOW_MS,
    plankaH2Enabled: true,
  });
  const gateway = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()));
  const gPort = (gateway.address() as { port: number }).port;

  const callTool = (
    server: string,
    token: string,
    tool: string,
    extraHeaders: Record<string, string> = {},
  ) =>
    fetch(`http://127.0.0.1:${gPort}/mcp/${server}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...extraHeaders,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: {} },
      }),
    });

  try {
    // 1. planka receives signed v2 + h2 human when plankaH2Enabled is true
    const humanTurn = mintJwt(
      privateKey,
      baseTurnClaims({ persona: 'engineering', turnId: 'planka-h2-turn', groups: ['ops', 'eng'] }),
    );
    const plankaHuman = await callTool('planka', ALPHA_TOK, 'planka_create_comment', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': humanTurn,
    });
    assert.equal(plankaHuman.status, 200);
    assert.ok(String(lastUpstreamHeaders['x-axle-tenant-signature']).startsWith('v2.'));
    assert.equal(lastUpstreamHeaders['x-axle-actor-kind'], 'human');
    assert.equal(lastUpstreamHeaders['x-axle-human-subject'], 'kc-sub-alice');
    assert.equal(lastUpstreamHeaders['x-axle-human-email'], 'alice@example.test');
    assert.equal(lastUpstreamHeaders['x-axle-human-groups'], 'eng,ops');
    assert.equal(lastUpstreamHeaders['x-axle-turn-id'], 'planka-h2-turn');
    const h2Human = String(lastUpstreamHeaders['x-axle-human-signature']).split('.');
    assert.equal(h2Human[0], 'h2');
    const h2HumanPayload = `alpha\nhuman\nkc-sub-alice\nalice@example.test\neng,ops\nplanka-h2-turn\n${lastUpstreamHeaders['x-axle-request-id']}\n${h2Human[1]}`;
    assert.equal(
      verify(
        null,
        Buffer.from(h2HumanPayload, 'utf8'),
        publicKey,
        Buffer.from(h2Human[2] ?? '', 'base64url'),
      ),
      true,
    );

    // 2. planka receives signed h2 autonomous when no turn token is present
    const plankaAuto = await callTool('planka', HUB_TOK, 'planka_create_comment');
    assert.equal(plankaAuto.status, 200);
    assert.equal(lastUpstreamHeaders['x-axle-actor-kind'], 'autonomous');
    const h2Auto = String(lastUpstreamHeaders['x-axle-human-signature']).split('.');
    assert.equal(h2Auto[0], 'h2');
    const h2AutoPayload = `hub\nautonomous\n\n\n\n\n${lastUpstreamHeaders['x-axle-request-id']}\n${h2Auto[1]}`;
    assert.equal(
      verify(
        null,
        Buffer.from(h2AutoPayload, 'utf8'),
        publicKey,
        Buffer.from(h2Auto[2] ?? '', 'base64url'),
      ),
      true,
    );

    // 3. Legacy HUMAN_PLANKA_JWT_AUDIENCE still emits h1 even when plankaH2Enabled is true
    const h1Jwt = mintJwt(privateKey, {
      iss: TENANT_JWT_ISSUER,
      aud: HUMAN_PLANKA_JWT_AUDIENCE,
      sub: 'tenant:hub',
      slug: 'hub',
      iat: FIXED_NOW_SEC,
      nbf: FIXED_NOW_SEC - 30,
      exp: FIXED_NOW_SEC + 900,
      jti: 'jti-h1-optin',
      human: { sub: 'kc-hub-admin', email: 'admin@example.test' },
    });
    const plankaH1 = await callTool('planka', h1Jwt, 'planka_create_comment');
    assert.equal(plankaH1.status, 200);
    assert.ok(String(lastUpstreamHeaders['x-axle-human-signature']).startsWith('h1.'));
    assert.equal(lastUpstreamHeaders['x-axle-human-subject'], 'kc-hub-admin');

    // 4. 'sign' remains H1-only even when plankaH2Enabled is true
    const signCall = await callTool('sign', ALPHA_TOK, 'sign_status', {
      'x-axle-persona': 'engineering',
      'x-axle-turn-token': humanTurn,
    });
    assert.equal(signCall.status, 200);
    assert.equal(lastUpstreamHeaders['x-axle-actor-kind'], undefined);
    assert.equal(lastUpstreamHeaders['x-axle-human-signature'], undefined);
    assert.equal(lastUpstreamHeaders['x-axle-human-subject'], undefined);
  } finally {
    upstream.close();
    gateway.close();
  }
});
