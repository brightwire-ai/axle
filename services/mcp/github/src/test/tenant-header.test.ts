/** Ed25519 v1/v2/h1/h2 signature verification and fail-closed header validation for mcp-github. */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { TenantHeader } from '../tenant-header.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function signV1(slug: string, reqId: string, ts: number): string {
  const sig = sign(null, Buffer.from(`${slug}\n${reqId}\n${ts}`, 'utf8'), privateKey).toString(
    'base64url',
  );
  return `v1.${ts}.${sig}`;
}

function signV2(slug: string, persona: string, reqId: string, ts: number): string {
  const sig = sign(
    null,
    Buffer.from(`${slug}\n${persona}\n${reqId}\n${ts}`, 'utf8'),
    privateKey,
  ).toString('base64url');
  return `v2.${ts}.${sig}`;
}

function signH1(slug: string, subject: string, email: string, reqId: string, ts: number): string {
  const sig = sign(
    null,
    Buffer.from(`${slug}\n${subject}\n${email}\n${reqId}\n${ts}`, 'utf8'),
    privateKey,
  ).toString('base64url');
  return `h1.${ts}.${sig}`;
}

function signH2(
  slug: string,
  actorKind: 'human' | 'autonomous',
  subject: string,
  email: string,
  groupsCsv: string,
  turnId: string,
  reqId: string,
  ts: number,
): string {
  const sig = sign(
    null,
    Buffer.from(
      `${slug}\n${actorKind}\n${subject}\n${email}\n${groupsCsv}\n${turnId}\n${reqId}\n${ts}`,
      'utf8',
    ),
    privateKey,
  ).toString('base64url');
  return `h2.${ts}.${sig}`;
}

test('unsigned mode resolves valid tenant, persona, h1, and h2 human/autonomous headers and rejects malformed values', () => {
  const th = new TenantHeader();
  assert.equal(th.verifying, false);

  assert.deepEqual(th.resolve({ 'x-axle-tenant': 'alpha', 'x-axle-request-id': 'req-1' }), {
    slug: 'alpha',
    persona: null,
    actorKind: 'autonomous',
    human: null,
    requestId: 'req-1',
  });
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-request-id': 'req-2',
    }),
    {
      slug: 'alpha',
      persona: 'engineering',
      actorKind: 'autonomous',
      human: null,
      requestId: 'req-2',
    },
  );
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'hub',
      'x-axle-human-subject': 'sub-123',
      'x-axle-human-email': 'Admin@Example.com',
    }),
    {
      slug: 'hub',
      persona: null,
      actorKind: 'human',
      human: { subject: 'sub-123', email: 'admin@example.com', groups: [], turnId: null },
      requestId: null,
    },
  );
  // h2 unsigned mode allows persona + human together
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-actor-kind': 'human',
      'x-axle-human-subject': 'sub-456',
      'x-axle-human-email': 'Dev@Example.com',
      'x-axle-human-groups': 'eng,maintainers',
      'x-axle-turn-id': 'turn-7',
      'x-axle-request-id': 'req-3',
    }),
    {
      slug: 'alpha',
      persona: 'engineering',
      actorKind: 'human',
      human: {
        subject: 'sub-456',
        email: 'dev@example.com',
        groups: ['eng', 'maintainers'],
        turnId: 'turn-7',
      },
      requestId: 'req-3',
    },
  );

  assert.equal(th.resolve({}), null);
  assert.equal(th.resolve({ 'x-axle-tenant': 'BAD_SLUG' }), null);
  assert.equal(th.resolve({ 'x-axle-tenant': ['alpha', 'beta'] }), null);
  assert.equal(th.resolve({ 'x-axle-tenant': 'alpha', 'x-axle-persona': 'BAD PERSONA' }), null);
  // Legacy h1 (no x-axle-actor-kind) still cannot combine human and persona headers
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'hub',
      'x-axle-persona': 'main',
      'x-axle-human-subject': 'sub-123',
      'x-axle-human-email': 'admin@example.com',
    }),
    null,
  );
  // Autonomous cannot carry human subject/email
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-actor-kind': 'autonomous',
      'x-axle-human-subject': 'sub-123',
    }),
    null,
  );
});

