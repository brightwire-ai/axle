// RS31 Per-Persona Ed25519 JWT tests for Control API:
// - roster.yaml personas parsing (block & flow lists, backwards-compat when omitted) + mtime reload
// - TenantJwtSigner.mintPersona claims, TTL clamping, persona validation, dedicated audience
// - POST /api/tenants/:slug/mcp-token with optional body.persona (fleet roster, active/retired specialists, 403/400/audit)

import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import {
  TENANT_JWT_AUDIENCE,
  TENANT_JWT_ISSUER,
  TENANT_PERSONA_JWT_AUDIENCE,
  TenantJwtSigner,
  verifyTenantJwt,
} from '../src/jwt.js';
import { parseRoster, Tenants } from '../src/tenants.js';
import { FakeAudit } from './fakes.js';

const HUB_TOKEN = 'H'.repeat(48);
const TENANT_ALPHA_TOKEN = `axt_alpha_${'a'.repeat(43)}`;
const TENANT_BETA_TOKEN = `axt_beta_${'b'.repeat(43)}`;

function decodeJwt(token) {
  const [h, p, s] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(p, 'base64url').toString('utf8')),
    signed: Buffer.from(`${h}.${p}`),
    sig: Buffer.from(s, 'base64url'),
  };
}

class MinimalTenantPool {
  constructor() {
    this.rows = [];
  }
  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT INTO tenants')) {
      const [slug, profile, displayName, packName, packVersion, status, , , source, namespace] =
        args;
      const existing = this.rows.find((r) => r.slug === slug);
      if (existing) {
        Object.assign(existing, {
          profile,
          displayName,
          packName,
          packVersion,
          status,
          source,
          namespace,
        });
      } else {
        this.rows.push({
          slug,
          profile,
          displayName,
          packName,
          packVersion,
          status,
          source,
          namespace,
        });
      }
      return { rows: [] };
    }
    if (s.startsWith("UPDATE tenants SET status = 'decommissioned'")) {
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith('SELECT slug') && s.includes('WHERE slug = $1')) {
      const hit = this.rows.find((r) => r.slug === args[0]);
      return { rows: hit ? [hit] : [] };
    }
    if (s.startsWith('SELECT slug')) {
      return { rows: [...this.rows] };
    }
    throw new Error(`unexpected sql: ${s}`);
  }
}

test('parseRoster parses block and flow personas lists while keeping omitted personas backwards-compatible', () => {
  const yaml = [
    'tenants:',
    '  - slug: "alpha"',
    '    profile: "standard"',
    '    displayName: "Alpha"',
    '    personas:',
    '      - "main"',
    '      - "engineering"',
    '      - "main"',
    '      - "Bad Persona!"',
    '  - slug: "beta"',
    '    profile: "lite"',
    '    personas: ["main", "reviewer"]',
    '  - slug: "gamma"',
    '    profile: "regulated"',
    '    displayName: "Gamma"',
    '',
  ].join('\n');
  const parsed = parseRoster(yaml);
  assert.deepEqual(parsed, [
    {
      slug: 'alpha',
      profile: 'standard',
      displayName: 'Alpha',
      personas: ['main', 'engineering'],
    },
    {
      slug: 'beta',
      profile: 'lite',
      personas: ['main', 'reviewer'],
    },
    {
      slug: 'gamma',
      profile: 'regulated',
      displayName: 'Gamma',
    },
  ]);
  assert.equal(Object.hasOwn(parsed[2], 'personas'), false, 'omitted personas stays absent');
});

test('parseRoster handles - personas: as first key, arbitrary nested block lists, and empty personas without clobbering fields', () => {
  const yaml = [
    'tenants:',
    '  - personas: # first key in tenant item',
    '      - "main"',
    '      - "engineering"',
    '    slug: "alpha"',
    '    profile: "standard"',
    '  - slug: "beta"',
    '    servers:',
    '      - "github"',
    '      - "planka"',
    '    personas:',
    '      - "reviewer"',
    '    profile: "lite"',
    '  - slug: "gamma"',
    '    personas: []',
    '    profile: "standard"',
    '',
  ].join('\n');
  const parsed = parseRoster(yaml);
  assert.deepEqual(parsed, [
    {
      personas: ['main', 'engineering'],
      slug: 'alpha',
      profile: 'standard',
    },
    {
      slug: 'beta',
      personas: ['reviewer'],
      profile: 'lite',
    },
    {
      slug: 'gamma',
      personas: [],
      profile: 'standard',
    },
  ]);
});

