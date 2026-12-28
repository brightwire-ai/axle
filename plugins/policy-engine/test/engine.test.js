'use strict';
/**
 * Engine composition tests.
 * Run: node --test test/engine.test.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');

const { evaluate } = require(path.join(__dirname, '..', 'dist', 'engine.js'));
const { VERDICT, allow, deny, ask } = require(path.join(__dirname, '..', 'dist', 'types.js'));

describe('engine composition', () => {
  it('ALLOW-only returns ALLOW', () => {
    const r = evaluate([() => allow('a'), () => allow('b')], { data: { x: 1 } });
    assert.equal(r.verdict, VERDICT.ALLOW);
  });

  it('DENY short-circuits — later ALLOW cannot rescue', () => {
    let laterRan = false;
    const r = evaluate(
      [
        () => deny('blocked'),
        () => {
          laterRan = true;
          return allow('should not run');
        },
      ],
      {},
    );
    assert.equal(r.verdict, VERDICT.DENY);
    assert.match(r.reason || '', /blocked/);
    assert.equal(laterRan, false);
  });

  it('ASK then DENY → DENY wins', () => {
    const r = evaluate([() => ask('need approve'), () => deny('hard no')], {});
    assert.equal(r.verdict, VERDICT.DENY);
    assert.match(r.reason || '', /hard no/);
    assert.ok(Array.isArray(r.asks));
    assert.equal(r.asks.length, 1);
  });

  it('ASK only surfaces ASK', () => {
    const r = evaluate([() => allow('ok'), () => ask('please approve exec')], {});
    assert.equal(r.verdict, VERDICT.ASK);
    assert.match(r.reason || '', /approve/);
    assert.ok(r.asks && r.asks.length >= 1);
  });

  it('multiple ASKs accumulate; first ASK reason preserved', () => {
    const r = evaluate([() => ask('first'), () => ask('second'), () => allow()], {});
    assert.equal(r.verdict, VERDICT.ASK);
    assert.match(r.reason || '', /first/);
    assert.equal(r.asks.length, 2);
  });

  it('exception → DENY fail-closed', () => {
    const r = evaluate(
      [
        () => allow('ok'),
        () => {
          throw new Error('boom inside policy');
        },
      ],
      {},
    );
    assert.equal(r.verdict, VERDICT.DENY);
    assert.match(r.reason || '', /fail-closed/);
    assert.match(r.reason || '', /boom/);
  });

  it('ALLOW data rewrite chains forward', () => {
    const r = evaluate(
      [
        () => allow(undefined, { data: { n: 1 } }),
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        (ctx) => allow(undefined, { data: { n: (ctx.data && ctx.data.n) + 1 } }),
      ],
      { data: { n: 0 } },
    );
    assert.equal(r.verdict, VERDICT.ALLOW);
    assert.equal(r.data.n, 2);
  });

  it('empty policy list → ALLOW', () => {
    const r = evaluate([], {});
    assert.equal(r.verdict, VERDICT.ALLOW);
  });

  it('unknown declarative type → DENY', () => {
    const r = evaluate([{ type: 'no_such_policy' }], {}, { builtins: {} });
    assert.equal(r.verdict, VERDICT.DENY);
    assert.match(r.reason || '', /unknown policy type/);
  });

  it('invalid policy entry → DENY', () => {
    const r = evaluate([null, 'bad'], {});
    assert.equal(r.verdict, VERDICT.DENY);
  });
});
