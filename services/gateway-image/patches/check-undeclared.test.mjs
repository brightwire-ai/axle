import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freeNames } from './check-undeclared.mjs';

test('flags a name that is used but never imported or declared', () => {
  const src =
    'import { t as load } from "./x.mjs";\nexport async function f(k) { return loadGatewaySessionEntry(k).entry; }\n';
  assert.deepEqual([...freeNames(src).keys()], ['loadGatewaySessionEntry']);
});

test('ignores property keys, members, labels, typeof probes and globals', () => {
  const src = [
    'import x, { a as b } from "./y.mjs";',
    'const { c, d: [e = b], ...rest } = x;',
    'class K { #p = 1; m() { return this.#p; } static s = c; }',
    'outer: for (const i of [1]) { break outer; }',
    'const o = { e, missingKey: 1, [c]: 2, method() { return rest.prop; } };',
    'if (typeof Bun !== "undefined") console.log(o, process.env, new URL("http://a"));',
    'try { JSON.parse(""); } catch ({ message }) { void message; }',
    'export { K, o as obj };',
  ].join('\n');
  assert.deepEqual([...freeNames(src).keys()], []);
});

test('hoisted function and var declarations count as declared', () => {
  const src = 'use(); function use() { return later; } var later = 1;';
  assert.deepEqual([...freeNames(src, 'a.js').keys()], []);
});