test('Tenants.personasFor seeds from roster.yaml, reloads on size/mtime/inode changes, and ignores empty parses without advancing stamp', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roster-personas-'));
  try {
    const file = join(dir, 'roster.yaml');
    writeFileSync(
      file,
      'tenants:\n  - slug: "alpha"\n    profile: "standard"\n    personas:\n      - "main"\n',
    );
    const fixedTime = new Date('2026-12-17T12:00:00Z');
    utimesSync(file, fixedTime, fixedTime);
    const pool = new MinimalTenantPool();
    const tenants = new Tenants(pool);
    await tenants.seedFromRoster(file);
    assert.deepEqual(tenants.personasFor('alpha'), ['main']);
    assert.deepEqual(tenants.personasFor('unknown'), []);

    // Transient empty/comment-only write keeps last-known personas and does not advance stamp.
    writeFileSync(file, '# temporarily empty during swap\n');
    utimesSync(file, fixedTime, fixedTime);
    assert.deepEqual(tenants.personasFor('alpha'), ['main']);

    // Same-ms content update (different size) still reloads because stamp includes size + ino.
    writeFileSync(
      file,
      'tenants:\n  - slug: "alpha"\n    profile: "standard"\n    personas:\n      - "main"\n      - "engineering"\n',
    );
    utimesSync(file, fixedTime, fixedTime);
    assert.deepEqual(tenants.personasFor('alpha'), ['main', 'engineering']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseRoster parses nested agents fail-safely without breaking non-strict YAML or dropping tenants', () => {
  const rosterYaml = [
    'tenants:',
    '  - slug: "alpha"',
    '    profile: "standard"',
    '    displayName: Alpha: Unquoted Colon',
    '    agents:',
    '      - id: main',
    '        role: Primary Assistant',
    '        tools: [read, write]',
    '        model: litellm/default',
    '        skills: [docs]',
    '      - id: reviewer',
    '        role: Reviewer',
    '        tools:',
    '          allow: [read]',
    '          deny: [exec]',
    '        model:',
    '          primary: litellm/gemini-2.5-pro',
    '          fallbacks: [litellm/default]',
    '    personas:',
    '      - "main"',
    '      - "reviewer"',
    '  - slug: "beta"',
    '    profile: "lite"',
    '    agents:',
    '      - id: [malformed yaml',
    '    displayName: "Beta"',
    '    personas:',
    '      - "main"',
    '  - agents:',
    '      - id: main',
    '        role: First-Key Agent',
    '    slug: "gamma"',
    '    profile: "regulated"',
    '  - slug: "delta"',
    '    profile: "standard"',
    '',
  ].join('\n');
  const parsed = parseRoster(rosterYaml);
  assert.deepEqual(
    parsed.map((t) => t.slug),
    ['alpha', 'beta', 'gamma', 'delta'],
  );
  assert.equal(parsed[0].displayName, 'Alpha: Unquoted Colon');
  assert.equal(
    Object.hasOwn(parsed[0], 'role'),
    false,
    'nested agent keys must not clobber tenant',
  );
  assert.equal(
    Object.hasOwn(parsed[0], 'model'),
    false,
    'nested agent keys must not clobber tenant',
  );
  assert.deepEqual(parsed[0].personas, ['main', 'reviewer']);
  assert.deepEqual(parsed[0].agents, [
    {
      id: 'main',
      role: 'Primary Assistant',
      tools: ['read', 'write'],
      model: 'litellm/default',
      skills: ['docs'],
    },
    {
      id: 'reviewer',
      role: 'Reviewer',
      tools: { allow: ['read'], deny: ['exec'] },
      model: { primary: 'litellm/gemini-2.5-pro', fallbacks: ['litellm/default'] },
    },
  ]);
  // Malformed agents block on beta is skipped fail-safely without losing beta or its fields.
  assert.equal(parsed[1].displayName, 'Beta');
  assert.deepEqual(parsed[1].personas, ['main']);
  assert.equal(Object.hasOwn(parsed[1], 'agents'), false);
  // First-key agents block before slug still attaches to gamma.
  assert.deepEqual(parsed[2].agents, [{ id: 'main', role: 'First-Key Agent' }]);
  assert.equal(parsed[2].profile, 'regulated');
  // Omitted agents stays absent.
  assert.equal(Object.hasOwn(parsed[3], 'agents'), false);
});

test('parseRoster preserves comments before and between agents at the same indentation as sequence items', () => {
  const rosterYaml = [
    'tenants:',
    '  - slug: "alpha"',
    '    profile: "standard"',
    '    agents:',
    '    # comment before first same-indent agent',
    '    - id: main',
    '      role: Primary Assistant',
    '    # comment between same-indent agents',
    '    - id: reviewer',
    '      role: Code Reviewer',
    '    # comment after last agent before sibling field',
    '    personas:',
    '      - "main"',
    '      - "reviewer"',
    '  - slug: "beta"',
    '    profile: "lite"',
    '    agents:',
    '    # comment at agents key indent before indented item',
    '      # comment at sequence item indent before first item',
    '      - id: main',
    '        role: Primary',
    '    # comment at agents key indent between indented items',
    '      # comment at sequence item indent between items',
    '# column-0 comment between items',
    '      - id: ops',
    '        role: Operations',
    '  # comment before next tenant',
    '  - agents:',
    '    # comment before first-key same-indent agent',
    '    - id: main',
    '      role: First-Key Main',
    '    # comment between first-key same-indent agents',
    '    - id: reviewer',
    '      role: First-Key Reviewer',
    '    slug: "gamma"',
    '    profile: "regulated"',
    '  - slug: "delta"',
    '    profile: "standard"',
    '    agents:',
    '    # comment before bare-dash same-indent agent',
    '    -',
    '      id: main',
    '      role: Bare Dash Agent',
    '  - slug: "epsilon"',
    '    profile: "standard"',
    '    agents:',
    '    # commented-out roster only',
    '    # - id: disabled',
    '    #   role: Disabled',
    '    displayName: "Epsilon"',
    '',
  ].join('\n');
  const parsed = parseRoster(rosterYaml);
  assert.deepEqual(
    parsed.map((t) => t.slug),
    ['alpha', 'beta', 'gamma', 'delta', 'epsilon'],
  );
  assert.deepEqual(parsed[0].agents, [
    { id: 'main', role: 'Primary Assistant' },
    { id: 'reviewer', role: 'Code Reviewer' },
  ]);
  assert.deepEqual(parsed[0].personas, ['main', 'reviewer']);
  assert.equal(Object.hasOwn(parsed[0], 'role'), false);
  assert.deepEqual(parsed[1].agents, [
    { id: 'main', role: 'Primary' },
    { id: 'ops', role: 'Operations' },
  ]);
  assert.equal(Object.hasOwn(parsed[1], 'role'), false);
  assert.deepEqual(parsed[2].agents, [
    { id: 'main', role: 'First-Key Main' },
    { id: 'reviewer', role: 'First-Key Reviewer' },
  ]);
  assert.equal(parsed[2].profile, 'regulated');
  assert.equal(Object.hasOwn(parsed[2], 'role'), false);
  assert.deepEqual(parsed[3].agents, [{ id: 'main', role: 'Bare Dash Agent' }]);
  assert.equal(parsed[4].displayName, 'Epsilon');
  assert.equal(Object.hasOwn(parsed[4], 'agents'), false);
});

test('TenantJwtSigner.mintPersona emits EdDSA persona JWT with dedicated audience, sub, TTL cap <= min(1800, ttlSeconds), and validates PERSONA_RE', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const nowMs = Date.parse('2026-12-17T00:00:00Z');
  const signer = new TenantJwtSigner({ privateKeyPem: pem, ttlSeconds: 3600, now: () => nowMs });

  const minted = signer.mintPersona('alpha', 'engineering');
  assert.equal(minted.persona, 'engineering');
  assert.equal(minted.expiresAt, '2026-12-17T00:30:00.000Z');
  const { header, payload, signed, sig } = decodeJwt(minted.token);
  assert.equal(header.alg, 'EdDSA');
  assert.equal(header.typ, 'JWT');
  assert.equal(header.kid, signer.kid);
  assert.equal(verify(null, signed, publicKey, sig), true);
  assert.equal(payload.iss, TENANT_JWT_ISSUER);
  assert.equal(payload.aud, TENANT_PERSONA_JWT_AUDIENCE);
  assert.equal(payload.sub, 'tenant:alpha:persona:engineering');
  assert.equal(payload.slug, 'alpha');
  assert.equal(payload.persona, 'engineering');
  assert.equal(payload.iat, Math.floor(nowMs / 1000));
  assert.equal(payload.nbf, payload.iat - 30);
  assert.equal(payload.exp, payload.iat + 1800);
  assert.ok(typeof payload.jti === 'string' && payload.jti.length > 0);

  // Older tenant-audience verification rejects persona JWTs (fail closed).
  assert.equal(verifyTenantJwt(minted.token, signer.publicKeyPem, () => nowMs + 1000).ok, false);

  // TTL clamping: shortened, floored at 60s, capped at min(1800, this.ttlSeconds).
  assert.equal(signer.mintPersona('alpha', 'main', 300).expiresAt, '2026-12-17T00:05:00.000Z');
  assert.equal(signer.mintPersona('alpha', 'main', 10).expiresAt, '2026-12-17T00:01:00.000Z');
  assert.equal(signer.mintPersona('alpha', 'main', 7200).expiresAt, '2026-12-17T00:30:00.000Z');

  const shortSigner = new TenantJwtSigner({
    privateKeyPem: pem,
    ttlSeconds: 900,
    now: () => nowMs,
  });
  assert.equal(
    shortSigner.mintPersona('alpha', 'main', 1800).expiresAt,
    '2026-12-17T00:15:00.000Z',
    'capped at signer.ttlSeconds when < 1800',
  );

  for (const bad of ['', 'Bad', 'bad persona', '1bad', 'a'.repeat(42), null, 42]) {
    assert.throws(() => signer.mintPersona('alpha', bad), /valid persona id/);
  }
});

