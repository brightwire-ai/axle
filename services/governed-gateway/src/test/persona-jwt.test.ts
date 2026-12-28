/**
 * RS31 Per-Persona Ed25519 JWT tests for governed-gateway:
 * - TenantJwtVerifier verification for `axle-governed-gateway-persona`
 * - TenantAuthenticator.resolveAny persona propagation
 * - validatePolicy validation of `requirePersonaJwt`
 * - End-to-end HTTP enforcement: binding, mismatch 403, live-roster retirement,
 *   `requirePersonaJwt` (default false vs true), and `personaBound` audit field.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { sha256Hex, TenantAuthenticator } from '../auth.js';
import { validatePolicy } from '../config.js';
import {
  HUMAN_PLANKA_JWT_AUDIENCE,
  TENANT_JWT_AUDIENCE,
  TENANT_JWT_ISSUER,
  TENANT_PERSONA_JWT_AUDIENCE,
  TenantJwtVerifier,
} from '../jwt.js';
import { createGateway } from '../server.js';
import { TenantSigner } from '../signing.js';
import type { AuditRecord, PolicyDocument } from '../types.js';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = 1_800_000_000_000;

function mint(priv: import('node:crypto').KeyObject, claims: Record<string, unknown>) {
  const h = b64({ alg: 'EdDSA', typ: 'JWT' });
  const p = b64(claims);
  const s = sign(null, Buffer.from(`${h}.${p}`), priv).toString('base64url');
  return `${h}.${p}.${s}`;
}

function personaClaims(slug: string, persona: string, over: Record<string, unknown> = {}) {
  return {
    iss: TENANT_JWT_ISSUER,
    aud: TENANT_PERSONA_JWT_AUDIENCE,
    sub: `tenant:${slug}:persona:${persona}`,
    slug,
    persona,
    iat: now / 1000 - 10,
    nbf: now / 1000 - 40,
    exp: now / 1000 + 1790,
    jti: 'j-persona-1',
    ...over,
  };
}

test('TenantJwtVerifier verifies per-persona Ed25519 JWTs and rejects bad sub, persona, lifetime, jti, or smuggled claims', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const verifier = new TenantJwtVerifier([
    publicKey.export({ type: 'spki', format: 'pem' }) as string,
  ]);

  const ok = verifier.verify(mint(privateKey, personaClaims('canary', 'engineering')), now);
  assert.deepEqual(ok, {
    ok: true,
    slug: 'canary',
    persona: 'engineering',
    jti: 'j-persona-1',
    exp: now / 1000 + 1790,
  });

  // Auth wrapper propagates persona onto AuthResult.
  const auth = new TenantAuthenticator({});
  assert.deepEqual(
    auth.resolveAny(
      `Bearer ${mint(privateKey, personaClaims('canary', 'engineering'))}`,
      verifier,
      now,
    ),
    {
      slug: 'canary',
      mode: 'jwt',
      jti: 'j-persona-1',
      persona: 'engineering',
    },
  );

  // Fail-closed rejections.
  const badCases: Array<[string, Record<string, unknown>, string]> = [
    ['missing persona', { persona: undefined }, 'jwt-persona'],
    ['invalid persona shape', { persona: 'Bad Persona!' }, 'jwt-persona'],
    ['subject missing persona suffix', { sub: 'tenant:canary' }, 'jwt-subject'],
    ['subject persona mismatch', { sub: 'tenant:canary:persona:other' }, 'jwt-subject'],
    ['lifetime > 1800s', { iat: now / 1000, exp: now / 1000 + 1801 }, 'jwt-persona'],
    ['future iat beyond skew', { iat: now / 1000 + 31, exp: now / 1000 + 600 }, 'jwt-persona'],
    ['empty jti', { jti: '' }, 'jwt-persona'],
    ['smuggled human claim', { human: { sub: 's', email: 'a@example.test' } }, 'jwt-persona'],
    ['smuggled workspace claim', { workspace: { version: 1 } }, 'jwt-persona'],
  ];
  for (const [label, patch, reason] of badCases) {
    const res = verifier.verify(
      mint(privateKey, personaClaims('canary', 'engineering', patch)),
      now,
    );
    assert.equal(res.ok, false, `${label}: expected rejection`);
    assert.equal((res as { ok: false; reason: string }).reason, reason, label);
  }

  // Legacy tenant audience cannot smuggle a persona claim.
  const smuggled = verifier.verify(
    mint(privateKey, {
      iss: TENANT_JWT_ISSUER,
      aud: TENANT_JWT_AUDIENCE,
      sub: 'tenant:canary',
      slug: 'canary',
      persona: 'engineering',
      iat: now / 1000 - 10,
      exp: now / 1000 + 600,
      jti: 'j-smuggle',
    }),
    now,
  );
  assert.deepEqual(smuggled, { ok: false, reason: 'jwt-persona' });
});

test('validatePolicy validates tenants.<slug>.requirePersonaJwt as boolean', () => {
  const valid = validatePolicy({
    servers: { planka: { upstream: 'http://planka.test', tools: { read: 'read' } } },
    policySets: {},
    tenants: {
      alpha: { requirePersonaJwt: true },
      beta: { requirePersonaJwt: false },
      gamma: {},
    },
  });
  assert.equal(valid.tenants.alpha?.requirePersonaJwt, true);
  assert.equal(valid.tenants.beta?.requirePersonaJwt, false);
  assert.equal(valid.tenants.gamma?.requirePersonaJwt, undefined);

  assert.throws(
    () =>
      validatePolicy({
        servers: {},
        policySets: {},
        tenants: { alpha: { requirePersonaJwt: 'true' } },
      }),
    /requirePersonaJwt must be a boolean/,
  );
});

test('HTTP persona JWT enforcement: binds persona, refuses header mismatch, fails closed on retired specialist, and enforces requirePersonaJwt', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seenHeaders: http.IncomingHttpHeaders[] = [];
  const upstream = http.createServer((req, res) => {
    seenHeaders.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: 'ok' }] },
      }),
    );
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upstreamPort = (upstream.address() as { port: number }).port;

  let runtimeRoster: string[] = ['website'];
  const policy: PolicyDocument = {
    servers: {
      planka: {
        upstream: `http://127.0.0.1:${upstreamPort}`,
        tools: { planka_list: 'read' },
      },
    },
    policySets: {
      default: { defaultDecision: 'deny', tiers: { read: { decision: 'allow' } } },
    },
    tenants: {
      alpha: {
        policySet: 'default',
        servers: ['planka'],
        personas: ['main', 'engineering'],
        rateLimitPerMinute: 1000,
      },
      strict: {
        policySet: 'default',
        servers: ['planka'],
        personas: ['main', 'engineering'],
        requirePersonaJwt: true,
        rateLimitPerMinute: 1000,
      },
    },
  };

  const verifier = new TenantJwtVerifier([
    publicKey.export({ type: 'spki', format: 'pem' }) as string,
  ]);
  const audits: AuditRecord[] = [];
  const hashTokenAlpha = 'EXAMPLE-alpha-token-0123456789abcdef';
  const hashTokenStrict = 'EXAMPLE-strict-token-0123456789abcdef';
  const handle = createGateway({
    policy: () => policy,
    tokens: () => ({
      alpha: { sha256: sha256Hex(hashTokenAlpha) },
      strict: { sha256: sha256Hex(hashTokenStrict) },
    }),
    audit: { write: (r) => audits.push(r) },
    signer: new TenantSigner(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string),
    jwt: () => verifier,
    runtimePersonas: () => runtimeRoster,
    now: () => now,
  });

  const gateway = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()));
  const gport = (gateway.address() as { port: number }).port;

  const rpcBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'planka_list', arguments: {} },
  });

  async function call(token: string, extraHeaders: Record<string, string> = {}) {
    const res = await fetch(`http://127.0.0.1:${gport}/mcp/planka`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...extraHeaders,
      },
      body: rpcBody,
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  try {
    const engJwtAlpha = mint(privateKey, personaClaims('alpha', 'engineering'));
    const engJwtStrict = mint(privateKey, personaClaims('strict', 'engineering'));
    const specJwtAlpha = mint(privateKey, personaClaims('alpha', 'website'));
    const legacyJwtStrict = mint(privateKey, {
      iss: TENANT_JWT_ISSUER,
      aud: TENANT_JWT_AUDIENCE,
      sub: 'tenant:strict',
      slug: 'strict',
      iat: now / 1000 - 10,
      nbf: now / 1000 - 40,
      exp: now / 1000 + 3600,
      jti: 'j-legacy-strict',
    });
    const humanJwtStrict = mint(privateKey, {
      iss: TENANT_JWT_ISSUER,
      aud: HUMAN_PLANKA_JWT_AUDIENCE,
      sub: 'tenant:strict',
      slug: 'strict',
      iat: now / 1000,
      nbf: now / 1000 - 30,
      exp: now / 1000 + 900,
      jti: 'j-human-strict',
      human: { sub: 'sub-admin', email: 'admin@example.test' },
    });

    // 1. Persona JWT without X-Axle-Persona header binds persona from token, signs v2 upstream, audits personaBound=true.
    const r1 = await call(engJwtAlpha);
    assert.equal(r1.status, 200);
    const h1 = seenHeaders.at(-1);
    assert.equal(h1?.['x-axle-tenant'], 'alpha');
    assert.equal(h1?.['x-axle-persona'], 'engineering');
    const sigParts = String(h1?.['x-axle-tenant-signature']).split('.');
    assert.equal(sigParts[0], 'v2');
    assert.equal(
      verify(
        null,
        Buffer.from(`alpha\nengineering\n${h1?.['x-axle-request-id']}\n${sigParts[1]}`),
        publicKey,
        // biome-ignore lint/style/noNonNullAssertion: split verified above
        Buffer.from(sigParts[2]!, 'base64url'),
      ),
      true,
    );
    assert.equal(audits.at(-1)?.persona, 'engineering');
    assert.equal(audits.at(-1)?.personaBound, true);

    // 2. Persona JWT with matching X-Axle-Persona (case-insensitive) succeeds.
    const r2 = await call(engJwtAlpha, { 'x-axle-persona': 'Engineering' });
    assert.equal(r2.status, 200);
    assert.equal(audits.at(-1)?.persona, 'engineering');
    assert.equal(audits.at(-1)?.personaBound, true);

    // 3. Persona JWT with mismatching X-Axle-Persona header -> 403 persona_denied, upstream not called.
    const countBeforeMismatch = seenHeaders.length;
    const r3 = await call(engJwtAlpha, { 'x-axle-persona': 'main' });
    assert.equal(r3.status, 403);
    assert.equal(seenHeaders.length, countBeforeMismatch);
    const err3 = r3.body.error as { data: { type: string; reason: string } };
    assert.equal(err3.data.type, 'persona_denied');
    assert.equal(err3.data.reason, 'persona header mismatches token persona');
    assert.equal(audits.at(-1)?.decision, 'deny:persona');
    assert.equal(audits.at(-1)?.personaBound, true);

    // 4. Live roster check: valid persona JWT for active specialist succeeds, then fails closed immediately on retirement.
    const r4a = await call(specJwtAlpha, { 'x-axle-persona': 'website' });
    assert.equal(r4a.status, 200);
    runtimeRoster = []; // Specialist retired before JWT expires!
    const countBeforeRetired = seenHeaders.length;
    const r4b = await call(specJwtAlpha, { 'x-axle-persona': 'website' });
    assert.equal(r4b.status, 403);
    assert.equal(seenHeaders.length, countBeforeRetired);
    assert.equal((r4b.body.error as { data: { type: string } }).data.type, 'persona_denied');

    // 5. Default requirePersonaJwt=false (alpha): legacy hash token + X-Axle-Persona still works, personaBound=false.
    const r5 = await call(hashTokenAlpha, { 'x-axle-persona': 'engineering' });
    assert.equal(r5.status, 200);
    assert.equal(audits.at(-1)?.persona, 'engineering');
    assert.equal(audits.at(-1)?.personaBound, false);

    // 6. requirePersonaJwt=true (strict):
    // 6a. Legacy tenant JWT + X-Axle-Persona -> 403 persona_jwt_required.
    const countBeforeStrict = seenHeaders.length;
    const r6a = await call(legacyJwtStrict, { 'x-axle-persona': 'Engineering' });
    assert.equal(r6a.status, 403);
    assert.equal(seenHeaders.length, countBeforeStrict);
    const err6a = r6a.body.error as { data: { type: string; persona: string | null } };
    assert.equal(err6a.data.type, 'persona_jwt_required');
    assert.equal(err6a.data.persona, 'engineering');
    assert.equal(audits.at(-1)?.decision, 'deny:persona-jwt-required');
    assert.equal(audits.at(-1)?.persona, 'engineering');
    assert.equal(audits.at(-1)?.personaBound, false);

    // 6b. Hash token + X-Axle-Persona -> 403 persona_jwt_required.
    const r6b = await call(hashTokenStrict, { 'x-axle-persona': 'engineering' });
    assert.equal(r6b.status, 403);
    assert.equal(seenHeaders.length, countBeforeStrict);
    assert.equal((r6b.body.error as { data: { type: string } }).data.type, 'persona_jwt_required');

    // 6c. Header-less v1 call with legacy tenant JWT or human JWT still allowed.
    const r6c = await call(legacyJwtStrict);
    assert.equal(r6c.status, 200);
    assert.equal(audits.at(-1)?.personaBound, false);
    const r6d = await call(humanJwtStrict);
    assert.equal(r6d.status, 200);

    // 6d. Persona JWT + X-Axle-Persona on strict tenant -> 200 allowed, personaBound=true.
    const r6e = await call(engJwtStrict, { 'x-axle-persona': 'engineering' });
    assert.equal(r6e.status, 200);
    assert.equal(audits.at(-1)?.persona, 'engineering');
    assert.equal(audits.at(-1)?.personaBound, true);
  } finally {
    upstream.close();
    gateway.close();
  }
});
