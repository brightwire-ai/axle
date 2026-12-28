/**
 * No secret leakage in whoami / redact helpers.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadOutlookPolicy, redactSecrets, whoamiSummary } from '../policy.js';

describe('whoamiSummary — no secret leakage', () => {
  const policy = loadOutlookPolicy({
    OUTLOOK_CALENDAR_WRITES_ENABLED: 'false',
    OUTLOOK_MAIL_WRITES_ENABLED: 'false',
    OUTLOOK_MAIL_SEND_ALLOWLIST: 'sender@example.test,contact@example.test',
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
      { eventCreatesToday: 0, eventUpdatesToday: 0, mailSendsToday: 0 },
    );
    assert.match(text, /tenant: alpha/);
    assert.match(text, /entraTenantId: tid-ci-001/);
    assert.match(text, /graphClientId: cid-ci-001/);
    assert.match(text, /calendarWritesEnabled: false/);
    assert.match(text, /mailWritesEnabled: false/);
    assert.match(text, /mailSendAllowlistCount: 2/);
    assert.match(text, /sender@example.test/);
    assert.equal(text.includes(secret), false);
    assert.equal(text.toLowerCase().includes('clientsecret'), false);
    assert.equal(text.includes('super-secret'), false);
  });

  it('shows allowlist count only when list is large (no huge dump)', () => {
    const many = Array.from({ length: 12 }, (_, i) => `u${i}@example.com`).join(',');
    const p = loadOutlookPolicy({
      OUTLOOK_MAIL_SEND_ALLOWLIST: many,
    });
    const text = whoamiSummary(
      'alpha',
      { tenantId: 't', clientId: 'c', clientSecret: 'sec-xyz' },
      p,
      { eventCreatesToday: 0, eventUpdatesToday: 0 },
    );
    assert.match(text, /mailSendAllowlistCount: 12/);
    assert.match(text, /mailSendAllowlist: \(12 entries\)/);
    assert.equal(text.includes('u0@example.com'), false);
    assert.equal(text.includes('sec-xyz'), false);
  });
});

describe('redactSecrets', () => {
  it('redacts secret-like keys', () => {
    const out = redactSecrets({
      id: 'evt-1',
      client_secret: 'abc',
      nested: { access_token: 'tok', subject: 'hello' },
      Authorization: 'Bearer xyz',
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    }) as any;
    assert.equal(out.id, 'evt-1');
    assert.equal(out.client_secret, '[REDACTED]');
    assert.equal(out.nested.access_token, '[REDACTED]');
    assert.equal(out.nested.subject, 'hello');
    assert.equal(out.Authorization, '[REDACTED]');
  });

  it('redacts JWT-looking strings', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'; // gitleaks:allow (synthetic JWT shape, no real claims)
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const out = redactSecrets({ tokenish: jwt, ok: 'plain' }) as any;
    assert.equal(out.tokenish, '[REDACTED]');
    assert.equal(out.ok, 'plain');
  });

  it('does not redact Graph Outlook event ids (AAMk...)', () => {
    const eid = 'AAMkADM5NWI2ZDFlLTBjNzktNDM0Yi1hOWQ1LWRlMzI5YzQ2AAA=';
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const out = redactSecrets({ id: eid, subject: 'hi' }) as any;
    assert.equal(out.id, eid);
    assert.equal(out.subject, 'hi');
  });
});