test('POST /api/tenants/:slug/mcp-token mints persona JWTs for fleet personas and active specialists, refuses unknown/retired/malformed, and preserves legacy path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-token-route-'));
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const nowMs = Date.parse('2026-12-17T12:00:00Z');
  const tenantJwt = new TenantJwtSigner({ privateKeyPem: pem, ttlSeconds: 3600, now: () => nowMs });
  const audit = new FakeAudit();

  const rosterPath = join(dir, 'roster.yaml');
  writeFileSync(
    rosterPath,
    [
      'tenants:',
      '  - slug: "alpha"',
      '    profile: "standard"',
      '    personas:',
      '      - "main"',
      '      - "engineering"',
      '  - slug: "beta"',
      '    profile: "standard"',
      '    personas:',
      '      - "main"',
      '',
    ].join('\n'),
  );
  const pool = new MinimalTenantPool();
  const tenants = new Tenants(pool);
  await tenants.seedFromRoster(rosterPath);

  const specialistRows = new Map([
    [
      'alpha',
      [
        { id: 'website', slug: 'alpha', status: 'active' },
        { id: 'retired-spec', slug: 'alpha', status: 'retired' },
        { id: 'pending-spec', slug: 'alpha', status: 'pending' },
      ],
    ],
  ]);
  const specialists = {
    repo: {
      list: async (slug) => specialistRows.get(slug) || [],
    },
  };

  const tokenHashes = new Map([
    [sha256Hex(TENANT_ALPHA_TOKEN), { kind: 'tenant', slug: 'alpha' }],
    [sha256Hex(TENANT_BETA_TOKEN), { kind: 'tenant', slug: 'beta' }],
  ]);
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async (h) => tokenHashes.get(h) || null,
  });
  const router = buildRouter({
    tenants,
    audit,
    tenantJwt,
    specialists,
  });
  const handler = createHandler({ router, authenticator, audit });
  const server = createServer((req, res) => void handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function post(path, token, body) {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  try {
    // 1. Legacy path (body.persona omitted) stays tenant-scoped.
    const legacy = await post('/api/tenants/alpha/mcp-token', TENANT_ALPHA_TOKEN, {});
    assert.equal(legacy.status, 201);
    const legacyClaims = decodeJwt(legacy.body.token).payload;
    assert.equal(legacyClaims.aud, TENANT_JWT_AUDIENCE);
    assert.equal(legacyClaims.sub, 'tenant:alpha');
    assert.equal(legacyClaims.persona, undefined);
    assert.equal(audit.events.at(-1).event, 'token.mcp-jwt.issued');
    assert.equal(audit.events.at(-1).data.persona, undefined);

    // 2. Fleet persona -> 201 persona JWT + audited with persona.
    const fleet = await post('/api/tenants/alpha/mcp-token', TENANT_ALPHA_TOKEN, {
      persona: 'Engineering',
      ttlSeconds: 1200,
    });
    assert.equal(fleet.status, 201);
    assert.equal(fleet.body.persona, 'engineering');
    assert.equal(fleet.body.slug, 'alpha');
    const fleetClaims = decodeJwt(fleet.body.token).payload;
    assert.equal(fleetClaims.aud, TENANT_PERSONA_JWT_AUDIENCE);
    assert.equal(fleetClaims.sub, 'tenant:alpha:persona:engineering');
    assert.equal(fleetClaims.persona, 'engineering');
    assert.equal(fleetClaims.exp - fleetClaims.iat, 1200);
    const fleetAudit = audit.events.at(-1);
    assert.equal(fleetAudit.event, 'token.mcp-jwt.issued');
    assert.equal(fleetAudit.actor, 'sidecar:alpha');
    assert.equal(fleetAudit.data.persona, 'engineering');

    // 3. Active runtime specialist -> 201 persona JWT.
    const spec = await post('/api/tenants/alpha/mcp-token', TENANT_ALPHA_TOKEN, {
      persona: 'website',
    });
    assert.equal(spec.status, 201);
    const specClaims = decodeJwt(spec.body.token).payload;
    assert.equal(specClaims.sub, 'tenant:alpha:persona:website');
    assert.equal(specClaims.persona, 'website');

    // 4. Retired and pending runtime specialists -> 403.
    const retired = await post('/api/tenants/alpha/mcp-token', TENANT_ALPHA_TOKEN, {
      persona: 'retired-spec',
    });
    assert.equal(retired.status, 403);
    assert.match(retired.body.error, /persona not in tenant roster/);

    const pending = await post('/api/tenants/alpha/mcp-token', TENANT_ALPHA_TOKEN, {
      persona: 'pending-spec',
    });
    assert.equal(pending.status, 403);

    // 5. Unknown persona or persona belonging only to another tenant -> 403.
    const unknown = await post('/api/tenants/alpha/mcp-token', TENANT_ALPHA_TOKEN, {
      persona: 'ghost',
    });
    assert.equal(unknown.status, 403);

    const betaEng = await post('/api/tenants/beta/mcp-token', TENANT_BETA_TOKEN, {
      persona: 'engineering',
    });
    assert.equal(betaEng.status, 403, 'beta cannot mint alpha-only persona');

    // 6. Malformed persona -> 400 (never silently falls back to tenant JWT).
    for (const bad of ['', 'bad persona!', 123, 'a'.repeat(42)]) {
      const r = await post('/api/tenants/alpha/mcp-token', TENANT_ALPHA_TOKEN, { persona: bad });
      assert.equal(r.status, 400, `expected 400 for persona=${JSON.stringify(bad)}`);
    }

    // 7. Cross-tenant caller -> 403.
    const cross = await post('/api/tenants/beta/mcp-token', TENANT_ALPHA_TOKEN, {
      persona: 'main',
    });
    assert.equal(cross.status, 403);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
