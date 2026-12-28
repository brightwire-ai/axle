/**
 * Access-token chain against the fake Google (real HTTP on 127.0.0.1, no stubbed fetch):
 *   keyless-dwd          metadata -> IAM signJwt(as DWD_GSA_EMAIL) -> jwt-bearer exchange
 *   service-account-key  local RS256 assertion (verified by the fake with the registered public key) -> exchange
 * Claims carry sub only when DWD_SUBJECT is set; tokens cache per tenant; delegation hint on 401/403;
 * no token or key material in any error text.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  type AuthOptions,
  accessToken,
  assertionClaims,
  clearTokenCache,
  DWD_HINT,
  GoogleApiError,
  signLocalRs256,
} from '../google-auth.js';
import { loadGdrivePolicy, redactSecrets, scrubText } from '../policy.js';
import type { TenantCreds } from '../tenants.js';
import { FakeGoogle, META_TOKEN } from './fake-google.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const PUB = publicKey.export({ type: 'spki', format: 'pem' }) as string;

const keyCreds: TenantCreds = {
  slug: 'alpha',
  authMode: 'service-account-key',
  clientEmail: 'alpha-docs@example-project.iam.gserviceaccount.com',
  privateKey: PEM,
  subject: null,
  folderAllowlist: ['fld-alpha-root'],
  defaultShare: null,
  meetOrganizers: [],
  meetOrganizersError: null,
};
const keyDwdCreds: TenantCreds = { ...keyCreds, subject: 'docs@alpha.example.test' };
const keyless: TenantCreds = {
  slug: 'beta',
  authMode: 'keyless-dwd',
  clientEmail: 'beta-docs@example-project.iam.gserviceaccount.com',
  privateKey: null,
  subject: 'docs@beta.example.test',
  folderAllowlist: ['fld-beta-root'],
  defaultShare: null,
  meetOrganizers: [],
  meetOrganizersError: null,
};
const keylessSelf: TenantCreds = {
  ...keyless,
  slug: 'gamma',
  clientEmail: 'gamma-docs@example-project.iam.gserviceaccount.com',
  subject: null,
};

describe('google auth chain', () => {
  const fake = new FakeGoogle();
  let opts: AuthOptions;
  let nowMs = 1_800_000_000_000;
  before(async () => {
    await fake.start();
    fake.registerKey(keyCreds.clientEmail, PUB);
    opts = { ...loadGdrivePolicy(fake.env() as NodeJS.ProcessEnv), now: () => nowMs };
  });
  after(() => fake.stop());
  beforeEach(() => {
    clearTokenCache();
    fake.seen.length = 0;
    fake.signRequests.length = 0;
    fake.signJwtStatus = 200;
    fake.exchangeStatus = 200;
  });

  it('assertionClaims: iss = service account, sub only with DWD_SUBJECT, drive scope, aud = token URL, exp = iat + 3600', () => {
    const c = assertionClaims(keyCreds, opts);
    assert.equal(c.iss, keyCreds.clientEmail);
    assert.equal('sub' in c, false, 'no sub without a subject');
    assert.equal(c.scope, 'https://www.googleapis.com/auth/drive');
    assert.equal(c.aud, opts.oauthTokenUrl);
    assert.equal(c.iat, Math.floor(nowMs / 1000));
    assert.equal(c.exp, (c.iat as number) + 3600);
    assert.equal(assertionClaims(keyDwdCreds, opts).sub, 'docs@alpha.example.test');
  });

  it('shared-drive-reader overrides broad scopes and cannot impersonate or use a key', async () => {
    const reader: TenantCreds = { ...keylessSelf, authProfile: 'shared-drive-reader' };
    await accessToken(reader, opts);
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      fake.signRequests[0]!.claims.scope,
      'https://www.googleapis.com/auth/drive.readonly',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal('sub' in fake.signRequests[0]!.claims, false);
    const calls = fake.seen.length;
    for (const invalid of [
      { ...reader, subject: 'employee@example.test' },
      { ...reader, privateKey: PEM },
      { ...keyCreds, authProfile: 'shared-drive-reader' as const },
    ]) {
      await assert.rejects(() => accessToken(invalid, opts), /Shared Drive/);
    }
    assert.equal(fake.seen.length, calls, 'invalid profile fails before cache or network');
  });

  it('profile and scope rotation cannot reuse a previously broader token', async () => {
    const broad = await accessToken(keylessSelf, opts);
    const reader = await accessToken({ ...keylessSelf, authProfile: 'shared-drive-reader' }, opts);
    assert.notEqual(reader, broad);
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      fake.signRequests[1]!.claims.scope,
      'https://www.googleapis.com/auth/drive.readonly',
    );
    const narrow = await accessToken(keylessSelf, {
      ...opts,
      scopes: ['https://www.googleapis.com/auth/drive.readonly'],
    });
    assert.notEqual(narrow, broad);
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      fake.signRequests[2]!.claims.scope,
      'https://www.googleapis.com/auth/drive.readonly',
    );
  });

  it('key rotation must exchange the new assertion even while an old token is cached', async () => {
    await accessToken(keyCreds, opts);
    const otherPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    await assert.rejects(
      () => accessToken({ ...keyCreds, privateKey: otherPem }, opts),
      /token exchange failed HTTP 400/,
    );
  });

  it('service-account-key: signs RS256 locally (fake verifies with the registered public key); no metadata or signJwt call', async () => {
    const tok = await accessToken(keyCreds, opts);
    assert.match(tok, /^ya29\.alpha-docs-self-/);
    assert.deepEqual(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      fake.seen.map((s) => s.method + ' ' + s.path),
      ['POST /oauth/token'],
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const form = new URLSearchParams(fake.seen[0]!.body as string);
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const [h, p] = form.get('assertion')!.split('.');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(Buffer.from(h!, 'base64url').toString()), {
      alg: 'RS256',
      typ: 'JWT',
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(JSON.parse(Buffer.from(p!, 'base64url').toString()).iss, keyCreds.clientEmail);
    assert.deepEqual(fake.tokens.get(tok), { iss: keyCreds.clientEmail, sub: undefined });
  });

  it('service-account-key + DWD_SUBJECT: the assertion impersonates the subject', async () => {
    const tok = await accessToken(keyDwdCreds, opts);
    assert.deepEqual(fake.tokens.get(tok), {
      iss: keyCreds.clientEmail,
      sub: 'docs@alpha.example.test',
    });
  });

  it('a wrong private key is refused by the exchange with a scrubbed error (no key, no assertion in the message)', async () => {
    const otherPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    await assert.rejects(
      () => accessToken({ ...keyCreds, privateKey: otherPem }, opts),
      (e: unknown) => {
        assert.ok(e instanceof GoogleApiError);
        assert.equal(e.status, 400);
        assert.match(e.message, /token exchange failed HTTP 400/);
        assert.equal(e.message.includes('PRIVATE KEY'), false);
        assert.equal(
          /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/.test(e.message),
          false,
          'no JWT in the message',
        );
        return true;
      },
    );
  });

  it('keyless-dwd: metadata -> signJwt as DWD_GSA_EMAIL (Bearer = metadata token, sub = subject) -> exchange', async () => {
    const tok = await accessToken(keyless, opts);
    assert.deepEqual(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      fake.seen.map((s) => s.method + ' ' + s.path),
      [
        'GET /metadata/token',
        `POST /iam/v1/projects/-/serviceAccounts/${encodeURIComponent(keyless.clientEmail)}:signJwt`,
        'POST /oauth/token',
      ],
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.signRequests[0]!.bearer, META_TOKEN);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.signRequests[0]!.claims.iss, keyless.clientEmail);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.signRequests[0]!.claims.sub, 'docs@beta.example.test');
    assert.deepEqual(fake.tokens.get(tok), {
      iss: keyless.clientEmail,
      sub: 'docs@beta.example.test',
    });
  });

  it("keyless-dwd without a subject: the token is the service account's own (no sub claim)", async () => {
    const tok = await accessToken(keylessSelf, opts);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal('sub' in fake.signRequests[0]!.claims, false);
    assert.deepEqual(fake.tokens.get(tok), { iss: keylessSelf.clientEmail, sub: undefined });
  });

  it('caches per tenant until exp-60s; another tenant gets its own token from its own identity; the metadata token is reused', async () => {
    const t1 = await accessToken(keyless, opts);
    const t2 = await accessToken(keyless, opts);
    assert.equal(t1, t2);
    assert.equal(fake.seen.filter((s) => s.path.endsWith(':signJwt')).length, 1);
    const t3 = await accessToken(keylessSelf, opts);
    assert.notEqual(t3, t1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.ok(fake.seen.at(-2)!.path.includes(encodeURIComponent(keylessSelf.clientEmail)));
    assert.equal(
      fake.seen.filter((s) => s.path === '/metadata/token').length,
      1,
      'metadata token reused',
    );
    const t4 = await accessToken(keyCreds, opts);
    assert.notEqual(t4, t1);
    nowMs += (3599 - 30) * 1000;
    try {
      const t5 = await accessToken(keyless, opts);
      assert.notEqual(t5, t1, 'refreshed past exp-60s');
    } finally {
      nowMs -= (3599 - 30) * 1000;
    }
  });

  it('403 from signJwt: status + delegation hint, no token material; no exchange attempted', async () => {
    fake.signJwtStatus = 403;
    await assert.rejects(
      () => accessToken(keyless, opts),
      (e: unknown) => {
        assert.ok(e instanceof GoogleApiError);
        assert.equal(e.status, 403);
        assert.match(e.message, /signJwt failed HTTP 403/);
        assert.ok(e.message.includes(DWD_HINT));
        assert.equal(e.message.includes(META_TOKEN), false);
        return true;
      },
    );
    assert.equal(fake.seen.filter((s) => s.path === '/oauth/token').length, 0);
  });

  it('401 unauthorized_client from the exchange gets the hint; the echoed assertion is scrubbed; a failed exchange is not cached', async () => {
    fake.exchangeStatus = 401;
    await assert.rejects(
      () => accessToken(keyless, opts),
      (e: unknown) => {
        assert.ok(e instanceof GoogleApiError);
        assert.equal(e.status, 401);
        assert.match(e.message, /unauthorized_client/);
        assert.ok(e.message.includes(DWD_HINT));
        assert.equal(e.message.includes('sig-'), false, 'assertion scrubbed');
        return true;
      },
    );
    fake.exchangeStatus = 200;
    assert.match(await accessToken(keyless, opts), /^ya29\./);
  });

  it('signLocalRs256 produces a compact JWT with the RS256 header', () => {
    const jwt = signLocalRs256({ iss: 'x', aud: 'y', iat: 1, exp: 2, scope: 's' }, PEM);
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(Buffer.from(parts[0]!, 'base64url').toString()), {
      alg: 'RS256',
      typ: 'JWT',
    });
  });
});

describe('scrubbing', () => {
  it('scrubText removes bearer headers, ya29 tokens, JWTs, private keys and token fields', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJmYWtlIjoidHJ1ZSJ9.c2lnbmF0dXJlLXNob3VsZC1uZXZlci1sZWFr'; // gitleaks:allow (synthetic JWT shape)
    const s = scrubText(
      `Authorization: Bearer ${META_TOKEN} {"access_token":"${META_TOKEN}","private_key":"-----BEGIN PRIVATE KEY-----\\nMIIE\\n-----END PRIVATE KEY-----\\n"} assertion=${jwt} raw ${jwt} ok`,
      1000,
    ); // gitleaks:allow (synthetic PEM markers, no key material)
    for (const t of [META_TOKEN, jwt, 'MIIE']) assert.equal(s.includes(t), false, t.slice(0, 10));
    assert.match(s, /Bearer \[REDACTED\]/);
    assert.match(s, /"private_key":"\[REDACTED\]"/);
    assert.match(s, /ok$/);
  });
  it('redactSecrets keeps Drive ids, links and page tokens but redacts secret keys and token-shaped strings', () => {
    const out = redactSecrets({
      id: '1AbC_dEf-9',
      webViewLink: 'https://docs.google.com/document/d/1AbC/edit',
      nextPageToken: '~!!~AI9Fxyz',
      private_key: 'x',
      Authorization: 'Bearer y',
      nested: { token: META_TOKEN, client_email: 'a@b.iam.gserviceaccount.com' },
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    }) as any;
    assert.equal(out.id, '1AbC_dEf-9');
    assert.equal(out.webViewLink, 'https://docs.google.com/document/d/1AbC/edit');
    assert.equal(out.nextPageToken, '~!!~AI9Fxyz');
    assert.equal(out.private_key, '[REDACTED]');
    assert.equal(out.Authorization, '[REDACTED]');
    assert.equal(out.nested.token, '[REDACTED]');
    assert.equal(out.nested.client_email, 'a@b.iam.gserviceaccount.com');
  });
});