test('signed mode verifies v1, v2, h1, and h2 Ed25519 signatures and fails closed on every mismatch', () => {
  const fixedNow = 1_700_000_000_000;
  const th = new TenantHeader({ publicKeyPem, now: () => fixedNow, maxAgeMs: 60_000 });
  assert.equal(th.verifying, true);

  // Valid v1 (legacy no actor headers -> autonomous)
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-v1',
      'x-axle-tenant-signature': signV1('alpha', 'req-v1', fixedNow),
    }),
    { slug: 'alpha', persona: null, actorKind: 'autonomous', human: null, requestId: 'req-v1' },
  );

  // Valid v2 with persona (no actor headers -> autonomous)
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-request-id': 'req-v2',
      'x-axle-tenant-signature': signV2('alpha', 'engineering', 'req-v2', fixedNow),
    }),
    {
      slug: 'alpha',
      persona: 'engineering',
      actorKind: 'autonomous',
      human: null,
      requestId: 'req-v2',
    },
  );

  // Valid v1 + h1 human
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'hub',
      'x-axle-request-id': 'req-h1',
      'x-axle-tenant-signature': signV1('hub', 'req-h1', fixedNow),
      'x-axle-human-subject': 'kc-user-1',
      'x-axle-human-email': 'ops@example.com',
      'x-axle-human-signature': signH1('hub', 'kc-user-1', 'ops@example.com', 'req-h1', fixedNow),
    }),
    {
      slug: 'hub',
      persona: null,
      actorKind: 'human',
      human: { subject: 'kc-user-1', email: 'ops@example.com', groups: [], turnId: null },
      requestId: 'req-h1',
    },
  );

  // v2 persona + h1 human is STILL rejected
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'hub',
      'x-axle-persona': 'reviewer',
      'x-axle-request-id': 'req-v2-h1',
      'x-axle-tenant-signature': signV2('hub', 'reviewer', 'req-v2-h1', fixedNow),
      'x-axle-human-subject': 'kc-user-1',
      'x-axle-human-email': 'ops@example.com',
      'x-axle-human-signature': signH1(
        'hub',
        'kc-user-1',
        'ops@example.com',
        'req-v2-h1',
        fixedNow,
      ),
    }),
    null,
  );

  // Valid v2 persona + h2 human (groups incl. spaced IdP group + turnId)
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-request-id': 'req-v2-h2',
      'x-axle-tenant-signature': signV2('alpha', 'engineering', 'req-v2-h2', fixedNow),
      'x-axle-actor-kind': 'human',
      'x-axle-human-subject': 'kc-alice',
      'x-axle-human-email': 'alice@example.com',
      'x-axle-human-groups': 'Finance Team,eng-leads,release-managers',
      'x-axle-turn-id': 'turn-42',
      'x-axle-human-signature': signH2(
        'alpha',
        'human',
        'kc-alice',
        'alice@example.com',
        'Finance Team,eng-leads,release-managers',
        'turn-42',
        'req-v2-h2',
        fixedNow,
      ),
    }),
    {
      slug: 'alpha',
      persona: 'engineering',
      actorKind: 'human',
      human: {
        subject: 'kc-alice',
        email: 'alice@example.com',
        groups: ['Finance Team', 'eng-leads', 'release-managers'],
        turnId: 'turn-42',
      },
      requestId: 'req-v2-h2',
    },
  );

  // Valid v2 persona + h2 autonomous
  assert.deepEqual(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-request-id': 'req-v2-h2-auto',
      'x-axle-tenant-signature': signV2('alpha', 'engineering', 'req-v2-h2-auto', fixedNow),
      'x-axle-actor-kind': 'autonomous',
      'x-axle-human-signature': signH2(
        'alpha',
        'autonomous',
        '',
        '',
        '',
        '',
        'req-v2-h2-auto',
        fixedNow,
      ),
    }),
    {
      slug: 'alpha',
      persona: 'engineering',
      actorKind: 'autonomous',
      human: null,
      requestId: 'req-v2-h2-auto',
    },
  );

  // Missing signature fails closed
  assert.equal(th.resolve({ 'x-axle-tenant': 'alpha', 'x-axle-request-id': 'req-no-sig' }), null);

  // Persona header with v1 signature fails closed (persona never travels unsigned)
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-request-id': 'req-mismatch',
      'x-axle-tenant-signature': signV1('alpha', 'req-mismatch', fixedNow),
    }),
    null,
  );

  // v2 signature without persona header fails closed
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-mismatch-2',
      'x-axle-tenant-signature': signV2('alpha', 'engineering', 'req-mismatch-2', fixedNow),
    }),
    null,
  );

  // Tampered tenant fails closed
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'beta',
      'x-axle-request-id': 'req-v1',
      'x-axle-tenant-signature': signV1('alpha', 'req-v1', fixedNow),
    }),
    null,
  );

  // Expired signature fails closed
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-old',
      'x-axle-tenant-signature': signV1('alpha', 'req-old', fixedNow - 120_000),
    }),
    null,
  );

  // Bad h1 human signature fails closed (never falls through to tenant key)
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'hub',
      'x-axle-request-id': 'req-bad-h1',
      'x-axle-tenant-signature': signV1('hub', 'req-bad-h1', fixedNow),
      'x-axle-human-subject': 'kc-user-1',
      'x-axle-human-email': 'ops@example.com',
      'x-axle-human-signature': signH1(
        'hub',
        'kc-user-2',
        'ops@example.com',
        'req-bad-h1',
        fixedNow,
      ),
    }),
    null,
  );

  // Tampered h2 groups, turnId, actorKind, expired h2, or missing h2 sig all fail closed
  const validH2Headers = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'engineering',
    'x-axle-request-id': 'req-h2-tamper',
    'x-axle-tenant-signature': signV2('alpha', 'engineering', 'req-h2-tamper', fixedNow),
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'kc-alice',
    'x-axle-human-email': 'alice@example.com',
    'x-axle-human-groups': 'eng-leads',
    'x-axle-turn-id': 'turn-42',
    'x-axle-human-signature': signH2(
      'alpha',
      'human',
      'kc-alice',
      'alice@example.com',
      'eng-leads',
      'turn-42',
      'req-h2-tamper',
      fixedNow,
    ),
  };
  assert.equal(th.resolve({ ...validH2Headers, 'x-axle-human-groups': 'hub-admins' }), null);
  assert.equal(th.resolve({ ...validH2Headers, 'x-axle-turn-id': 'turn-99' }), null);
  assert.equal(th.resolve({ ...validH2Headers, 'x-axle-actor-kind': 'autonomous' }), null);
  assert.equal(
    th.resolve({
      ...validH2Headers,
      'x-axle-human-signature': signH2(
        'alpha',
        'human',
        'kc-alice',
        'alice@example.com',
        'eng-leads',
        'turn-42',
        'req-h2-tamper',
        fixedNow - 120_000,
      ),
    }),
    null,
  );
  const { 'x-axle-human-signature': _dropSig, ...unsignedH2 } = validH2Headers;
  assert.equal(th.resolve(unsignedH2), null);

  // h2 autonomous with stray x-axle-turn-id fails closed in both signed and unsigned modes
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-request-id': 'req-auto-turn',
      'x-axle-tenant-signature': signV2('alpha', 'engineering', 'req-auto-turn', fixedNow),
      'x-axle-actor-kind': 'autonomous',
      'x-axle-turn-id': 'stray-turn',
      'x-axle-human-signature': signH2(
        'alpha',
        'autonomous',
        '',
        '',
        '',
        '',
        'req-auto-turn',
        fixedNow,
      ),
    }),
    null,
  );
  assert.equal(
    new TenantHeader().resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-actor-kind': 'autonomous',
      'x-axle-turn-id': 'stray-turn',
    }),
    null,
  );

  // Simultaneous a3 + h2 wire rule: x-axle-human-turn-id takes precedence over x-axle-turn-id for h2
  const dualTurnHeaders = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'engineering',
    'x-axle-request-id': 'req-h2-dual-turn',
    'x-axle-tenant-signature': signV2('alpha', 'engineering', 'req-h2-dual-turn', fixedNow),
    'x-axle-actor-kind': 'human',
    'x-axle-human-subject': 'kc-alice',
    'x-axle-human-email': 'alice@example.com',
    'x-axle-human-groups': 'eng-leads',
    'x-axle-turn-id': 'a3-run-99',
    'x-axle-human-turn-id': 'signed-turn-77',
    'x-axle-human-signature': signH2(
      'alpha',
      'human',
      'kc-alice',
      'alice@example.com',
      'eng-leads',
      'signed-turn-77',
      'req-h2-dual-turn',
      fixedNow,
    ),
  };
  assert.deepEqual(th.resolve(dualTurnHeaders), {
    slug: 'alpha',
    persona: 'engineering',
    actorKind: 'human',
    human: {
      subject: 'kc-alice',
      email: 'alice@example.com',
      groups: ['eng-leads'],
      turnId: 'signed-turn-77',
    },
    requestId: 'req-h2-dual-turn',
  });
  // Tampered or empty x-axle-human-turn-id fails closed
  assert.equal(th.resolve({ ...dualTurnHeaders, 'x-axle-human-turn-id': 'other-turn' }), null);
  assert.equal(th.resolve({ ...dualTurnHeaders, 'x-axle-human-turn-id': '' }), null);
  assert.equal(th.resolve({ ...dualTurnHeaders, 'x-axle-human-turn-id': 'bad turn!' }), null);
  // Unsigned mode also prefers x-axle-human-turn-id over x-axle-turn-id
  assert.deepEqual(
    new TenantHeader().resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-actor-kind': 'human',
      'x-axle-human-subject': 'kc-alice',
      'x-axle-human-email': 'alice@example.com',
      'x-axle-turn-id': 'a3-run-99',
      'x-axle-human-turn-id': 'signed-turn-77',
    }),
    {
      slug: 'alpha',
      persona: 'engineering',
      actorKind: 'human',
      human: {
        subject: 'kc-alice',
        email: 'alice@example.com',
        groups: [],
        turnId: 'signed-turn-77',
      },
      requestId: null,
    },
  );
  // Stray x-axle-human-turn-id on autonomous or h1 fails closed
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'engineering',
      'x-axle-request-id': 'req-auto-hturn',
      'x-axle-tenant-signature': signV2('alpha', 'engineering', 'req-auto-hturn', fixedNow),
      'x-axle-actor-kind': 'autonomous',
      'x-axle-human-turn-id': 'stray-turn',
      'x-axle-human-signature': signH2(
        'alpha',
        'autonomous',
        '',
        '',
        '',
        '',
        'req-auto-hturn',
        fixedNow,
      ),
    }),
    null,
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'hub',
      'x-axle-request-id': 'req-h1-hturn',
      'x-axle-tenant-signature': signV1('hub', 'req-h1-hturn', fixedNow),
      'x-axle-human-subject': 'kc-user-1',
      'x-axle-human-email': 'ops@example.com',
      'x-axle-human-turn-id': 'stray-turn',
      'x-axle-human-signature': signH1(
        'hub',
        'kc-user-1',
        'ops@example.com',
        'req-h1-hturn',
        fixedNow,
      ),
    }),
    null,
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'req-only-hturn',
      'x-axle-tenant-signature': signV1('alpha', 'req-only-hturn', fixedNow),
      'x-axle-human-turn-id': 'stray-turn',
    }),
    null,
  );
});
