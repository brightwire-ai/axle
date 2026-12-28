/**
 * Keyless DWD auth chain with a stubbed fetch (no network): metadata -> signJwt -> token
 * exchange with the right claims (incl. sub = mailbox), caching per (slug, mailbox),
 * 403 delegation hint, and no token material in error text.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  type AuthOptions,
  clearTokenCache,
  DWD_HINT,
  dwdClaims,
  GoogleApiError,
  mailboxToken,
  signJwt,
} from '../google-auth.js';
import { setFetchImpl } from '../http.js';
import { loadGmailPolicy, redactSecrets, scrubText } from '../policy.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  dwdGsaEmail: 'alpha-gmail@example-project.iam.gserviceaccount.com',
  mailboxes: ['ops@example.test', 'billing@example.test'],
};
const other: TenantCreds = {
  slug: 'beta',
  dwdGsaEmail: 'beta-gmail@example-project.iam.gserviceaccount.com',
  mailboxes: ['ops@example.test'],
};

const META_TOKEN = 'ya29.META-TOKEN-must-never-appear-in-errors-0000000000';
const SIGNED_JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJmYWtlIjoidHJ1ZSJ9.c2lnbmF0dXJlLXNob3VsZC1uZXZlci1sZWFr'; // gitleaks:allow (synthetic JWT shape)
const GMAIL_TOKEN = 'ya29.GMAIL-TOKEN-must-never-appear-in-errors-1111111111';

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('dwd auth chain', () => {
  const calls: Call[] = [];
  let nowMs = 1_800_000_000_000;
  const policy = loadGmailPolicy({
    GCE_METADATA_URL: 'http://metadata.example.test/token',
    GOOGLE_IAMCREDENTIALS_BASE: 'https://iam.example.test/v1',
    GOOGLE_OAUTH_TOKEN_URL: 'https://oauth.example.test/token',
    GMAIL_API_BASE: 'https://gmail.example.test/gmail/v1',
  } as NodeJS.ProcessEnv);
  const opts: AuthOptions = { ...policy, now: () => nowMs };
  let signStatus = 200;
  let exchangeStatus = 200;
  let exchangeBody: unknown = { access_token: GMAIL_TOKEN, expires_in: 3599, token_type: 'Bearer' };
  let tokenSeq = 0;

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    signStatus = 200;
    exchangeStatus = 200;
    tokenSeq = 0;
    exchangeBody = { access_token: GMAIL_TOKEN, expires_in: 3599, token_type: 'Bearer' };
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>))
        headers[k.toLowerCase()] = v;
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), headers, body });
      if (url === 'http://metadata.example.test/token') {
        assert.equal(headers['metadata-flavor'], 'Google');
        return json(200, { access_token: META_TOKEN, expires_in: 3599, token_type: 'Bearer' });
      }
      if (url.startsWith('https://iam.example.test/v1/')) {
        if (signStatus !== 200)
          return json(signStatus, {
            error: {
              code: signStatus,
              message:
                "Permission 'iam.serviceAccounts.signJwt' denied on resource (or it may not exist).",
              status: 'PERMISSION_DENIED',
            },
          });
        return json(200, { keyId: 'k1', signedJwt: SIGNED_JWT });
      }
      if (url === 'https://oauth.example.test/token') {
        if (exchangeStatus !== 200) return json(exchangeStatus, exchangeBody);
        tokenSeq++;
        return json(200, {
          ...(exchangeBody as object),
          access_token: `${GMAIL_TOKEN}-${tokenSeq}`,
        });
      }
      return json(404, { error: `no stub for ${url}` });
    });
  });
  afterEach(() => {
    setFetchImpl(null);
    clearTokenCache();
  });

  it('dwdClaims: iss = DWD GSA, sub = mailbox, read-only scope, aud = token URL, exp = iat + 3600', () => {
    const c = dwdClaims(creds, 'ops@example.test', opts);
    assert.equal(c.iss, creds.dwdGsaEmail);
    assert.equal(c.sub, 'ops@example.test');
    assert.equal(c.scope, 'https://www.googleapis.com/auth/gmail.readonly');
    assert.equal(c.aud, 'https://oauth.example.test/token');
    assert.equal(c.iat, Math.floor(nowMs / 1000));
    assert.equal(c.exp, (c.iat as number) + 3600);
  });

  it('runs metadata -> signJwt (Bearer = metadata token, payload claims) -> jwt-bearer exchange', async () => {
    const tok = await mailboxToken(creds, 'ops@example.test', opts);
    assert.equal(tok, `${GMAIL_TOKEN}-1`);
    assert.deepEqual(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      calls.map((c) => c.method + ' ' + c.url),
      [
        'GET http://metadata.example.test/token',
        `POST https://iam.example.test/v1/projects/-/serviceAccounts/${encodeURIComponent(creds.dwdGsaEmail)}:signJwt`,
        'POST https://oauth.example.test/token',
      ],
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const sign = calls[1]!;
    // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
    assert.equal(sign.headers['authorization'], `Bearer ${META_TOKEN}`);
    assert.equal(sign.headers['content-type'], 'application/json');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const payload = JSON.parse(JSON.parse(sign.body!).payload);
    assert.equal(payload.iss, creds.dwdGsaEmail);
    assert.equal(payload.sub, 'ops@example.test');
    assert.equal(payload.scope, 'https://www.googleapis.com/auth/gmail.readonly');
    assert.equal(payload.aud, 'https://oauth.example.test/token');
    assert.equal(payload.exp - payload.iat, 3600);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const ex = calls[2]!;
    assert.equal(ex.headers['content-type'], 'application/x-www-form-urlencoded');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const form = new URLSearchParams(ex.body!);
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    assert.equal(form.get('assertion'), SIGNED_JWT);
    // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
    assert.equal(ex.headers['authorization'], undefined, 'exchange carries no bearer');
  });

  it('caches per (slug, mailbox) until exp-60s; different mailbox or tenant signs again with its own iss/sub', async () => {
    const t1 = await mailboxToken(creds, 'ops@example.test', opts);
    const t2 = await mailboxToken(creds, 'ops@example.test', opts);
    assert.equal(t1, t2);
    assert.equal(calls.filter((c) => c.url.endsWith(':signJwt')).length, 1);

    const t3 = await mailboxToken(creds, 'billing@example.test', opts);
    assert.notEqual(t3, t1);
    assert.equal(calls.filter((c) => c.url.endsWith(':signJwt')).length, 2);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(JSON.parse(JSON.parse(calls.at(-2)!.body!).payload).sub, 'billing@example.test');
    assert.equal(
      calls.filter((c) => c.url.includes('metadata')).length,
      1,
      'metadata token reused',
    );

    const t4 = await mailboxToken(other, 'ops@example.test', opts);
    assert.notEqual(t4, t1, "same mailbox, other tenant -> other tenant's GSA and a fresh token");
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.ok(calls.at(-2)!.url.includes(encodeURIComponent(other.dwdGsaEmail)));

    // Past exp-60s the cached token is refreshed.
    nowMs += (3599 - 30) * 1000;
    const t5 = await mailboxToken(creds, 'ops@example.test', opts);
    assert.notEqual(t5, t1);
    nowMs -= (3599 - 30) * 1000;
  });

  it('403 from signJwt: status + delegation hint, no token material in the message', async () => {
    signStatus = 403;
    await assert.rejects(
      () => mailboxToken(creds, 'ops@example.test', opts),
      (e: unknown) => {
        assert.ok(e instanceof GoogleApiError);
        assert.equal(e.status, 403);
        assert.match(e.message, /signJwt failed HTTP 403/);
        assert.match(e.message, /iam\.serviceAccounts\.signJwt/);
        assert.ok(e.message.includes(DWD_HINT));
        assert.equal(e.message.includes(META_TOKEN), false);
        return true;
      },
    );
    assert.equal(
      calls.filter((c) => c.url.includes('oauth')).length,
      0,
      'no exchange after a failed signJwt',
    );
  });

  it('401 from token exchange (unauthorized_client) gets the hint; body is scrubbed', async () => {
    exchangeStatus = 401;
    exchangeBody = {
      error: 'unauthorized_client',
      error_description: 'Client is unauthorized to retrieve access tokens using this method.',
      access_token: GMAIL_TOKEN,
      signedJwt: SIGNED_JWT,
    };
    await assert.rejects(
      () => mailboxToken(creds, 'ops@example.test', opts),
      (e: unknown) => {
        assert.ok(e instanceof GoogleApiError);
        assert.equal(e.status, 401);
        assert.match(e.message, /token exchange failed HTTP 401/);
        assert.match(e.message, /unauthorized_client/);
        assert.ok(e.message.includes(DWD_HINT));
        for (const s of [GMAIL_TOKEN, SIGNED_JWT, META_TOKEN])
          assert.equal(e.message.includes(s), false, `leaked ${s.slice(0, 12)}`);
        return true;
      },
    );
  });

  it('500 from token exchange carries no hint; a failed exchange is not cached', async () => {
    exchangeStatus = 500;
    exchangeBody = { error: 'internal' };
    await assert.rejects(
      () => mailboxToken(creds, 'ops@example.test', opts),
      (e: unknown) =>
        e instanceof GoogleApiError && e.status === 500 && !e.message.includes('signJwt on'),
    );
    exchangeStatus = 200;
    exchangeBody = { access_token: GMAIL_TOKEN, expires_in: 3599 };
    assert.equal(await mailboxToken(creds, 'ops@example.test', opts), `${GMAIL_TOKEN}-1`);
  });

  it('signJwt alone returns the assertion without exchanging it', async () => {
    assert.equal(await signJwt(creds, 'ops@example.test', opts), SIGNED_JWT);
    assert.equal(calls.length, 2);
  });
});

describe('scrubbing', () => {
  it('scrubText removes bearer headers, ya29 tokens, JWTs and token fields', () => {
    const s = scrubText(
      `Authorization: Bearer ${META_TOKEN} body {"access_token":"${GMAIL_TOKEN}","signedJwt":"${SIGNED_JWT}"} assertion=${SIGNED_JWT} raw ${SIGNED_JWT} ok`,
    );
    for (const t of [META_TOKEN, GMAIL_TOKEN, SIGNED_JWT]) assert.equal(s.includes(t), false);
    assert.match(s, /Bearer \[REDACTED\]/);
    assert.match(s, /"access_token":"\[REDACTED\]"/);
    assert.match(s, /ok$/);
  });
  it('redactSecrets keeps Gmail paging tokens and ids but redacts secret keys and token-shaped strings', () => {
    const out = redactSecrets({
      nextPageToken: 'EXAMPLE-page-token-0123456789abcdef',
      id: '18f2a1b2c3d4e5f6',
      historyId: '123456',
      access_token: 'x',
      Authorization: 'Bearer y',
      nested: { token: GMAIL_TOKEN, jwtish: SIGNED_JWT, leaked: GMAIL_TOKEN, subject: 'hi' },
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    }) as any;
    assert.equal(out.nextPageToken, 'EXAMPLE-page-token-0123456789abcdef');
    assert.equal(out.id, '18f2a1b2c3d4e5f6');
    assert.equal(out.historyId, '123456');
    assert.equal(out.access_token, '[REDACTED]');
    assert.equal(out.Authorization, '[REDACTED]');
    assert.equal(out.nested.token, '[REDACTED]');
    assert.equal(out.nested.jwtish, '[REDACTED]');
    assert.equal(out.nested.leaked, '[REDACTED]');
    assert.equal(out.nested.subject, 'hi');
  });
});
