/**
 * Per-tenant policy (tenant-policy.ts, recipients.ts): strict recipient parsing and
 * bypass attempts, policy file parsing, request-time loading, env AND tenant
 * layering, gates, validators, update_event's existing-attendee guard, whoami,
 * and the HTTP path end to end. No real network.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearTokenCache, setGraphFetchImpl, updateEvent } from '../graph.js';
import {
  loadOutlookPolicy,
  SafetyError,
  validateCreateEventArgs,
  validateSendMailArgs,
  validateUpdateEventArgs,
  whoamiSummary,
} from '../policy.js';
import { normalizeDomain, parseStrictAddress, recipientDomainViolation } from '../recipients.js';
import { createApp } from '../server.js';
import {
  calendarWritesGate,
  DirTenantPolicySource,
  draftMailboxGate,
  effectiveOutlookPolicy,
  mailDraftsGate,
  mailReadGate,
  mailWritesGate,
  NO_TENANT_POLICY,
  NoTenantPolicySource,
  parseTenantPolicy,
  type TenantPolicyStatus,
  tenantPolicySourceFromEnv,
} from '../tenant-policy.js';

const ALLOWED = ['allowed.test'];

function loaded(policy: TenantPolicyStatus['policy']): TenantPolicyStatus {
  return { state: 'loaded', source: '/etc/mcp/tenant-policy/alpha.json', policy };
}

describe('parseStrictAddress / recipientDomainViolation — allowed forms', () => {
  it('accepts plain ASCII addresses in an allowed domain, case-insensitively', () => {
    for (const a of [
      'a@allowed.test',
      'A@ALLOWED.TEST',
      'first.last+tag@allowed.test',
      "o'brien@allowed.test",
      '  a@allowed.test  ',
      'a@allowed.test\r\n',
    ]) {
      assert.equal(recipientDomainViolation(a, ALLOWED), null, a);
    }
    const p = parseStrictAddress('Mixed.Case@Allowed.Test');
    assert.ok(p.ok);
    assert.equal(p.ok && p.domain, 'allowed.test');
  });
});

describe('recipient-domain bypass attempts are refused', () => {
  const attempts: [string, RegExp][] = [
    // display-name tricks (even when the angle address is inside the allowed domain)
    ['"CEO" <evil@evil.test>', /display names/],
    ['CEO <a@allowed.test>', /display names/],
    ['a@allowed.test <evil@evil.test>', /display names/],
    ['<evil@evil.test>', /display names/],
    // route-addr and source routes
    ['@allowed.test:evil@evil.test', /display names/],
    ['<@allowed.test:evil@evil.test>', /display names/],
    // several @ / quoted local parts
    ['evil@evil.test@allowed.test', /exactly one '@'/],
    ['"evil@evil.test"@allowed.test', /display names/],
    // lists smuggled in one entry
    ['a@allowed.test,evil@evil.test', /display names/],
    ['a@allowed.test;evil@evil.test', /display names/],
    // percent / bang routing
    ['evil%evil.test@allowed.test', /routing forms/],
    ['evil.test!evil@allowed.test', /routing forms/],
    // comments, whitespace, header injection
    ['a@allowed.test(evil@evil.test)', /display names/],
    ['a@allowed.test\nBcc: evil@evil.test', /display names|whitespace/],
    ['a\t@allowed.test', /whitespace/],
    ['a @allowed.test', /whitespace/],
    ['a@allowed.test\u0000', /whitespace and control/],
    ['mailto:a@allowed.test', /display names/],
    // IDN / confusables: Cyrillic a, Cyrillic e, fullwidth at, zero-width space, soft hyphen
    ['a@аllowed.test', /non-ASCII/],
    ['a@allowed.tеst', /non-ASCII/],
    ['a＠allowed.test', /non-ASCII/],
    ['a@allowed.test​', /non-ASCII/],
    ['a@allo­wed.test', /non-ASCII/],
    // IP literals and malformed domains
    ['a@[127.0.0.1]', /display names/],
    ['a@127.0.0.1', /not a plain ASCII host name/],
    ['a@allowed.test.', /not a plain ASCII host name/],
    ['a@-allowed.test', /not a plain ASCII host name/],
    ['a@allowed', /not a plain ASCII host name/],
    ['.a@allowed.test', /dot-atom/],
    ['a..b@allowed.test', /dot-atom/],
    ['@allowed.test', /dot-atom/],
    ['a@', /not a plain ASCII host name/],
    ['no-at-sign', /exactly one '@'/],
    // outside domains: subdomain, suffix and prefix look-alikes, punycode look-alike
    ['a@sub.allowed.test', /not in the tenant's allowed recipient domains/],
    ['a@allowed.test.evil.test', /not in the tenant's allowed recipient domains/],
    ['a@evilallowed.test', /not in the tenant's allowed recipient domains/],
    ['a@allowed-test.evil', /not in the tenant's allowed recipient domains/],
    ['a@xn--llowed-2nf.test', /not in the tenant's allowed recipient domains/],
    ['a@evil.test', /not in the tenant's allowed recipient domains/],
  ];
  for (const [addr, why] of attempts) {
    it(`refuses ${JSON.stringify(addr)}`, () => {
      const v = recipientDomainViolation(addr, ALLOWED);
      assert.ok(v, `expected a violation for ${JSON.stringify(addr)}`);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.match(v!, why);
    });
  }

  it('refuses an over-long address', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(recipientDomainViolation(`${'a'.repeat(320)}@allowed.test`, ALLOWED)!, /320/);
  });
});

describe('normalizeDomain', () => {
  it('lowercases plain host names and refuses anything else', () => {
    assert.equal(normalizeDomain(' Example.COM '), 'example.com');
    assert.equal(normalizeDomain('mail.example.xn--p1ai'), 'mail.example.xn--p1ai');
    assert.equal(
      normalizeDomain('1example.co.uk'),
      '1example.co.uk',
      'only the top label must start with a letter',
    );
    for (const d of [
      '@example.com',
      '*.example.com',
      'example.com.',
      'example',
      'exa mple.com',
      '1.2.3.4',
      'example.123',
      'example.1a',
      'exаmple.com',
      '',
    ]) {
      assert.equal(normalizeDomain(d), null, d);
    }
  });
});

describe('parseTenantPolicy', () => {
  it('accepts the documented keys, lowercases and dedupes lists', () => {
    const policy = parseTenantPolicy({
      mailRead: true,
      mailWrites: true,
      calendarWrites: false,
      sendAs: ['Assistant@Allowed.Test', 'assistant@allowed.test'],
      allowedRecipientDomains: ['Allowed.Test', 'other.test', 'allowed.test'],
    });
    assert.deepEqual(policy, {
      mailRead: true,
      mailWrites: true,
      calendarWrites: false,
      sendAs: ['assistant@allowed.test'],
      allowedRecipientDomains: ['allowed.test', 'other.test'],
    });
    assert.deepEqual(parseTenantPolicy({}), {});
    assert.deepEqual(
      parseTenantPolicy({ mailReadMailboxes: ['Agent@Allowed.Test', 'agent@allowed.test'] }),
      { mailReadMailboxes: ['agent@allowed.test'] },
    );
    assert.deepEqual(
      parseTenantPolicy({ draftMailboxes: ['Agent@Allowed.Test', 'agent@allowed.test'] }),
      { draftMailboxes: ['agent@allowed.test'] },
    );
  });

  it('refuses unknown keys: a misspelt key must not silently leave a guard off', () => {
    assert.throws(
      () => parseTenantPolicy({ mailWrites: true, alowedRecipientDomains: ['allowed.test'] }),
      /unknown key\(s\) alowedRecipientDomains \(known: mailRead, mailWrites, mailDrafts, calendarWrites, allowExternalAttendees, sendAs, allowedRecipientDomains, mailReadMailboxes, draftMailboxes, calendarMailboxes, personScope, personScopeServiceIdentities, personMailboxes\)/,
    );
    assert.throws(
      () => parseTenantPolicy({ calendarWrite: false, blockedDomains: ['x'] }),
      /unknown key\(s\) blockedDomains, calendarWrite/,
    );
  });

  it('refuses wrong types and invalid entries', () => {
    assert.throws(() => parseTenantPolicy([]), /JSON object/);
    assert.throws(() => parseTenantPolicy(null), /JSON object/);
    assert.throws(
      () => parseTenantPolicy({ mailWrites: 'true' }),
      /mailWrites must be true or false/,
    );
    assert.throws(() => parseTenantPolicy({ sendAs: 'a@allowed.test' }), /sendAs must be a list/);
    assert.throws(() => parseTenantPolicy({ sendAs: ['CEO <a@allowed.test>'] }), /sendAs entry/);
    assert.throws(
      () => parseTenantPolicy({ allowedRecipientDomains: ['@allowed.test'] }),
      /allowedRecipientDomains entry/,
    );
    assert.throws(
      () => parseTenantPolicy({ allowedRecipientDomains: ['*.allowed.test'] }),
      /allowedRecipientDomains entry/,
    );
    assert.throws(() => parseTenantPolicy({ allowedRecipientDomains: [1] }), /list of strings/);
    assert.throws(
      () => parseTenantPolicy({ mailReadMailboxes: 'a@allowed.test' }),
      /mailReadMailboxes must be a list/,
    );
    assert.throws(
      () => parseTenantPolicy({ mailReadMailboxes: ['Agent <a@allowed.test>'] }),
      /mailReadMailboxes entry/,
    );
    assert.throws(
      () => parseTenantPolicy({ draftMailboxes: 'a@allowed.test' }),
      /draftMailboxes must be a list/,
    );
    assert.throws(
      () => parseTenantPolicy({ draftMailboxes: ['Boss <a@allowed.test>'] }),
      /draftMailboxes entry .*plain mailbox address/,
    );
    assert.throws(
      () => parseTenantPolicy({ draftMailboxes: [1] }),
      /draftMailboxes must be a list of strings/,
    );
    assert.throws(
      () => parseTenantPolicy({ draftMailboxes: ['not-an-email'] }),
      /draftMailboxes entry/,
    );
    assert.throws(
      () => parseTenantPolicy({ draftMailboxes: ['00000000-0000-0000-0000-000000000001'] }),
      /draftMailboxes entry/,
    );
    assert.throws(
      () => parseTenantPolicy({ draftMailboxes: ['assistant@*.allowed.test'] }),
      /draftMailboxes entry/,
    );
    assert.throws(
      () => parseTenantPolicy({ draftMailboxes: { '0': 'a@allowed.test' } }),
      /draftMailboxes must be a list/,
    );
  });
});

describe('DirTenantPolicySource (request time)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'outlook-tenant-policy-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('missing file = state missing (opt-ins off); files are re-read on every call', () => {
    const src = new DirTenantPolicySource(dir);
    assert.deepEqual(src.forSlug('alpha'), {
      state: 'missing',
      source: join(dir, 'alpha.json'),
      policy: {},
    });
    writeFileSync(
      join(dir, 'alpha.json'),
      JSON.stringify({ mailWrites: true, allowedRecipientDomains: ['allowed.test'] }),
    );
    const st = src.forSlug('alpha');
    assert.equal(st.state, 'loaded');
    assert.equal(st.source, join(dir, 'alpha.json'));
    assert.deepEqual(st.policy.allowedRecipientDomains, ['allowed.test']);
    assert.equal(
      src.forSlug('beta').state,
      'missing',
      "one tenant's file never applies to another",
    );
    unlinkSync(join(dir, 'alpha.json'));
    assert.equal(src.forSlug('alpha').state, 'missing');
  });

  it('an unreadable, malformed or invalid file is state invalid (fail closed)', () => {
    const src = new DirTenantPolicySource(dir);
    writeFileSync(join(dir, 'alpha.json'), '{not json');
    assert.equal(src.forSlug('alpha').state, 'invalid');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(src.forSlug('alpha').error!, /not valid JSON/);
    writeFileSync(join(dir, 'alpha.json'), JSON.stringify({ mailWrites: 'yes' }));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(src.forSlug('alpha').error!, /mailWrites must be true or false/);
    writeFileSync(join(dir, 'alpha.json'), JSON.stringify({ sendAs: ['x'.repeat(70_000)] }));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(src.forSlug('alpha').error!, /exceeds/);
    writeFileSync(
      join(dir, 'alpha.json'),
      JSON.stringify({ mailWrites: true, calendarWrite: true }),
    );
    assert.equal(src.forSlug('alpha').state, 'invalid');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(src.forSlug('alpha').error!, /unknown key\(s\) calendarWrite/);
    assert.equal(src.forSlug('../alpha').state, 'invalid');
  });

  it('MCP_TENANT_POLICY_DIR selects the source; unset = no tenant policy for anyone', () => {
    assert.ok(
      tenantPolicySourceFromEnv({ MCP_TENANT_POLICY_DIR: dir } as NodeJS.ProcessEnv) instanceof
        DirTenantPolicySource,
    );
    const none = tenantPolicySourceFromEnv({} as NodeJS.ProcessEnv);
    assert.ok(none instanceof NoTenantPolicySource);
    assert.equal(none.forSlug('alpha').state, 'none');
    assert.equal(none.describe(), 'none');
  });
});

describe('effectiveOutlookPolicy — env AND tenant', () => {
  const envOn = loadOutlookPolicy({
    OUTLOOK_CALENDAR_WRITES_ENABLED: 'true',
    OUTLOOK_MAIL_WRITES_ENABLED: 'true',
    OUTLOOK_MAIL_SEND_ALLOWLIST: 'sender@allowed.test',
  });
  const envOff = loadOutlookPolicy({});

  it('no tenant policies on the server: exactly the env policy for calendar writes and send_mail (backward compatible); no mail read, no drafts, no recipient restriction', () => {
    for (const env of [envOn, envOff]) {
      const eff = effectiveOutlookPolicy(env);
      assert.equal(eff.calendarWritesEnabled, env.calendarWritesEnabled);
      assert.equal(eff.mailWritesEnabled, env.mailWritesEnabled);
      assert.deepEqual(eff.mailSendAllowlist, env.mailSendAllowlist);
      assert.equal(eff.mailSendAllowlistSource, 'OUTLOOK_MAIL_SEND_ALLOWLIST');
      assert.equal(eff.allowedRecipientDomains, null);
      assert.equal(eff.mailReadEnabled, false);
      assert.equal(
        eff.mailDraftsEnabled,
        false,
        'drafts are new: a tenant opt-in even without tenant policies',
      );
      assert.equal(eff.tenant.state, 'none');
    }
  });

  it('tenant policies in use: a write needs the env flag AND the tenant key set to true', () => {
    const table: [boolean, boolean | undefined, boolean][] = [
      [true, undefined, false],
      [true, true, true],
      [true, false, false],
      [false, undefined, false],
      [false, true, false],
      [false, false, false],
    ];
    for (const [env, tenant, want] of table) {
      const e = loadOutlookPolicy({
        OUTLOOK_CALENDAR_WRITES_ENABLED: String(env),
        OUTLOOK_MAIL_WRITES_ENABLED: String(env),
      });
      const eff = effectiveOutlookPolicy(e, loaded({ calendarWrites: tenant, mailWrites: tenant }));
      assert.equal(eff.calendarWritesEnabled, want, `env=${env} tenant=${tenant}`);
      assert.equal(eff.mailWritesEnabled, want, `env=${env} tenant=${tenant}`);
      assert.equal(eff.mailDraftsEnabled, want, `env=${env} tenant=${tenant}`);
    }
  });

  it('a tenant without a file while tenant policies are in use (state missing) gets no writes and no mail read, env on or not', () => {
    const eff = effectiveOutlookPolicy(envOn, {
      state: 'missing',
      source: '/etc/mcp/tenant-policy/newcomer.json',
      policy: {},
    });
    assert.equal(eff.calendarWritesEnabled, false);
    assert.equal(eff.mailWritesEnabled, false);
    assert.equal(eff.mailDraftsEnabled, false);
    assert.equal(eff.mailReadEnabled, false);
    assert.equal(eff.allowedRecipientDomains, null);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calendarWritesGate(eff, 'newcomer', 'create_event')!,
      /no tenant policy for 'newcomer' \(\/etc\/mcp\/tenant-policy\/newcomer.json absent\) and calendarWrites is a tenant opt-in/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      mailDraftsGate(eff, 'newcomer', 'create_draft')!,
      /mail writes disabled for tenant 'newcomer'/,
    );
  });

  it('sendAs replaces the env allowlist for that tenant; allowedRecipientDomains narrows recipients', () => {
    const eff = effectiveOutlookPolicy(
      envOn,
      loaded({ sendAs: ['assistant@allowed.test'], allowedRecipientDomains: ALLOWED }),
    );
    assert.deepEqual(eff.mailSendAllowlist, ['assistant@allowed.test']);
    assert.match(eff.mailSendAllowlistSource, /tenant policy sendAs/);
    assert.deepEqual(eff.allowedRecipientDomains, ALLOWED);
    assert.deepEqual(eff.global.mailSendAllowlist, ['sender@allowed.test']);
  });

  it('an invalid tenant policy refuses every write and mail read, and restricts recipients to nothing', () => {
    const st: TenantPolicyStatus = {
      state: 'invalid',
      source: '/x/alpha.json',
      policy: {},
      error: 'bad',
    };
    const eff = effectiveOutlookPolicy(envOn, st);
    assert.equal(eff.calendarWritesEnabled, false);
    assert.equal(eff.mailWritesEnabled, false);
    assert.equal(eff.mailReadEnabled, false);
    assert.deepEqual(eff.mailSendAllowlist, []);
    assert.deepEqual(eff.allowedRecipientDomains, []);
  });

  it('mail read is a tenant opt-in (mailRead must be exactly true)', () => {
    assert.equal(effectiveOutlookPolicy(envOn, loaded({ mailRead: true })).mailReadEnabled, true);
    assert.equal(effectiveOutlookPolicy(envOn, loaded({ mailRead: false })).mailReadEnabled, false);
    assert.equal(effectiveOutlookPolicy(envOn, loaded({})).mailReadEnabled, false);
  });

  it('draftMailboxes only narrows: absent leaves every mailbox, a list never turns drafts or send on', () => {
    const absent = effectiveOutlookPolicy(envOn, loaded({ mailDrafts: true }));
    assert.equal(absent.draftMailboxes, undefined);
    assert.equal(draftMailboxGate(absent, 'alpha', 'anyone@allowed.test', 'create_draft'), null);
    assert.equal(
      draftMailboxGate(absent, 'alpha', '00000000-0000-0000-0000-000000000001', 'update_draft'),
      null,
    );
    const narrowed = effectiveOutlookPolicy(
      envOn,
      loaded(parseTenantPolicy({ mailDrafts: true, draftMailboxes: ['Agent@Allowed.Test'] })),
    );
    assert.deepEqual(narrowed.draftMailboxes, ['agent@allowed.test']);
    assert.equal(narrowed.mailDraftsEnabled, true);
    assert.equal(narrowed.mailWritesEnabled, false, 'the list does not enable send');
    assert.equal(draftMailboxGate(narrowed, 'alpha', ' AGENT@allowed.test ', 'create_draft'), null);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      draftMailboxGate(narrowed, 'alpha', 'other@allowed.test', 'create_draft')!,
      /draftMailboxes for 'alpha'/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      draftMailboxGate(narrowed, 'alpha', '00000000-0000-0000-0000-000000000001', 'update_draft')!,
      /object id is not on the list/,
    );
    const listOnly = effectiveOutlookPolicy(
      envOn,
      loaded({ draftMailboxes: ['agent@allowed.test'] }),
    );
    assert.equal(listOnly.mailDraftsEnabled, false, 'the list never enables drafts');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(mailDraftsGate(listOnly, 'alpha', 'create_draft')!, /mailDrafts or mailWrites/);
    const invalid = effectiveOutlookPolicy(envOn, {
      state: 'invalid',
      source: '/x/alpha.json',
      policy: {},
      error: 'bad',
    });
    assert.deepEqual(invalid.draftMailboxes, []);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      draftMailboxGate(invalid, 'alpha', 'agent@allowed.test', 'create_draft')!,
      /draftMailboxes/,
    );
  });
});

describe('gates name the layer that refused', () => {
  const envOn = loadOutlookPolicy({
    OUTLOOK_CALENDAR_WRITES_ENABLED: 'true',
    OUTLOOK_MAIL_WRITES_ENABLED: 'true',
    OUTLOOK_MAIL_SEND_ALLOWLIST: 'sender@allowed.test',
  });

  it('env flag off: the existing env message, whatever the tenant says', () => {
    const eff = effectiveOutlookPolicy(
      loadOutlookPolicy({}),
      loaded({ calendarWrites: true, mailWrites: true }),
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calendarWritesGate(eff, 'alpha', 'create_event')!,
      /OUTLOOK_CALENDAR_WRITES_ENABLED!=true/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      mailWritesGate(eff, 'alpha', 'send_mail', true)!,
      /OUTLOOK_MAIL_WRITES_ENABLED!=true/,
    );
  });

  it('tenant off: names the tenant policy key and file', () => {
    const eff = effectiveOutlookPolicy(envOn, loaded({ calendarWrites: false, mailWrites: false }));
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calendarWritesGate(eff, 'alpha', 'update_event')!,
      /disabled for tenant 'alpha' by the hub tenant policy \(calendarWrites/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      mailWritesGate(eff, 'alpha', 'send_mail', true)!,
      /mailWrites is not true in \/etc\/mcp\/tenant-policy\/alpha.json/,
    );
  });

  it('invalid tenant policy: says so (fail closed)', () => {
    const eff = effectiveOutlookPolicy(envOn, {
      state: 'invalid',
      source: '/x/alpha.json',
      policy: {},
      error: 'not valid JSON',
    });
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calendarWritesGate(eff, 'alpha', 'create_event')!,
      /tenant policy for 'alpha' is invalid \(not valid JSON/,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(mailReadGate(eff, 'alpha', 'list_messages')!, /invalid/);
  });

  it('empty sender allowlist fails closed, naming the tenant list when it came from the tenant', () => {
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      mailWritesGate(
        effectiveOutlookPolicy(envOn, loaded({ mailWrites: true, sendAs: [] })),
        'alpha',
        'send_mail',
        true,
      )!,
      /sendAs list is empty/,
    );
    const noList = effectiveOutlookPolicy(
      loadOutlookPolicy({ OUTLOOK_MAIL_WRITES_ENABLED: 'true' }),
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      mailWritesGate(noList, 'alpha', 'send_mail', true)!,
      /OUTLOOK_MAIL_SEND_ALLOWLIST/,
    );
    const drafts = effectiveOutlookPolicy(
      loadOutlookPolicy({ OUTLOOK_MAIL_WRITES_ENABLED: 'true' }),
      loaded({ mailWrites: true }),
    );
    assert.equal(mailDraftsGate(drafts, 'alpha', 'create_draft'), null, 'drafts need no sender');
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      mailDraftsGate(noList, 'alpha', 'create_draft')!,
      /this server has no tenant policies .* mailWrites is a tenant opt-in/,
    );
  });

  it('all allowed: null', () => {
    const eff = effectiveOutlookPolicy(
      envOn,
      loaded({ mailRead: true, calendarWrites: true, mailWrites: true }),
    );
    assert.equal(calendarWritesGate(eff, 'alpha', 'create_event'), null);
    assert.equal(mailWritesGate(eff, 'alpha', 'send_mail', true), null);
    assert.equal(mailReadGate(eff, 'alpha', 'list_messages'), null);
  });
});

describe('validators enforce allowedRecipientDomains', () => {
  const mail = {
    mailSendAllowlist: ['sender@allowed.test'],
    maxMailRecipients: 20,
    maxMailBodyChars: 1000,
    maxMailSubjectChars: 100,
  };
  const base = { from: 'sender@allowed.test', subject: 'Hi', body: 'x' };

  it('send_mail: every to/cc/bcc must be inside the domains', () => {
    const strict = { ...mail, allowedRecipientDomains: ALLOWED };
    assert.deepEqual(
      validateSendMailArgs({ ...base, to: ['A@Allowed.Test'], cc: ['b@allowed.test'] }, strict).to,
      ['A@Allowed.Test'],
    );
    assert.throws(
      () => validateSendMailArgs({ ...base, to: ['x@evil.test'] }, strict),
      /to "x@evil.test" is outside the tenant's allowed recipient domains \(allowed.test\)/,
    );
    assert.throws(
      () => validateSendMailArgs({ ...base, to: ['a@allowed.test'], cc: ['x@evil.test'] }, strict),
      /cc "x@evil.test" is outside/,
    );
    assert.throws(
      () => validateSendMailArgs({ ...base, to: ['a@allowed.test'], bcc: ['x@evil.test'] }, strict),
      /bcc "x@evil.test" is outside/,
    );
    assert.throws(
      () => validateSendMailArgs({ ...base, to: ['"Boss" <x@evil.test>'] }, strict),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /display names/);
        return true;
      },
    );
    assert.throws(
      () => validateSendMailArgs({ ...base, to: ['a@allowed.test,x@evil.test'] }, strict),
      /refused/,
    );
    assert.throws(
      () =>
        validateSendMailArgs(
          { ...base, to: ['a@allowed.test'] },
          { ...mail, allowedRecipientDomains: [] },
        ),
      /allowed recipient domains \(none\)/,
    );
  });

  it("send_mail without a tenant domain list: today's behaviour (only '@' is required)", () => {
    const v = validateSendMailArgs({ ...base, to: ['x@evil.test', 'Name <y@other.test>'] }, mail);
    assert.deepEqual(v.to, ['x@evil.test', 'Name <y@other.test>']);
  });

  it('send_mail names the tenant sendAs list when it is the source', () => {
    assert.throws(
      () =>
        validateSendMailArgs(
          { ...base, from: 'other@allowed.test', to: ['a@allowed.test'] },
          { ...mail, mailSendAllowlistSource: 'the tenant policy sendAs list (x)' },
        ),
      /not on the tenant policy sendAs list/,
    );
  });

  it('create_event / update_event: attendees must be inside the domains', () => {
    const caps = { maxBodyChars: 100, maxAttendees: 5, allowedRecipientDomains: ALLOWED };
    const ev = {
      user: 'u@allowed.test',
      subject: 'S',
      start: '2026-10-01T10:00:00Z',
      end: '2026-10-01T11:00:00Z',
      timeZone: 'UTC',
    };
    assert.deepEqual(
      validateCreateEventArgs({ ...ev, attendees: ['a@allowed.test'] }, caps).attendees,
      ['a@allowed.test'],
    );
    assert.throws(
      () => validateCreateEventArgs({ ...ev, attendees: ['a@allowed.test', 'x@evil.test'] }, caps),
      /attendee "x@evil.test" is outside.*create_event/,
    );
    assert.throws(
      () => validateCreateEventArgs({ ...ev, attendees: ['x@sub.allowed.test'] }, caps),
      /outside/,
    );
    assert.throws(
      () =>
        validateUpdateEventArgs(
          { user: 'u@allowed.test', eventId: 'e1', attendees: ['x@evil.test'] },
          caps,
        ),
      /attendee "x@evil.test" is outside.*update_event/,
    );
    // No domain list: unchanged.
    assert.deepEqual(
      validateCreateEventArgs(
        { ...ev, attendees: ['x@evil.test'] },
        { maxBodyChars: 100, maxAttendees: 5 },
      ).attendees,
      ['x@evil.test'],
    );
  });
});

describe('update_event refuses an event that already has outside attendees', () => {
  const creds = { slug: 'alpha', tenantId: 'tid', clientId: 'cid', clientSecret: 'sec' };
  let calls: { url: string; method: string }[] = [];
  let attendees: string[] = [];

  beforeEach(() => {
    calls = [];
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (url.includes('/token'))
        return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (method === 'GET' && url.includes('/events/')) {
        return new Response(
          JSON.stringify({
            id: 'e1',
            attendees: attendees.map((address) => ({ emailAddress: { address } })),
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (method === 'PATCH') return new Response(null, { status: 200 });
      return new Response('{}', { status: 404 });
    });
  });
  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it('outside attendee on the event: refused before the PATCH, naming domains only', async () => {
    attendees = ['a@allowed.test', 'client@evil.test'];
    await assert.rejects(
      () =>
        updateEvent(
          creds,
          { user: 'u@allowed.test', eventId: 'e1', subject: 'New' },
          { maxBodyChars: 100, maxAttendees: 5, allowedRecipientDomains: ALLOWED },
        ),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match(
          (e as Error).message,
          /already has attendees outside the tenant's allowed recipient domains \(evil.test\)/,
        );
        assert.equal(
          (e as Error).message.includes('client@'),
          false,
          'no addresses in the refusal',
        );
        return true;
      },
    );
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0);
  });

  it('only allowed attendees: the PATCH goes ahead', async () => {
    attendees = ['a@allowed.test'];
    await updateEvent(
      creds,
      { user: 'u@allowed.test', eventId: 'e1', subject: 'New' },
      { maxBodyChars: 100, maxAttendees: 5, allowedRecipientDomains: ALLOWED },
    );
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
  });

  it("no domain list: no extra GET (today's behaviour)", async () => {
    attendees = ['client@evil.test'];
    await updateEvent(
      creds,
      { user: 'u@allowed.test', eventId: 'e1', subject: 'New' },
      { maxBodyChars: 100, maxAttendees: 5 },
    );
    assert.equal(calls.filter((c) => c.method === 'GET' && c.url.includes('/events/')).length, 0);
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
  });
});

describe('whoami reports the effective tenant policy', () => {
  const creds = { tenantId: 'tid', clientId: 'cid', clientSecret: 'sec-never' };
  const q = { eventCreatesToday: 0, eventUpdatesToday: 0, mailSendsToday: 0 };
  const env = loadOutlookPolicy({
    OUTLOOK_CALENDAR_WRITES_ENABLED: 'true',
    OUTLOOK_MAIL_WRITES_ENABLED: 'false',
  });

  it('loaded policy: file, keys, env switches, effective flags, sender source and domains', () => {
    const text = whoamiSummary(
      'alpha',
      creds,
      effectiveOutlookPolicy(
        env,
        loaded({
          mailWrites: true,
          calendarWrites: true,
          sendAs: ['a@allowed.test'],
          allowedRecipientDomains: ALLOWED,
        }),
      ),
      q,
    );
    assert.match(text, /tenantPolicy: loaded \/etc\/mcp\/tenant-policy\/alpha.json/);
    assert.match(
      text,
      /tenantPolicyKeys: mailRead=unset mailWrites=true mailDrafts=unset calendarWrites=true allowExternalAttendees=unset sendAs=1 entries allowedRecipientDomains=1 entries mailReadMailboxes=unset draftMailboxes=unset calendarMailboxes=unset/,
    );
    assert.match(text, /envCalendarWritesEnabled: true/);
    assert.match(text, /envMailWritesEnabled: false/);
    assert.match(text, /calendarWritesEnabled: true/);
    assert.match(text, /mailWritesEnabled: false/, 'env kill switch wins');
    assert.match(text, /mailSendAllowlist: a@allowed.test/);
    assert.match(text, /mailSendAllowlistSource: the tenant policy sendAs list/);
    assert.match(text, /allowedRecipientDomains: allowed.test/);
    assert.equal(text.includes('sec-never'), false);
  });

  it('no policy and invalid policy', () => {
    assert.match(
      whoamiSummary('alpha', creds, effectiveOutlookPolicy(env, NO_TENANT_POLICY), q),
      /tenantPolicy: none \(no tenant policies on this server[\s\S]*mailDraftsEnabled: false[\s\S]*allowedRecipientDomains: \(not restricted\)/,
    );
    assert.match(
      whoamiSummary(
        'alpha',
        creds,
        effectiveOutlookPolicy(env, { state: 'missing', source: '/x/alpha.json', policy: {} }),
        q,
      ),
      /tenantPolicy: missing \(\/x\/alpha.json absent; tenant policies are in use, so every write and mail read is off for this tenant\)[\s\S]*calendarWritesEnabled: false/,
    );
    const bad = whoamiSummary(
      'alpha',
      creds,
      effectiveOutlookPolicy(env, {
        state: 'invalid',
        source: '/x/alpha.json',
        policy: {},
        error: 'not valid JSON',
      }),
      q,
    );
    assert.match(
      bad,
      /tenantPolicy: INVALID \(not valid JSON; \/x\/alpha.json\) — every write and mail read is refused/,
    );
    assert.match(bad, /allowedRecipientDomains: \(empty — every recipient refused\)/);
  });
});

describe('HTTP: tenant policy applied per request, per tenant', () => {
  let dir: string;
  let credsDir: string;
  let graphCalls: { url: string; method: string; body?: string }[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'outlook-http-policy-'));
    credsDir = mkdtempSync(join(tmpdir(), 'outlook-http-creds-'));
    for (const slug of ['alpha', 'beta']) {
      writeFileSync(join(credsDir, `${slug}__TENANT_ID`), `tid-${slug}`);
      writeFileSync(join(credsDir, `${slug}__CLIENT_ID`), `cid-${slug}`);
      writeFileSync(join(credsDir, `${slug}__CLIENT_SECRET`), `sec-${slug}`);
    }
    writeFileSync(
      join(dir, 'alpha.json'),
      JSON.stringify({
        mailWrites: true,
        calendarWrites: true,
        sendAs: ['assistant@allowed.test'],
        allowedRecipientDomains: ['allowed.test'],
        calendarMailboxes: ['u@allowed.test'],
      }),
    );
    graphCalls = [];
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      graphCalls.push({ url, method, body: init?.body != null ? String(init.body) : undefined });
      if (url.includes('/token'))
        return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (url.includes('/sendMail')) return new Response(null, { status: 202 });
      const ev = /\/events\/(e-outside|e-inside)\?/.exec(url);
      if (method === 'GET' && ev) {
        const attendees =
          ev[1] === 'e-outside' ? ['a@allowed.test', 'client@evil.test'] : ['a@allowed.test'];
        return new Response(
          JSON.stringify({
            id: ev[1],
            attendees: attendees.map((address) => ({ emailAddress: { address } })),
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (method === 'PATCH' && /\/events\/e-inside$/.test(url))
        return new Response(null, { status: 200 });
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    });
  });
  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
    rmSync(dir, { recursive: true, force: true });
    rmSync(credsDir, { recursive: true, force: true });
  });

  async function withApp(
    env: Record<string, string>,
    fn: (call: (slug: string, name: string, args: unknown) => Promise<string>) => Promise<void>,
  ) {
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: dir,
      ...env,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const call = async (slug: string, name: string, args: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-axle-tenant': slug,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      return res.text();
    };
    try {
      await fn(call);
    } finally {
      srv.close();
    }
  }

  const send = (to: string[], from = 'assistant@allowed.test') => ({
    from,
    to,
    subject: 'Hi',
    body: 'hello',
  });

  it('env mail writes on: alpha is held to its domains and sendAs; beta (no file while tenant policies are in use) gets no writes', async () => {
    await withApp(
      { OUTLOOK_MAIL_WRITES_ENABLED: 'true', OUTLOOK_MAIL_SEND_ALLOWLIST: 'sender@beta.test' },
      async (call) => {
        const bad = await call('alpha', 'outlook_send_mail', send(['client@evil.test']));
        assert.match(bad, /client@evil.test.* is outside the tenant's allowed recipient domains/);
        assert.match(bad, /"isError":\s*true/);
        assert.match(
          await call('alpha', 'outlook_send_mail', send(['"x" <a@allowed.test>'])),
          /display names/,
        );
        assert.match(
          await call('alpha', 'outlook_send_mail', send(['a@allowed.test'], 'sender@beta.test')),
          /not on the tenant policy sendAs list/,
        );
        assert.equal(
          graphCalls.filter((c) => c.url.includes('/sendMail')).length,
          0,
          'no Graph send for refused calls',
        );

        assert.match(
          await call('alpha', 'outlook_send_mail', send(['colleague@allowed.test'])),
          /sent mail status=202/,
        );
        const sent = graphCalls.filter((c) => c.url.includes('/sendMail'));
        assert.equal(sent.length, 1);
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        assert.match(sent[0]!.url, /\/users\/assistant%40allowed.test\/sendMail/);

        // beta has no file: every write is a tenant opt-in once tenant policies are in use (a tenant
        // added to the server later is not open by default when the env flags are on for another one).
        const before = graphCalls.length;
        assert.match(
          await call('beta', 'outlook_send_mail', send(['anyone@evil.test'], 'sender@beta.test')),
          /mail writes disabled for tenant 'beta' by the hub tenant policy \(no tenant policy for 'beta'/,
        );
        assert.match(
          await call('beta', 'outlook_create_draft', {
            user: 'u@beta.test',
            subject: 'S',
            body: 'b',
          }),
          /mail writes disabled for tenant 'beta'/,
        );
        const ev = {
          user: 'u@beta.test',
          subject: 'S',
          start: '2026-10-01T10:00:00Z',
          end: '2026-10-01T11:00:00Z',
          time_zone: 'UTC',
        };
        await withApp({ OUTLOOK_CALENDAR_WRITES_ENABLED: 'true' }, async (call2) => {
          assert.match(
            await call2('beta', 'outlook_create_event', ev),
            /calendar writes disabled for tenant 'beta'/,
          );
        });
        assert.equal(graphCalls.length, before, 'no Graph call for beta');
        assert.match(await call('beta', 'outlook_whoami', {}), /tenantPolicy: missing/);
      },
    );
  });

  it('no tenant policies on the server (MCP_TENANT_POLICY_DIR unset): send_mail and calendar writes follow the env flags exactly as before; drafts stay off', async () => {
    await withApp(
      {
        MCP_TENANT_POLICY_DIR: '',
        OUTLOOK_MAIL_WRITES_ENABLED: 'true',
        OUTLOOK_MAIL_SEND_ALLOWLIST: 'sender@beta.test',
      },
      async (call) => {
        // env allowlist, no recipient-domain restriction (unchanged behaviour).
        assert.match(
          await call('beta', 'outlook_send_mail', send(['anyone@evil.test'], 'sender@beta.test')),
          /sent mail status=202/,
        );
        assert.match(
          await call('beta', 'outlook_send_mail', send(['anyone@evil.test'])),
          /not on OUTLOOK_MAIL_SEND_ALLOWLIST/,
        );
        assert.match(
          await call('beta', 'outlook_create_draft', {
            user: 'u@beta.test',
            subject: 'S',
            body: 'b',
          }),
          /this server has no tenant policies .* mailWrites is a tenant opt-in/,
        );
        assert.match(await call('beta', 'outlook_whoami', {}), /tenantPolicy: none/);
      },
    );
  });

  it('env kill switch off: refused for every tenant even when the tenant policy allows', async () => {
    await withApp(
      { OUTLOOK_MAIL_WRITES_ENABLED: 'false', OUTLOOK_CALENDAR_WRITES_ENABLED: 'false' },
      async (call) => {
        assert.match(
          await call('alpha', 'outlook_send_mail', send(['a@allowed.test'])),
          /OUTLOOK_MAIL_WRITES_ENABLED!=true/,
        );
        const ev = {
          user: 'u@allowed.test',
          subject: 'S',
          start: '2026-10-01T10:00:00Z',
          end: '2026-10-01T11:00:00Z',
          time_zone: 'UTC',
        };
        assert.match(
          await call('alpha', 'outlook_create_event', ev),
          /OUTLOOK_CALENDAR_WRITES_ENABLED!=true/,
        );
        assert.equal(graphCalls.filter((c) => !c.url.includes('/token')).length, 0);
      },
    );
  });

  it('a refused update_event (event already has outside attendees) does not use the daily update quota', async () => {
    await withApp(
      { OUTLOOK_CALENDAR_WRITES_ENABLED: 'true', OUTLOOK_MAX_EVENT_UPDATES_PER_DAY: '1' },
      async (call) => {
        const upd = (id: string) =>
          call('alpha', 'outlook_update_event', {
            user: 'u@allowed.test',
            event_id: id,
            subject: 'New',
          });
        for (let i = 0; i < 3; i++)
          assert.match(
            await upd('e-outside'),
            /already has attendees outside the tenant's allowed recipient domains \(evil.test\)/,
          );
        assert.match(await call('alpha', 'outlook_whoami', {}), /eventUpdatesToday: 0/);
        assert.equal(graphCalls.filter((c) => c.method === 'PATCH').length, 0);
        assert.match(await upd('e-inside'), /updated event id=e-inside/);
        assert.match(await upd('e-inside'), /Daily quota exceeded for event_updates: 1\/1/);
      },
    );
  });

  it('a fleet change to the policy file applies on the next request (no restart)', async () => {
    await withApp({ OUTLOOK_CALENDAR_WRITES_ENABLED: 'true' }, async (call) => {
      const ev = {
        user: 'u@allowed.test',
        subject: 'S',
        start: '2026-10-01T10:00:00Z',
        end: '2026-10-01T11:00:00Z',
        time_zone: 'UTC',
        attendees: ['x@evil.test'],
      };
      assert.match(
        await call('alpha', 'outlook_create_event', ev),
        /attendee .*x@evil.test.* is outside/,
      );
      writeFileSync(join(dir, 'alpha.json'), JSON.stringify({ calendarWrites: false }));
      assert.match(
        await call('alpha', 'outlook_create_event', ev),
        /calendar writes disabled for tenant 'alpha' by the hub tenant policy/,
      );
      writeFileSync(join(dir, 'alpha.json'), '{broken');
      assert.match(
        await call('alpha', 'outlook_create_event', ev),
        /tenant policy for 'alpha' is invalid/,
      );
      const who = await call('alpha', 'outlook_whoami', {});
      assert.match(who, /tenantPolicy: INVALID/);
      // Calendar reads are not policy-gated: they still reach Graph (the stub answers 404 here).
      const before = graphCalls.length;
      const cals = await call('alpha', 'outlook_list_calendars', { user: 'u@allowed.test' });
      assert.doesNotMatch(cals, /tenant policy/);
      assert.ok(
        graphCalls.slice(before).some((c) => c.url.includes('/calendars')),
        'calendar read reached Graph',
      );
    });
  });
});
