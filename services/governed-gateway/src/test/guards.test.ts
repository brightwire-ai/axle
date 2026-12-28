/**
 * Argument guards (D7): address reading, domain rules, shadow vs enforce, exceptions, and the
 * bypass shapes an agent (or a prompt injected into one) might try.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePolicy } from '../config.js';
import {
  decideGuards,
  MAX_FACTS,
  normalizeDomain,
  readAddress,
  readAddresses,
  refusalMessage,
} from '../guards.js';
import type { PolicyDocument } from '../types.js';

const NOW = Date.parse('2026-10-01T12:00:00Z');
const UP = 'http://mcp.platform.svc:8080';

function doc(over: Partial<PolicyDocument> = {}): PolicyDocument {
  return {
    servers: {
      outlook: {
        upstream: UP,
        tools: {
          outlook_send_mail: 'write',
          outlook_create_event: 'write',
          outlook_calendar_view: 'read',
        },
        effects: {
          outlook_send_mail: { recipients: ['to', 'cc', 'bcc'], from: 'from' },
          outlook_create_event: { recipients: ['attendees'] },
        },
      },
      'ms-teams': {
        upstream: UP,
        tools: { teams_add_member: 'write' },
        effects: { teams_add_member: { principals: ['user'] } },
      },
      sharepoint: {
        upstream: UP,
        tools: { sharepoint_create_link: 'write' },
        effects: { sharepoint_create_link: { sharingScope: 'scope' } },
      },
      planka: { upstream: UP, tools: { planka_create_card: 'write' } },
    },
    policySets: {
      default: { defaultDecision: 'deny' },
      internal: {
        defaultDecision: 'deny',
        guards: {
          mode: 'enforce',
          rules: [
            { id: 'internal-recipients', type: 'recipients-in-tenant-domains' },
            { id: 'internal-principals', type: 'principals-in-tenant-domains' },
            { id: 'internal-sender', type: 'sender-in-tenant-domains' },
            { id: 'no-anonymous-links', type: 'sharing-scope-not-anonymous' },
          ],
        },
      },
      watch: {
        defaultDecision: 'deny',
        guards: {
          mode: 'shadow',
          rules: [{ id: 'internal-recipients', type: 'recipients-in-tenant-domains' }],
        },
      },
    },
    tenants: {
      plain: { servers: ['outlook', 'ms-teams', 'sharepoint', 'planka'] },
      firm: {
        policySet: 'internal',
        servers: ['outlook', 'ms-teams', 'sharepoint', 'planka'],
        orgDomains: ['Acme.TEST', 'mail.acme.test'],
        guardExceptions: [
          {
            guard: 'internal-recipients',
            allowDomains: ['client.test'],
            until: '2026-10-03T00:00:00Z',
            reason: 'matter 12 closing',
            ticket: 'HUB-12',
          },
          {
            guard: 'internal-recipients',
            allowDomains: ['old.test'],
            until: '2026-09-30T00:00:00Z',
            reason: 'expired',
            ticket: 'HUB-9',
          },
          {
            guard: 'internal-principals',
            allowDomains: ['partner.test'],
            until: '2026-10-03T00:00:00Z',
            reason: 'other guard',
            ticket: 'HUB-13',
          },
        ],
      },
      watcher: { policySet: 'watch', servers: ['outlook'], orgDomains: ['acme.test'] },
      nodomains: { policySet: 'internal', servers: ['outlook'] },
    },
    ...over,
  };
}

const send = (args: unknown, id: unknown = 1) => [
  { id, tool: 'outlook_send_mail', arguments: args },
];

test('normalizeDomain: case, trailing dot, IDNA; IP literals and junk are not domains', () => {
  assert.equal(normalizeDomain(' Acme.TEST. '), 'acme.test');
  assert.equal(normalizeDomain('b\u00fccher.test'), 'xn--bcher-kva.test');
  const homograph = normalizeDomain('\u0430cme.test'); // Cyrillic a
  assert.ok(
    homograph?.startsWith('xn--') && homograph !== 'acme.test',
    'a Cyrillic homograph is a different domain',
  );
  for (const d of [
    '',
    '.',
    'localhost',
    '1.2.3.4',
    '[1.2.3.4]',
    'acme..test',
    '-acme.test',
    'acme_x.test',
    'a b.test',
  ])
    assert.equal(normalizeDomain(d), null, d);
  assert.equal(
    normalizeDomain('xn--bcher-kva.test'),
    'xn--bcher-kva.test',
    'an IDN already in its xn-- form',
  );
});

test('normalizeDomain: nothing the URL host parser would cut, decode or map becomes a domain', () => {
  for (const d of [
    'acme.test/evil.test',
    'acme.test#evil.test',
    'acme.test?evil.test',
    'acme%2etest',
    'ac\u00adme.test', // soft hyphen (UTS46 ignores it)
    'acme.test\u200b', // zero-width space
    'acme\u3002test', // ideographic full stop (UTS46 maps it to '.')
    '\uff41cme.test', // fullwidth a
    'bu\u0308cher.test', // decomposed u + diaeresis: not the canonical form
    'acme.test:25',
    'acme.test\\evil.test',
  ]) {
    assert.equal(normalizeDomain(d), null, JSON.stringify(d));
  }
});

test('readAddress: bare and display-name forms; anything ambiguous is malformed', () => {
  assert.deepEqual(readAddress('  Ann@Acme.Test  '), {
    ok: true,
    domain: 'acme.test',
    guest: false,
  });
  assert.deepEqual(readAddress('Ann Lee <ann@acme.test>'), {
    ok: true,
    domain: 'acme.test',
    guest: false,
  });
  assert.deepEqual(readAddress('"Lee, Ann" <ann@evil.test>'), {
    ok: true,
    domain: 'evil.test',
    guest: false,
  });
  assert.deepEqual(readAddress('x_evil.test#EXT#@acme.onmicrosoft.test'), {
    ok: true,
    domain: 'acme.onmicrosoft.test',
    guest: true,
  });
  for (const bad of [
    '',
    'ann',
    'ann@',
    '@acme.test',
    'ann@acme.test@evil.test',
    '"ann@acme.test"@evil.test',
    'ann @acme.test',
    'ann@acme.test\tbob@evil.test',
    'ann@evil.test(acme.test)',
    'ann@acme.test <bob@evil.test>',
    '"ann@acme.test" <bob@evil.test>',
    '<ann@acme.test> <bob@evil.test>',
    'Ann <ann@acme.test',
    'ann@[10.0.0.1]',
    'mailto:ann@acme.test',
    'ann\u0000@acme.test',
    'bob\uff20evil.test@acme.test',
    '"Lee "Ann"" <ann@acme.test>',
    'Ann > <ann@acme.test>',
    'ann@acme.test/evil.test',
    'ann@acme.test#evil.test',
    'ann@acme.test?evil.test',
    'ann@acme%2etest',
    'ann@ac\u00adme.test',
    'ann@acme.test\u200b',
    'ann@acme\u3002test',
    'ann@\uff41cme.test',
  ]) {
    assert.equal(readAddress(bad).ok, false, JSON.stringify(bad));
  }
});

test('reading stays linear on long crafted values (bodies go up to 1 MiB)', () => {
  const started = Date.now();
  for (const v of [
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    'a' + ' '.repeat(200_000) + '<',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    'a' + ' '.repeat(200_000) + '<b@c.test',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    '"' + 'a'.repeat(200_000),
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    'a'.repeat(200_000) + '@' + 'b'.repeat(200_000),
    ','.repeat(200_000),
  ]) {
    assert.ok(readAddresses(v).malformed > 0);
  }
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test('readAddresses: arrays, comma/semicolon/line lists, JSON arrays in strings, address objects', () => {
  const domains = (v: unknown) => readAddresses(v).addresses.map((a) => a.domain);
  assert.deepEqual(domains(['a@acme.test', 'b@evil.test']), ['acme.test', 'evil.test']);
  assert.deepEqual(domains('a@acme.test, b@evil.test; c@x.test\nd@y.test'), [
    'acme.test',
    'evil.test',
    'x.test',
    'y.test',
  ]);
  assert.deepEqual(
    domains('"Lee, Ann" <a@acme.test>, b@evil.test'),
    ['acme.test', 'evil.test'],
    'a comma inside a quoted name does not split',
  );
  assert.deepEqual(domains('["a@acme.test","b@evil.test"]'), ['acme.test', 'evil.test']);
  assert.deepEqual(
    domains(['["b@evil.test"]']),
    ['evil.test'],
    'an array inside a string inside an array',
  );
  assert.deepEqual(
    domains([
      { address: 'a@acme.test' },
      { email: 'b@evil.test' },
      { emailAddress: { address: 'c@x.test', name: 'C' } },
    ]),
    ['acme.test', 'evil.test', 'x.test'],
  );
  assert.deepEqual(readAddresses(undefined), { count: 0, malformed: 0, addresses: [] });
  assert.deepEqual(readAddresses([]), { count: 0, malformed: 0, addresses: [] });
  for (const bad of [
    '',
    ',',
    ' ; ',
    42,
    true,
    { name: 'Ann' },
    { address: null },
    '[not json',
    '<a@acme.test, b@evil.test>',
    [[[[['a@acme.test']]]]],
  ]) {
    const r = readAddresses(bad);
    assert.ok(r.malformed > 0, JSON.stringify(bad));
  }
});

test("no guards configured: nothing applies, whatever the arguments (today's behaviour)", () => {
  const out = decideGuards(
    doc(),
    'plain',
    'outlook',
    send({ to: ['x@evil.test'], from: 'y@evil.test' }),
    NOW,
  );
  assert.deepEqual(out, { facts: [], truncated: 0, denial: null, wouldDeny: false });
  const noEffects = decideGuards(
    doc(),
    'firm',
    'planka',
    [{ id: 1, tool: 'planka_create_card', arguments: { to: 'x@evil.test' } }],
    NOW,
  );
  assert.deepEqual(noEffects.facts, [], 'a tool without effects is not guarded');
  const readTool = decideGuards(
    doc(),
    'firm',
    'outlook',
    [{ id: 1, tool: 'outlook_calendar_view', arguments: { user: 'x@evil.test' } }],
    NOW,
  );
  assert.deepEqual(readTool.facts, []);
});

test('recipients inside the org domains pass; the audit fact carries counts, no addresses', () => {
  const out = decideGuards(
    doc(),
    'firm',
    'outlook',
    send({
      from: 'desk@acme.test',
      to: ['Ann@ACME.test', 'Bob <bob@mail.acme.test>'],
      cc: 'c@acme.test.',
    }),
    NOW,
  );
  assert.equal(out.denial, null);
  assert.equal(out.wouldDeny, false);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const r = out.facts.find((f) => f.guard === 'internal-recipients')!;
  assert.deepEqual(r, {
    guard: 'internal-recipients',
    type: 'recipients-in-tenant-domains',
    mode: 'enforce',
    decision: 'pass',
    tool: 'outlook_send_mail',
    count: 3,
    outside: 0,
    malformed: 0,
  });
  assert.equal(out.facts.find((f) => f.guard === 'internal-sender')?.decision, 'pass');
  assert.ok(!JSON.stringify(out.facts).match(/ann|bob|desk/i), 'no local parts in facts');
});

test('enforce: one outside recipient in bcc refuses the call with a plain message naming domains only', () => {
  const out = decideGuards(
    doc(),
    'firm',
    'outlook',
    send({ from: 'desk@acme.test', to: ['ann@acme.test'], bcc: ['Leak <leaker@evil.test>'] }, 42),
    NOW,
  );
  assert.ok(out.denial);
  assert.equal(out.denial.id, 42);
  assert.equal(out.denial.rule.id, 'internal-recipients');
  assert.deepEqual(out.denial.fact.fields, ['bcc']);
  assert.deepEqual(out.denial.fact.domains, ['evil.test']);
  assert.equal(out.denial.fact.decision, 'deny');
  assert.match(out.denial.message, /only to addresses at acme\.test, mail\.acme\.test/);
  assert.match(out.denial.message, /1 address at evil\.test/);
  assert.match(out.denial.message, /The call was not made\./);
  assert.ok(
    !out.denial.message.includes('leaker') && !JSON.stringify(out.facts).includes('leaker'),
  );
});

test('bypass shapes are refused: uppercase, subdomains, look-alikes, display names, whitespace, arrays in strings', () => {
  const refused = (args: Record<string, unknown>) =>
    decideGuards(doc(), 'firm', 'outlook', send({ from: 'desk@acme.test', ...args }), NOW)
      .denial !== null;
  assert.ok(refused({ to: ['x@EVIL.TEST'] }), 'uppercase outside domain');
  assert.ok(refused({ to: ['x@sub.acme.test'] }), 'an unlisted subdomain is outside');
  assert.ok(refused({ to: ['x@acme.test.evil.test'] }), 'org domain as a prefix');
  assert.ok(refused({ to: ['x@evilacme.test'] }), 'org domain as a suffix without a dot');
  assert.ok(refused({ to: ['x@\u0430cme.test'] }), 'Cyrillic homograph');
  assert.ok(refused({ to: ['Acme Desk <x@evil.test>'] }), 'friendly display name');
  assert.ok(refused({ to: ['x@acme.test <y@evil.test>'] }), 'an address as the display name');
  assert.ok(refused({ to: ['x@acme.test, y@evil.test'] }), 'comma list in one element');
  assert.ok(
    refused({ to: [' x@acme.test ', '\ty@evil.test\n'] }),
    'whitespace around an outside address',
  );
  assert.ok(refused({ to: ['x@acme.test y@evil.test'] }), 'space-separated pair');
  assert.ok(refused({ to: '["x@acme.test","y@evil.test"]' }), 'JSON array in a string');
  assert.ok(refused({ to: ['["y@evil.test"]'] }), 'JSON array in a string in an array');
  assert.ok(refused({ to: [{ address: 'y@evil.test' }] }), 'Graph-style address object');
  assert.ok(refused({ to: ['x_evil.test#EXT#@acme.test'] }), 'guest UPN in the org domain');
  assert.ok(refused({ to: ['x@acme.test@evil.test'] }), 'two @');
  assert.ok(refused({ to: [42] }), 'not a string');
  assert.ok(refused({ to: [''] }), 'empty string');
  assert.ok(!refused({ to: ['x@ACME.TEST.'] }), 'case and trailing dot of an org domain are fine');
});

test('arguments that are not an object are malformed once any guard applies', () => {
  for (const args of ['to=x@evil.test', ['x@evil.test'], 7]) {
    const out = decideGuards(doc(), 'firm', 'outlook', send(args), NOW);
    assert.ok(out.denial, JSON.stringify(args));
    assert.deepEqual(out.denial.fact.fields, ['arguments']);
  }
  assert.equal(
    decideGuards(doc(), 'firm', 'outlook', send(undefined), NOW).denial,
    null,
    'no arguments: nothing to check',
  );
});

test('shadow: a would-deny is logged and the call is allowed', () => {
  const out = decideGuards(
    doc(),
    'watcher',
    'outlook',
    send({ to: ['ann@acme.test', 'x@evil.test', 'y@other.test'] }),
    NOW,
  );
  assert.equal(out.denial, null);
  assert.equal(out.wouldDeny, true);
  assert.equal(out.facts.length, 1, 'the watch set has one rule');
  assert.deepEqual(out.facts[0], {
    guard: 'internal-recipients',
    type: 'recipients-in-tenant-domains',
    mode: 'shadow',
    decision: 'would-deny',
    tool: 'outlook_send_mail',
    count: 3,
    outside: 2,
    malformed: 0,
    fields: ['to'],
    domains: ['evil.test', 'other.test'],
  });
});

test('per-rule mode overrides the set; an unknown mode enforces (fail closed)', () => {
  const d = doc();
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  d.policySets.watch!.guards!.rules[0]!.mode = 'enforce';
  assert.ok(decideGuards(d, 'watcher', 'outlook', send({ to: ['x@evil.test'] }), NOW).denial);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  d.policySets.watch!.guards!.rules[0]!.mode = 'sideways' as never;
  assert.ok(decideGuards(d, 'watcher', 'outlook', send({ to: ['x@evil.test'] }), NOW).denial);
});

test('exceptions: a live one admits its domains for its guard only and is recorded by ticket; expired ones are ignored', () => {
  const ok = decideGuards(
    doc(),
    'firm',
    'outlook',
    send({ from: 'desk@acme.test', to: ['a@client.test', 'b@CLIENT.test'] }),
    NOW,
  );
  assert.equal(ok.denial, null);
  assert.deepEqual(ok.facts.find((f) => f.guard === 'internal-recipients')?.exceptions, ['HUB-12']);
  assert.ok(
    decideGuards(doc(), 'firm', 'outlook', send({ to: ['a@old.test'] }), NOW).denial,
    'expired exception',
  );
  assert.ok(
    decideGuards(doc(), 'firm', 'outlook', send({ to: ['a@partner.test'] }), NOW).denial,
    'an exception for another guard',
  );
  assert.ok(
    decideGuards(
      doc(),
      'firm',
      'outlook',
      send({ to: ['a@client.test'] }),
      Date.parse('2026-10-03T00:00:00Z'),
    ).denial,
    'ends at `until`',
  );
  assert.ok(
    decideGuards(doc(), 'firm', 'outlook', send({ to: ['a@sub.client.test'] }), NOW).denial,
    'exception domains are exact too',
  );
  const d = doc();
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  d.tenants.firm!.guardExceptions![0]!.until = 'next week';
  assert.ok(
    decideGuards(d, 'firm', 'outlook', send({ to: ['a@client.test'] }), NOW).denial,
    'an unreadable until is not honoured',
  );
});

test('a tenant with domain guards but no orgDomains allows no address and says why', () => {
  const out = decideGuards(doc(), 'nodomains', 'outlook', send({ to: ['ann@acme.test'] }), NOW);
  assert.ok(out.denial);
  assert.match(out.denial.message, /none are configured/);
  assert.equal(
    decideGuards(doc(), 'nodomains', 'outlook', send({ subject: 'no recipients' }), NOW).denial,
    null,
    'no address, nothing to refuse',
  );
});

test('sender guard: the from mailbox must be in the org domains', () => {
  const out = decideGuards(
    doc(),
    'firm',
    'outlook',
    send({ from: 'desk@evil.test', to: ['ann@acme.test'] }),
    NOW,
  );
  assert.equal(out.denial?.rule.id, 'internal-sender');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(out.denial!.message, /sending only from a mailbox at acme\.test/);
});

test('calendar attendees go through the recipients guard', () => {
  const ev = (attendees: unknown) =>
    decideGuards(
      doc(),
      'firm',
      'outlook',
      [
        {
          id: 1,
          tool: 'outlook_create_event',
          arguments: { user: '0f0e0d0c-aaaa-bbbb-cccc-000000000000', attendees },
        },
      ],
      NOW,
    );
  assert.equal(
    ev(['ann@acme.test']).denial,
    null,
    'the organizer may be an object id: only attendees are declared',
  );
  assert.equal(ev(['x@evil.test']).denial?.rule.id, 'internal-recipients');
});

test('principals guard: members must be org addresses; object ids and guests are refused with a UPN hint', () => {
  const add = (user: unknown) =>
    decideGuards(
      doc(),
      'firm',
      'ms-teams',
      [{ id: 1, tool: 'teams_add_member', arguments: { team_id: 't', user } }],
      NOW,
    );
  assert.equal(add('ann@acme.test').denial, null);
  assert.equal(add('x@evil.test').denial?.rule.id, 'internal-principals');
  assert.equal(add('x@partner.test').denial, null, 'a live exception for this guard');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const guid = add('0f0e0d0c-aaaa-bbbb-cccc-000000000000').denial!;
  assert.equal(guid.fact.malformed, 1);
  assert.match(guid.message, /use the person's address \(UPN\), not an object id/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const guest = add('x_evil.test#EXT#@acme.test').denial!;
  assert.equal(guest.fact.guests, 1);
  assert.match(guest.message, /1 guest account \(#EXT#\) cannot be used/);
  assert.equal(add("o'neil.ann_2@acme.test").denial, null, 'every Entra UPN prefix character');
});

test("principals guard: only an Entra UPN prefix before the '@' (servers put principals into Graph binds)", () => {
  const add = (user: unknown) =>
    decideGuards(
      doc(),
      'firm',
      'ms-teams',
      [{ id: 1, tool: 'teams_add_member', arguments: { team_id: 't', user } }],
      NOW,
    ).denial;
  for (const user of [
    '0f0e0d0c-1111-2222-3333-444455556666%27%29?x=@acme.test',
    '..%2F..%2Fdirectory/deletedItems/0f0e0d0c-1111-2222-3333-444455556666?x=@acme.test',
    'ann+team@acme.test',
    'ann&x=1@acme.test',
    'ann=x@acme.test',
    'ann/x@acme.test',
  ]) {
    const d = add(user);
    assert.equal(d?.rule.id, 'internal-principals', user);
    assert.equal(d.fact.malformed, 1, user);
  }
  const plus = decideGuards(
    doc(),
    'firm',
    'outlook',
    send({ from: 'desk@acme.test', to: ['ann+news@acme.test'] }),
    NOW,
  );
  assert.equal(
    plus.denial,
    null,
    'recipients keep plus addressing: only principals need a UPN prefix',
  );
});

test('sharing scope guard: anonymous in any spelling or shape is refused; organization and absent pass', () => {
  const link = (args: Record<string, unknown>) =>
    decideGuards(
      doc(),
      'firm',
      'sharepoint',
      [
        {
          id: 1,
          tool: 'sharepoint_create_link',
          arguments: { site_id: 's', drive_id: 'd', item_id: 'i', ...args },
        },
      ],
      NOW,
    );
  assert.equal(link({}).denial, null, 'absent: the server default (organization)');
  assert.equal(link({}).facts[0]?.count, 0);
  const org = link({ scope: 'organization' });
  assert.equal(org.denial, null);
  assert.equal(org.facts[0]?.scope, 'organization');
  for (const scope of [
    'anonymous',
    ' Anonymous ',
    'ANONYMOUS',
    'anonymous\u200b',
    ['anonymous'],
    { v: 'anonymous' },
    1,
  ]) {
    const d = link({ scope }).denial;
    assert.ok(d, JSON.stringify(scope));
    assert.equal(d.rule.id, 'no-anonymous-links');
  }
  assert.match(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    link({ scope: 'anonymous' }).denial!.message,
    /anonymous \(anyone with the link\) sharing links/,
  );
  assert.equal(
    link({ scope: 'weird' }).facts[0]?.scope,
    'other',
    'unknown values are recorded as other, never echoed',
  );
});

test("batches: every tools/call is checked; the refused call's id is reported; facts sum per (guard, tool)", () => {
  const calls = [
    {
      id: 'a',
      tool: 'outlook_send_mail',
      arguments: { from: 'desk@acme.test', to: ['ann@acme.test'] },
    },
    {
      id: 'b',
      tool: 'outlook_send_mail',
      arguments: { from: 'desk@acme.test', to: ['x@evil.test'], cc: ['y@other.test'] },
    },
    {
      id: 'c',
      tool: 'outlook_send_mail',
      arguments: { from: 'desk@acme.test', to: ['Z <z@evil.test>'] },
    },
  ];
  const out = decideGuards(doc(), 'firm', 'outlook', calls, NOW);
  assert.equal(out.denial?.id, 'b');
  assert.deepEqual(
    out.denial.fact.domains,
    ['evil.test', 'other.test'],
    'the refusal describes the refused call only',
  );
  assert.equal(out.denial.fact.calls, undefined);
  assert.deepEqual(
    out.facts.map((f) => f.guard),
    ['internal-recipients', 'internal-sender'],
    'one fact per (guard, tool), refusals first',
  );
  assert.deepEqual(out.facts[0], {
    guard: 'internal-recipients',
    type: 'recipients-in-tenant-domains',
    mode: 'enforce',
    decision: 'deny',
    tool: 'outlook_send_mail',
    calls: 3,
    count: 4,
    outside: 3,
    malformed: 0,
    fields: ['to', 'cc'],
    domains: ['evil.test', 'other.test'],
  });
  assert.equal(out.facts[1]?.calls, 3);
  assert.equal(out.facts[1]?.decision, 'pass');
});

test('a huge batch keeps the facts bounded: summed per (guard, tool), at most MAX_FACTS, refusals kept first', () => {
  const calls = Array.from({ length: 10_000 }, (_, i) => ({
    id: i,
    tool: 'outlook_send_mail',
    arguments: { from: 'desk@acme.test', to: [`x@d${i}.test`] },
  }));
  const out = decideGuards(doc(), 'firm', 'outlook', calls, NOW);
  assert.equal(out.facts.length, 2);
  assert.equal(out.facts[0]?.calls, 10_000);
  assert.equal(out.facts[0]?.outside, 10_000);
  assert.equal(out.facts[0]?.domains?.length, 10);
  assert.equal(out.truncated, 0);
  assert.ok(JSON.stringify(out.facts).length < 2_000);

  // Many rules x tools: the list is capped and the refusals survive the cut.
  const d = doc();
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  d.policySets.internal!.guards!.rules = Array.from({ length: 30 }, (_, i) => ({
    id: `r${i}`,
    type: 'recipients-in-tenant-domains' as const,
    mode: i === 29 ? ('enforce' as const) : ('shadow' as const),
  }));
  const many = decideGuards(
    d,
    'firm',
    'outlook',
    [{ id: 1, tool: 'outlook_send_mail', arguments: { to: ['x@evil.test'] } }],
    NOW,
  );
  assert.equal(many.facts.length, MAX_FACTS);
  assert.equal(many.truncated, 30 - MAX_FACTS);
  assert.equal(many.facts[0]?.guard, 'r29', 'the deny comes first');
  assert.equal(many.denial?.rule.id, 'r29');
});

test('outside domains in the audit fact are capped at 10', () => {
  const to = Array.from({ length: 15 }, (_, i) => `x@d${i}.test`);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const f = decideGuards(doc(), 'firm', 'outlook', send({ from: 'desk@acme.test', to }), NOW)
    .denial!.fact;
  assert.equal(f.outside, 15);
  assert.equal(f.domains?.length, 10);
});

test('a rule message replaces the default lead; facts are still appended', () => {
  const msg = refusalMessage(
    { id: 'r', type: 'recipients-in-tenant-domains', message: 'Firm policy: internal email only.' },
    {
      guard: 'r',
      type: 'recipients-in-tenant-domains',
      mode: 'enforce',
      decision: 'deny',
      tool: 't',
      count: 2,
      outside: 2,
      malformed: 0,
      domains: ['evil.test', 'x.test'],
    },
    ['acme.test'],
  );
  assert.equal(
    msg,
    'Firm policy: internal email only. Refused: 2 addresses at evil.test, x.test. The call was not made.',
  );
});

test('validatePolicy: documents without guard inputs load unchanged; malformed guard inputs are marked where they sit, never fatal', () => {
  const base = {
    servers: { s: { upstream: UP, tools: { t: 'write' } } },
    policySets: { default: {} },
    tenants: { a: { servers: ['s'] } },
  };
  const warned: string[] = [];
  assert.deepEqual(
    validatePolicy(JSON.parse(JSON.stringify(base)), (m) => warned.push(m)),
    base,
  );
  assert.doesNotThrow(() =>
    validatePolicy(JSON.parse(JSON.stringify(doc())), (m) => warned.push(m)),
  );
  const future = JSON.parse(JSON.stringify(base));
  future.servers.s.effects = { t: { creates: 'channel', recipients: ['to'] } };
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    validatePolicy(future, (m) => warned.push(m)).servers.s!.effectsError,
    undefined,
    'an effect kind this gateway does not know is ignored',
  );
  assert.deepEqual(warned, [], 'nothing to report so far');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const setProblems: [string, (d: any) => void][] = [
    ['guards without mode', (d) => (d.policySets.default.guards = { rules: [] })],
    ['bad mode', (d) => (d.policySets.default.guards = { mode: 'log', rules: [] })],
    [
      'unknown type',
      (d) =>
        (d.policySets.default.guards = {
          mode: 'shadow',
          rules: [{ id: 'x', type: 'recipients-anywhere' }],
        }),
    ],
    [
      'rule without id',
      (d) =>
        (d.policySets.default.guards = {
          mode: 'shadow',
          rules: [{ type: 'sharing-scope-not-anonymous' }],
        }),
    ],
    [
      'duplicate id',
      (d) =>
        (d.policySets.default.guards = {
          mode: 'shadow',
          rules: [
            { id: 'x', type: 'sharing-scope-not-anonymous' },
            { id: 'x', type: 'recipients-in-tenant-domains' },
          ],
        }),
    ],
    [
      'bad rule mode',
      (d) =>
        (d.policySets.default.guards = {
          mode: 'shadow',
          rules: [{ id: 'x', type: 'sharing-scope-not-anonymous', mode: 'off' }],
        }),
    ],
    [
      'bad message',
      (d) =>
        (d.policySets.default.guards = {
          mode: 'shadow',
          rules: [{ id: 'x', type: 'sharing-scope-not-anonymous', message: 7 }],
        }),
    ],
  ];
  for (const [name, mutate] of setProblems) {
    const d = JSON.parse(JSON.stringify(base));
    mutate(d);
    const w: string[] = [];
    const v = validatePolicy(d, (m) => w.push(m));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(v.policySets.default!.guardsError ?? '', /^policy: policy set 'default'/, name);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(w, [v.policySets.default!.guardsError], name);
  }
  for (const [name, effects] of [
    ['effects not a map', ['to']],
    ['tool entry not a map', { t: 'to' }],
    ['effect not names', { t: { recipients: [1] } }],
  ] as const) {
    const d = JSON.parse(JSON.stringify(base));
    d.servers.s.effects = effects;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(validatePolicy(d).servers.s!.effectsError ?? '', /^policy: server 's'/, name);
  }
  for (const [name, mutate] of [
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    ['orgDomains not a list', (d: any) => (d.tenants.a.orgDomains = 'acme.test')],
    [
      'exception without until',
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (d: any) => (d.tenants.a.guardExceptions = [{ guard: 'x', allowDomains: ['b.test'] }]),
    ],
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    ['exceptions not a list', (d: any) => (d.tenants.a.guardExceptions = { guard: 'x' })],
  ] as const) {
    const d = JSON.parse(JSON.stringify(base));
    mutate(d);
    const w: string[] = [];
    assert.doesNotThrow(() => validatePolicy(d, (m) => w.push(m)), name);
    assert.match(w[0] ?? '', /^policy: tenant 'a'/, name);
  }
  const forged = JSON.parse(JSON.stringify(base));
  forged.policySets.default.guardsError = 'rendered by someone';
  forged.servers.s.effectsError = 'rendered by someone';
  const cleared = validatePolicy(forged);
  assert.equal(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    cleared.policySets.default!.guardsError,
    undefined,
    'only the gateway sets guardsError',
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(cleared.servers.s!.effectsError, undefined, 'only the gateway sets effectsError');
  assert.throws(
    () => validatePolicy({ ...base, servers: { s: { tools: {} } } }),
    /needs an http\(s\) upstream/,
    'top-level shape errors still refuse the document',
  );
});

test("unreadable guards fail closed for that set's tenants only: every tool that declares effects is refused, others pass", () => {
  const d = JSON.parse(JSON.stringify(doc()));
  d.policySets.internal.guards.rules.push({
    id: 'future',
    type: 'attachments-under-10mb',
    mode: 'shadow',
  });
  const v = validatePolicy(d);
  for (const [server, tool] of [
    ['outlook', 'outlook_send_mail'],
    ['outlook', 'outlook_create_event'],
    ['ms-teams', 'teams_add_member'],
    ['sharepoint', 'sharepoint_create_link'],
  ]) {
    const out = decideGuards(
      v,
      'firm',
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      server!,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      [{ id: 5, tool: tool!, arguments: { to: ['ann@acme.test'], from: 'desk@acme.test' } }],
      NOW,
    );
    assert.equal(out.denial?.rule.id, 'guard-configuration', tool);
    assert.equal(out.denial.id, 5);
    assert.match(out.denial.message, /guard configuration could not be read by this gateway/);
    assert.deepEqual(out.facts, [
      {
        guard: 'guard-configuration',
        type: 'unreadable-configuration',
        mode: 'enforce',
        decision: 'deny',
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        tool: tool!,
        count: 0,
        outside: 0,
        malformed: 0,
      },
    ]);
  }
  assert.deepEqual(
    decideGuards(
      v,
      'firm',
      'outlook',
      [{ id: 1, tool: 'outlook_calendar_view', arguments: {} }],
      NOW,
    ).facts,
    [],
    'a tool without effects is not guarded',
  );
  assert.deepEqual(
    decideGuards(v, 'plain', 'outlook', send({ to: ['x@evil.test'] }), NOW).facts,
    [],
    'a tenant on another set is unaffected',
  );
  assert.equal(
    decideGuards(v, 'watcher', 'outlook', send({ to: ['x@evil.test'] }), NOW).wouldDeny,
    true,
    'another guarded set keeps working',
  );
});

test('unreadable server effects: tenants with guards are refused every call on that server; tenants without guards are unchanged', () => {
  const d = JSON.parse(JSON.stringify(doc()));
  d.servers.outlook.effects.outlook_send_mail = { recipients: { to: true } };
  const v = validatePolicy(d);
  for (const tool of ['outlook_send_mail', 'outlook_calendar_view']) {
    assert.equal(
      decideGuards(v, 'firm', 'outlook', [{ id: 1, tool, arguments: {} }], NOW).denial?.rule.id,
      'guard-configuration',
      tool,
    );
  }
  assert.equal(
    decideGuards(
      v,
      'firm',
      'ms-teams',
      [{ id: 1, tool: 'teams_add_member', arguments: { user: 'ann@acme.test' } }],
      NOW,
    ).denial,
    null,
    'other servers keep their guards',
  );
  assert.deepEqual(
    decideGuards(v, 'plain', 'outlook', send({ to: ['x@evil.test'] }), NOW).facts,
    [],
  );
});

test('a tenant whose orgDomains cannot be read allows no address under a domain guard', () => {
  const d = JSON.parse(JSON.stringify(doc()));
  d.tenants.firm.orgDomains = 'acme.test';
  const out = decideGuards(
    validatePolicy(d),
    'firm',
    'outlook',
    send({ from: 'desk@acme.test', to: ['ann@acme.test'] }),
    NOW,
  );
  assert.match(out.denial?.message ?? '', /none are configured/);
});

test('normalizeRepo: accepts strict owner/repo lowercased and rejects traversal, URLs, whitespace, and malformed shapes', async () => {
  const { normalizeRepo } = await import('../guards.js');
  assert.equal(normalizeRepo('Example-Org/App_1.0'), 'example-org/app_1.0');
  assert.equal(normalizeRepo('alpha/repo-one'), 'alpha/repo-one');
  for (const bad of [
    '',
    'only-owner',
    'owner/',
    '/repo',
    'owner/repo/extra',
    'https://github.com/owner/repo',
    'git@github.com:owner/repo.git',
    ' owner/repo',
    'owner/repo ',
    'owner/re po',
    'owner/repo\n',
    '../owner/repo',
    'owner/..',
    'owner/foo..bar',
    './repo',
    'owner/.',
    'owner/repo?q=1',
    'owner/repo#frag',
    'owner/repo%2fother',
    `${'a'.repeat(120)}/${'b'.repeat(120)}`,
  ]) {
    assert.equal(normalizeRepo(bad), null, JSON.stringify(bad));
  }
});

test('repo-in-spoke-allowlist: enforces tenant allowlist, case normalization, persona narrowing without widening, and fail-closed on missing/malformed', () => {
  const repoDoc = (): PolicyDocument => ({
    servers: {
      github: {
        upstream: UP,
        tools: {
          github_status: 'read',
          github_get_file: 'read',
          github_create_comment: 'write',
        },
        effects: {
          github_get_file: { repository: ['repo'] },
          github_create_comment: { repository: 'repo' },
        },
      },
    },
    policySets: {
      spoke: {
        defaultDecision: 'deny',
        tiers: { read: { decision: 'allow' }, write: { decision: 'allow' } },
        guards: {
          mode: 'enforce',
          rules: [{ id: 'spoke-repos', type: 'repo-in-spoke-allowlist' }],
        },
        personaOverrides: {
          narrow: { repoAllowlist: ['Example-Org/Alpha-App'] },
          widener: { repoAllowlist: ['example-org/alpha-app', 'other-org/secret'] },
          empty: { repoAllowlist: [] },
          'tools-only': { tools: { deny: ['github_create_comment'] } },
        },
      },
      'spoke-shadow': {
        defaultDecision: 'deny',
        tiers: { read: { decision: 'allow' } },
        guards: {
          mode: 'shadow',
          rules: [{ id: 'spoke-repos', type: 'repo-in-spoke-allowlist' }],
        },
      },
    },
    tenants: {
      alpha: {
        policySet: 'spoke',
        servers: ['github'],
        personas: ['main', 'narrow', 'widener', 'empty', 'tools-only'],
        repoAllowlist: ['Example-Org/Alpha-App', 'example-org/alpha-docs'],
      },
      beta: {
        policySet: 'spoke',
        servers: ['github'],
        personas: ['main', 'widener'],
        repoAllowlist: ['example-org/beta-app'],
      },
      unconfigured: {
        policySet: 'spoke',
        servers: ['github'],
        personas: ['main', 'widener'],
      },
      shadow: {
        policySet: 'spoke-shadow',
        servers: ['github'],
        repoAllowlist: ['example-org/alpha-app'],
      },
    },
  });

  const d = validatePolicy(repoDoc());
  const callRepo = (args: unknown, tool = 'github_get_file') => [{ id: 1, tool, arguments: args }];

  // Allowed repo (exact and mixed-case normalization).
  assert.equal(
    decideGuards(d, 'alpha', 'github', callRepo({ repo: 'example-org/alpha-app' }), NOW, 'main')
      .denial,
    null,
  );
  assert.equal(
    decideGuards(d, 'alpha', 'github', callRepo({ repo: 'EXAMPLE-ORG/ALPHA-DOCS' }), NOW, 'main')
      .denial,
    null,
  );

  // Tool without repository effect is not guarded.
  assert.deepEqual(
    decideGuards(d, 'alpha', 'github', [{ id: 1, tool: 'github_status', arguments: {} }], NOW)
      .facts,
    [],
  );

  // Cross-tenant repo denied with structured fact.repos and clear refusal message.
  const cross = decideGuards(
    d,
    'alpha',
    'github',
    callRepo({ repo: 'example-org/beta-app' }),
    NOW,
    'main',
  );
  assert.ok(cross.denial);
  assert.equal(cross.denial.rule.type, 'repo-in-spoke-allowlist');
  assert.deepEqual(cross.denial.fact.repos, ['example-org/beta-app']);
  assert.deepEqual(cross.denial.fact.fields, ['repo']);
  assert.equal(cross.denial.fact.outside, 1);
  assert.equal(cross.denial.fact.malformed, 0);
  assert.match(cross.denial.message, /example-org\/beta-app/);
  assert.match(cross.denial.message, /The call was not made\./);

  // Missing, empty, non-string, URL, extra slash, whitespace, traversal -> malformed fail-closed.
  for (const args of [
    {},
    undefined,
    { repo: undefined },
    { repo: null },
    { repo: '' },
    { repo: 42 },
    { repo: ['example-org/alpha-app'] },
    { repo: { name: 'example-org/alpha-app' } },
    { repo: 'https://github.com/example-org/alpha-app' },
    { repo: 'example-org/alpha-app/extra' },
    { repo: '../example-org/alpha-app' },
    { repo: 'example-org/..' },
    { repo: ' example-org/alpha-app ' },
  ]) {
    const out = decideGuards(d, 'alpha', 'github', callRepo(args), NOW, 'main');
    assert.ok(out.denial, `must fail closed for ${JSON.stringify(args)}`);
    assert.equal(out.denial.fact.malformed, 1, JSON.stringify(args));
    assert.deepEqual(out.denial.fact.fields, ['repo'], JSON.stringify(args));
    assert.match(out.denial.message, /missing or could not be read as owner\/repo/);
  }

  // Persona narrowing: narrow can access alpha-app but NOT alpha-docs.
  assert.equal(
    decideGuards(d, 'alpha', 'github', callRepo({ repo: 'example-org/alpha-app' }), NOW, 'narrow')
      .denial,
    null,
  );
  const narrowedOut = decideGuards(
    d,
    'alpha',
    'github',
    callRepo({ repo: 'example-org/alpha-docs' }),
    NOW,
    'narrow',
  );
  assert.ok(narrowedOut.denial);
  assert.deepEqual(narrowedOut.denial.fact.repos, ['example-org/alpha-docs']);

  // Persona CANNOT widen beyond tenant ceiling!
  const widenAttempt = decideGuards(
    d,
    'alpha',
    'github',
    callRepo({ repo: 'other-org/secret' }),
    NOW,
    'widener',
  );
  assert.ok(widenAttempt.denial, 'persona repoAllowlist must never widen past tenant ceiling');
  assert.deepEqual(widenAttempt.denial.fact.repos, ['other-org/secret']);

  // On beta (tenant allows only beta-app), widener's persona list has no intersection -> denies everything.
  assert.ok(
    decideGuards(d, 'beta', 'github', callRepo({ repo: 'example-org/beta-app' }), NOW, 'widener')
      .denial,
  );
  assert.ok(
    decideGuards(d, 'beta', 'github', callRepo({ repo: 'example-org/alpha-app' }), NOW, 'widener')
      .denial,
  );

  // Persona with explicit empty repoAllowlist denies all repos.
  assert.ok(
    decideGuards(d, 'alpha', 'github', callRepo({ repo: 'example-org/alpha-app' }), NOW, 'empty')
      .denial,
  );

  // Persona override without repoAllowlist inherits tenant ceiling.
  assert.equal(
    decideGuards(
      d,
      'alpha',
      'github',
      callRepo({ repo: 'example-org/alpha-docs' }),
      NOW,
      'tools-only',
    ).denial,
    null,
  );

  // Tenant without repoAllowlist denies all repos even for a persona with repoAllowlist.
  const noAllowlist = decideGuards(
    d,
    'unconfigured',
    'github',
    callRepo({ repo: 'example-org/alpha-app' }),
    NOW,
    'widener',
  );
  assert.ok(noAllowlist.denial);
  assert.match(noAllowlist.denial.message, /none are configured/);

  // Shadow mode logs would-deny without denying.
  const shadowOut = decideGuards(d, 'shadow', 'github', callRepo({ repo: 'other-org/repo' }), NOW);
  assert.equal(shadowOut.denial, null);
  assert.equal(shadowOut.wouldDeny, true);
  assert.deepEqual(shadowOut.facts[0]?.repos, ['other-org/repo']);

  // Batch merges distinct outside repos and caps at 10.
  const batchCalls = Array.from({ length: 15 }, (_, i) => ({
    id: i,
    tool: 'github_get_file',
    arguments: { repo: `other-org/repo-${i}` },
  }));
  const batchOut = decideGuards(d, 'alpha', 'github', batchCalls, NOW, 'main');
  assert.equal(batchOut.facts[0]?.outside, 15);
  assert.equal(batchOut.facts[0]?.repos?.length, 10);

  // Malformed tenant repoAllowlist warns in validatePolicy and fails closed (ignores invalid entries).
  const badTenant = repoDoc();
  (badTenant.tenants.alpha as Record<string, unknown>).repoAllowlist = 'example-org/alpha-app';
  const warnings: string[] = [];
  const loaded = validatePolicy(badTenant, (w) => warnings.push(w));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /repoAllowlist must be a list/);
  assert.ok(
    decideGuards(loaded, 'alpha', 'github', callRepo({ repo: 'example-org/alpha-app' }), NOW)
      .denial,
  );
});
