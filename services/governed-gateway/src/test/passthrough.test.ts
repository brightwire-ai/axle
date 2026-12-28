import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decidePassthrough, PASSTHROUGH_MAX_TTL_MS, parseTurnBinding } from '../passthrough.js';
import type { PolicyDocument } from '../types.js';

const NOW = 1_800_000_000_000;
const OID = '00000000-0000-0000-0000-0000000000a1';
const doc = (actorPassthrough?: boolean): PolicyDocument => ({
  servers: {},
  policySets: {},
  tenants: {
    ec: {
      personas: ['main', 'engineering', 'reviewer'],
      ...(actorPassthrough === undefined ? {} : { actorPassthrough }),
    },
  },
});
const bind = (o: Record<string, string | number> = {}) =>
  `v1;via=${o.via ?? 'channel'};persona=${o.persona ?? 'marketing'};turn=${o.turn ?? 'r1'};msg=${o.msg ?? 'm1'};exp=${o.exp ?? NOW + 60_000}`;

test('parseTurnBinding: well-formed, partial and hostile values', () => {
  assert.deepEqual(parseTurnBinding(bind()).binding, {
    via: 'channel',
    persona: 'marketing',
    turn: 'r1',
    msg: 'm1',
    exp: NOW + 60_000,
  });
  assert.equal(parseTurnBinding('v1;persona=marketing').binding, null);
  assert.equal(parseTurnBinding('v1;persona=marketing').persona, 'marketing');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(parseTurnBinding(bind() + ';persona=main').persona, null, 'duplicate key refused');
  assert.equal(parseTurnBinding(bind({ turn: 'a b' })).binding, null);
  assert.equal(parseTurnBinding(bind({ msg: 'x'.repeat(129) })).binding, null);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  assert.equal(parseTurnBinding('v2;' + bind().slice(3)).persona, null);
  assert.equal(parseTurnBinding(['a', 'b']).binding, null);
  assert.equal(parseTurnBinding(undefined).persona, null);
});

test('decidePassthrough: no actor, hub-agent and fleet personas are unchanged', () => {
  assert.deepEqual(
    decidePassthrough(doc(true), 'ec', 'marketing', ['marketing'], null, bind(), undefined, NOW),
    { kind: 'unchanged', actor: null },
  );
  assert.equal(
    decidePassthrough(
      doc(false),
      'ec',
      'marketing',
      ['marketing'],
      'hub-agent',
      undefined,
      undefined,
      NOW,
    ).kind,
    'unchanged',
  );
  assert.equal(
    decidePassthrough(doc(false), 'ec', 'main', ['marketing'], OID, undefined, undefined, NOW).kind,
    'unchanged',
  );
  assert.equal(
    decidePassthrough(
      doc(false),
      'ec',
      null,
      ['marketing'],
      OID,
      bind({ persona: 'main' }),
      undefined,
      NOW,
    ).kind,
    'unchanged',
  );
  // A runtime id that shadows a fleet persona is treated as the fleet persona.
  assert.equal(
    decidePassthrough(
      doc(false),
      'ec',
      'engineering',
      ['engineering'],
      OID,
      undefined,
      undefined,
      NOW,
    ).kind,
    'unchanged',
  );
});

test('decidePassthrough: (e) switch absent or false drops every specialist actor', () => {
  for (const d of [doc(undefined), doc(false)]) {
    const r = decidePassthrough(d, 'ec', 'marketing', ['marketing'], OID, bind(), undefined, NOW);
    assert.deepEqual(r, { kind: 'drop', specialist: 'marketing', reason: 'passthrough-off' });
  }
  assert.equal(
    decidePassthrough(doc(true), 'other', 'marketing', ['marketing'], OID, bind(), undefined, NOW)
      .kind,
    'drop',
  );
});

test('decidePassthrough: (b)(d) scope and fail-closed', () => {
  const d = doc(true);
  const run = (client: string | null, turn: string | undefined, origin?: string) =>
    decidePassthrough(d, 'ec', client, ['marketing', 'website'], OID, turn, origin, NOW);
  const ok = run('marketing', bind());
  assert.equal(ok.kind, 'allow');
  assert.equal(
    run(null, bind()).kind,
    'allow',
    'persona-less client, specialist session: bound by the session persona',
  );
  assert.equal((run('marketing', undefined) as { reason: string }).reason, 'no-turn-binding');
  assert.equal((run('website', bind()) as { reason: string }).reason, 'persona-mismatch');
  assert.equal((run('engineering', bind()) as { reason: string }).reason, 'persona-mismatch');
  assert.equal((run('marketing', bind({ exp: NOW })) as { reason: string }).reason, 'expired');
  assert.equal(
    (run('marketing', bind({ exp: NOW + PASSTHROUGH_MAX_TTL_MS + 1 })) as { reason: string })
      .reason,
    'ttl-too-long',
  );
  assert.equal(run('marketing', bind({ exp: NOW + PASSTHROUGH_MAX_TTL_MS })).kind, 'allow');
});

test('decidePassthrough: (c) a spawned worker of a specialist gets no actor, whatever its persona', () => {
  const d = doc(true);
  for (const client of ['marketing', 'engineering', 'reviewer', null]) {
    const r = decidePassthrough(d, 'ec', client, ['marketing'], OID, bind(), 'marketing', NOW);
    assert.deepEqual(
      r,
      { kind: 'drop', specialist: 'marketing', reason: 'spawned-worker' },
      String(client),
    );
  }
  // A worker spawned by main (origin is a fleet persona) keeps today's path.
  assert.equal(
    decidePassthrough(d, 'ec', 'engineering', ['marketing'], OID, undefined, 'main', NOW).kind,
    'unchanged',
  );
});
