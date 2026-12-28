/**
 * No secret leakage in whoami / redact helpers.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadTeamsPolicy, redactSecrets, whoamiSummary } from '../policy.js';

describe('whoamiSummary — no secret leakage', () => {
  const policy = loadTeamsPolicy({
    TEAMS_WRITES_ENABLED: 'false',
    TEAMS_PINNED_APP_ID: '00000000-0000-0000-0000-000000000003',
  });

  it('includes client id and tenant id but never client secret', () => {
    const secret = 'super-secret-value-DO-NOT-LEAK-9f3a';
    const text = whoamiSummary(
      'alpha',
      {
        tenantId: 'tid-ci-001',
        clientId: 'cid-ci-001',
        clientSecret: secret,
      },
      policy,
      { teamCreatesToday: 0, channelCreatesToday: 0 },
    );
    assert.match(text, /tenant: alpha/);
    assert.match(text, /entraTenantId: tid-ci-001/);
    assert.match(text, /graphClientId: cid-ci-001/);
    assert.match(text, /writesEnabled: false/);
    assert.equal(text.includes(secret), false);
    assert.equal(text.toLowerCase().includes('clientsecret'), false);
    assert.equal(text.includes('super-secret'), false);
  });
});

describe('redactSecrets', () => {
  it('redacts secret-like keys', () => {
    const out = redactSecrets({
      id: 'msg-1',
      client_secret: 'abc',
      nested: { access_token: 'tok', body: 'hello' },
      Authorization: 'Bearer xyz',
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    }) as any;
    assert.equal(out.id, 'msg-1');
    assert.equal(out.client_secret, '[REDACTED]');
    assert.equal(out.nested.access_token, '[REDACTED]');
    assert.equal(out.nested.body, 'hello');
    assert.equal(out.Authorization, '[REDACTED]');
  });

  it('redacts JWT-looking strings', () => {
    // Built at runtime so the fixture is never a literal token in the repository (gitleaks).
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const jwt = ['eyJ' + 'a'.repeat(33), 'b'.repeat(24), 'c'.repeat(43)].join('.');
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const out = redactSecrets({ tokenish: jwt, ok: 'plain' }) as any;
    assert.equal(out.tokenish, '[REDACTED]');
    assert.equal(out.ok, 'plain');
  });
});
