// node --test tools/openclaw-patch-check/worked/lib/named-patch.test.mjs
// Needs acorn (npm ci --prefix tools/isolation, or ACORN_FROM).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  anchor,
  commitAll,
  findModule,
  fingerprint,
  PatchError,
  PatchModule,
  parseNumericLiteral,
} from './named-patch.mjs';

const MARK = '/* axle test */';

const FORMATTED = `import { helper as h } from "./dep.mjs";
const LIMIT_RE = /\\blimit\\b/i;
function classify({ message, status }) {
\tif (LIMIT_RE.test(message)) return "rate_limit";
\tif (status === void 0) return "unknown";
}
function build(msg, opts) {
\treturn {
\t\tstatus: parse(msg.text?.trim() ?? "")?.code,
\t\tprovider: opts?.provider ?? msg.provider
\t};
}
export { classify as t, build as n };
`;

const MINIFIED =
  'import{helper as h}from"./dep.mjs";const LIMIT_RE=/\\blimit\\b/i;' +
  'function classify({message:e,status:t}){if(LIMIT_RE.test(e))return`rate_limit`;if(t===void 0)return`unknown`}' +
  'function build(e,t){return{status:parse(e.text?.trim()??``)?.code,provider:t?.provider??e.provider}}' +
  'export{classify as t,build as n};';

function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'named-patch-'));
  for (const [name, src] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), src);
  return dir;
}

const STATUS = 'status: parse($msg.text?.trim() ?? "")?.code';
const STATUS_NEW = `$& ?? ($msg.code === "401" ? 401 : void 0) ${MARK}`;

for (const [label, src] of [
  ['formatted', FORMATTED],
  ['minified', MINIFIED],
]) {
  test(`${label}: one anchor matches, the local name is carried into the replacement`, () => {
    const dir = tree({ 'chunk-AbC123.mjs': src });
    try {
      const mod = findModule(dir, { declares: 'build', marker: MARK });
      mod.replaceInFunction('build', STATUS, STATUS_NEW);
      mod.commit('check');
      assert.equal(fs.readFileSync(mod.file, 'utf8'), src, 'check mode writes nothing');
      mod.commit('apply');
      const out = fs.readFileSync(mod.file, 'utf8');
      const local = label === 'formatted' ? 'msg' : 'e';
      assert.ok(out.includes(`?? (${local}.code === "401" ? 401 : void 0) ${MARK}`), out);
      const again = new PatchModule(mod.file, MARK);
      again.replaceInFunction('build', STATUS, STATUS_NEW);
      again.commit('apply');
      assert.equal(fs.readFileSync(mod.file, 'utf8'), out, 'second run is a no-op');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${label}: a wrapped function keeps its name for callers and exports`, async () => {
    const dir = tree({ 'chunk-AbC123.mjs': src.replace(/import[^;]*;\n?/, '') });
    try {
      const mod = findModule(dir, { declares: 'classify', marker: MARK });
      mod.expectFingerprint('classify', [fingerprint(mod.fn('classify').text)]);
      mod.wrapFunction(
        'classify',
        (upstream) =>
          `function classify(signal) {\n\t${MARK}\n\tif (signal.status === 401) return "auth";\n\treturn ${upstream}(signal);\n}`,
      );
      commitAll([mod], 'apply');
      const out = fs.readFileSync(mod.file, 'utf8');
      const body = out.replace(/export\s*\{[^}]*\};?\s*$/, '');
      const run = new Function('parse', `${body}\nreturn classify;`)(() => null);
      assert.equal(run({ message: 'x', status: 401 }), 'auth');
      assert.equal(run({ message: 'over the limit' }), 'rate_limit');
      assert.equal(run({ message: 'x' }), 'unknown');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('a missing anchor, a repeated anchor and an unreviewed function all fail closed', () => {
  const dir = tree({ 'chunk-AbC123.mjs': MINIFIED });
  try {
    const mod = findModule(dir, { declares: 'build', marker: MARK });
    assert.throws(
      () => mod.replaceInFunction('build', 'status: other($m)', 'x'),
      /anchor not found/,
    );
    assert.throws(
      () => mod.replaceInFunction('build', 'provider', 'x'),
      /anchor not unique \(3x\)/,
    );
    assert.throws(() => mod.expectFingerprint('build', ['0000000000000000']), /not a reviewed one/);
    assert.throws(() => mod.fn('absent'), PatchError);
    assert.equal(fs.readFileSync(mod.file, 'utf8'), MINIFIED);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an anchor is scoped to the named function, not the module', () => {
  const dir = tree({ 'chunk-AbC123.mjs': MINIFIED });
  try {
    const mod = findModule(dir, { declares: 'classify', marker: MARK });
    assert.throws(
      () => mod.replaceInFunction('classify', STATUS, STATUS_NEW),
      /anchor not found in classify/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an edit that matches but is not valid JavaScript is refused before writing', () => {
  const dir = tree({ 'chunk-AbC123.mjs': MINIFIED });
  try {
    const mod = findModule(dir, { declares: 'build', marker: MARK });
    mod.replaceInFunction('build', STATUS, `$& ?? ( ${MARK}`);
    assert.throws(() => mod.commit('apply'), /does not parse/);
    assert.equal(fs.readFileSync(mod.file, 'utf8'), MINIFIED);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a module is found by the function it declares; two declaring modules is an error', () => {
  const dir = tree({
    'a-111.mjs': MINIFIED,
    'b-222.mjs': 'function other(){}',
    'facade-333.mjs': MINIFIED,
  });
  try {
    assert.throws(
      () => findModule(dir, { declares: 'build', marker: MARK }),
      /declared by 2 modules/,
    );
    assert.equal(
      findModule(dir, { declares: 'build', fileRe: /^a-/, marker: MARK }).name,
      'a-111.mjs',
    );
    assert.throws(() => findModule(dir, { declares: 'nowhere', marker: MARK }), /no module/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('exportAlias resolves the minified export name, and addImport lands first', () => {
  const dir = tree({ 'chunk-AbC123.mjs': MINIFIED });
  try {
    const mod = findModule(dir, { declares: 'build', marker: MARK });
    assert.equal(mod.exportAlias('build'), 'n');
    assert.throws(() => mod.exportAlias('parse'), /does not export/);
    mod.addImport(`import { x as parse } from "./other.mjs"; ${MARK}`);
    mod.commit('apply');
    assert.ok(
      fs.readFileSync(mod.file, 'utf8').startsWith('import { x as parse } from "./other.mjs";'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('anchor: quote style and whitespace are tolerated, word boundaries are not', () => {
  assert.ok(anchor('kind === "a"').test('kind===`a`'));
  assert.ok(anchor('kind === "a"').test("kind === 'a'"));
  assert.ok(!anchor('kind === "a"').test('mykind===`a`'));
  assert.ok(anchor('return $x').test('return e'));
  assert.ok(!anchor('return $x').test('returne'));
  assert.ok(!anchor('$a + $a').test('e+t'), 'a repeated hole must be the same identifier');
});

test('findModule locates top-level const/let/var declarations including exported and multi-declarator', () => {
  const dir = tree({
    'consts-111.mjs': [
      'const FIRST_TIMEOUT = 2e4,',
      '  SECOND_TIMEOUT = 2e4;',
      'export const EXPORTED_TIMEOUT = 3e4;',
      'let MUTABLE_LIMIT = 10;',
      'var LEGACY_FLAG = true;',
    ].join('\n'),
    'importer-222.mjs':
      'import { EXPORTED_TIMEOUT } from "./consts-111.mjs";\nconsole.log(EXPORTED_TIMEOUT);\n',
  });
  try {
    for (const [name, kind] of [
      ['FIRST_TIMEOUT', 'const'],
      ['SECOND_TIMEOUT', 'const'],
      ['EXPORTED_TIMEOUT', 'const'],
      ['MUTABLE_LIMIT', 'variable'],
      ['LEGACY_FLAG', 'variable'],
    ]) {
      const mod = findModule(dir, { declares: name, kind, marker: MARK });
      assert.equal(mod.name, 'consts-111.mjs', `${name} (${kind})`);
      assert.ok(mod.constants.has(name));
    }
    const mod = findModule(dir, { declares: 'EXPORTED_TIMEOUT', kind: 'const', marker: MARK });
    assert.equal(mod.exportAlias('EXPORTED_TIMEOUT'), 'EXPORTED_TIMEOUT');
    assert.equal(mod.constInit('EXPORTED_TIMEOUT'), '3e4');
    assert.equal(mod.constInit('SECOND_TIMEOUT'), '2e4');
    assert.equal(
      findModule(dir, { declares: 'FIRST_TIMEOUT', kind: 'any', marker: MARK }).name,
      'consts-111.mjs',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findModule locates top-level class declarations including exported and default-exported', () => {
  const dir = tree({
    'classes-111.mjs': [
      'class InternalRunner { run() { return 1; } }',
      'export class PublicClient { timeout() { return 2e4; } }',
    ].join('\n'),
    'default-222.mjs': 'export default class DefaultService { start() {} }\n',
    'consumer-333.mjs':
      'import { PublicClient } from "./classes-111.mjs";\nexport { PublicClient };\n',
  });
  try {
    assert.equal(
      findModule(dir, { declares: 'InternalRunner', kind: 'class', marker: MARK }).name,
      'classes-111.mjs',
    );
    assert.equal(
      findModule(dir, { declares: 'PublicClient', kind: 'class', marker: MARK }).name,
      'classes-111.mjs',
    );
    assert.equal(
      findModule(dir, { declares: 'DefaultService', kind: 'class', marker: MARK }).name,
      'default-222.mjs',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findModule ignores imports, re-exports, nested declarations, and wrong kinds', () => {
  const dir = tree({
    'imports-111.mjs': [
      'import { TARGET_CONST, TargetClass, targetFn } from "./real-444.mjs";',
      'import { other as ALIAS_CONST } from "./real-444.mjs";',
      'export { TARGET_CONST, TargetClass } from "./real-444.mjs";',
      'export { TARGET_CONST as ReExported };',
      'console.log(TARGET_CONST, TargetClass, targetFn, ALIAS_CONST);',
    ].join('\n'),
    'nested-222.mjs': [
      'function outer() {',
      '  const TARGET_CONST = 1;',
      '  class TargetClass {}',
      '  function targetFn() {}',
      '  return [TARGET_CONST, TargetClass, targetFn];',
      '}',
      'if (true) { const TARGET_CONST = 2; void TARGET_CONST; }',
      'export { outer };',
    ].join('\n'),
    'real-444.mjs': [
      'export const TARGET_CONST = 2e4;',
      'export class TargetClass { getMs() { return 2e4; } }',
      'export function targetFn() { return 2e4; }',
    ].join('\n'),
  });
  try {
    assert.equal(
      findModule(dir, { declares: 'TARGET_CONST', kind: 'const', marker: MARK }).name,
      'real-444.mjs',
    );
    assert.equal(
      findModule(dir, { declares: 'TargetClass', kind: 'class', marker: MARK }).name,
      'real-444.mjs',
    );
    assert.equal(findModule(dir, { declares: 'targetFn', marker: MARK }).name, 'real-444.mjs');
    assert.throws(
      () => findModule(dir, { declares: 'TARGET_CONST', marker: MARK }),
      /no module under \. declares top-level function TARGET_CONST/,
    );
    assert.throws(
      () => findModule(dir, { declares: 'TargetClass', marker: MARK }),
      /no module under \. declares top-level function TargetClass/,
    );
    assert.throws(
      () => findModule(dir, { declares: 'targetFn', kind: 'const', marker: MARK }),
      /no module under \. declares top-level constant\/variable targetFn/,
    );
    assert.throws(
      () => findModule(dir, { declares: 'TARGET_CONST', kind: 'class', marker: MARK }),
      /no module under \. declares top-level class TARGET_CONST/,
    );
    assert.throws(
      () => findModule(dir, { declares: 'ALIAS_CONST', kind: 'const', marker: MARK }),
      /no module under \. declares top-level constant\/variable ALIAS_CONST/,
    );
    assert.throws(
      () => findModule(dir, { declares: 'TARGET_CONST', kind: 'bogus', marker: MARK }),
      /unknown declaration kind/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('duplicate top-level constants and classes fail closed', () => {
  const dir = tree({
    'a-111.mjs': 'export const SHARED_CONST = 1;\nexport class SharedClass {}\n',
    'b-222.mjs': 'export const SHARED_CONST = 2;\nexport class SharedClass {}\n',
    'dup-333.mjs': 'var DUP = 1;\nvar DUP = 2;\n',
  });
  try {
    assert.throws(
      () => findModule(dir, { declares: 'SHARED_CONST', kind: 'const', marker: MARK }),
      /declared by 2 modules/,
    );
    assert.throws(
      () => findModule(dir, { declares: 'SharedClass', kind: 'class', marker: MARK }),
      /declared by 2 modules/,
    );
    assert.throws(
      () => findModule(dir, { declares: 'DUP', kind: 'variable', marker: MARK }),
      /declared more than once in dup-333\.mjs/,
    );
    const dupMod = new PatchModule(path.join(dir, 'dup-333.mjs'), MARK);
    assert.throws(() => dupMod.constant('DUP'), PatchError);
    assert.throws(() => dupMod.constInit('DUP'), PatchError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const [label, src] of [
  [
    'formatted',
    [
      'const FIRST_TIMEOUT = 2e4;',
      'const OTHER_TIMEOUT = 2e4;',
      'let NO_INIT;',
      'const REPEATED = 2e4 + 2e4;',
    ].join('\n'),
  ],
  [
    'minified',
    'const FIRST_TIMEOUT=2e4;const OTHER_TIMEOUT=2e4;let NO_INIT;const REPEATED=2e4+2e4;',
  ],
]) {
  test(`${label}: replaceInConstant edits only the named initializer and validates`, () => {
    const dir = tree({ 'consts-111.mjs': src });
    try {
      const mod = findModule(dir, { declares: 'FIRST_TIMEOUT', kind: 'const', marker: MARK });
      mod.replaceInConstant('FIRST_TIMEOUT', '2e4', `6e4 ${MARK}`);
      mod.commit('check');
      assert.equal(fs.readFileSync(mod.file, 'utf8'), src, 'check mode writes nothing');
      mod.commit('apply');
      const out = fs.readFileSync(mod.file, 'utf8');
      assert.ok(out.includes(`6e4 ${MARK}`), out);
      assert.match(out, /OTHER_TIMEOUT\s*=\s*2e4/, 'unrelated constant stays untouched');
      const again = new PatchModule(mod.file, MARK);
      again.replaceInConstant('FIRST_TIMEOUT', '2e4', `6e4 ${MARK}`);
      again.commit('apply');
      assert.equal(fs.readFileSync(mod.file, 'utf8'), out, 'second run is a no-op');

      const fresh = new PatchModule(
        path.join(dir, 'other.mjs').replace('other.mjs', 'consts-111.mjs'),
        '/* other */',
      );
      assert.throws(
        () => fresh.replaceInConstant('FIRST_TIMEOUT', '999', '1'),
        /anchor not found in FIRST_TIMEOUT/,
      );
      assert.throws(
        () => fresh.replaceInConstant('REPEATED', '2e4', '6e4'),
        /anchor not unique \(2x\) in REPEATED/,
      );
      assert.throws(() => fresh.replaceInConstant('NO_INIT', '2e4', '6e4'), /has no initializer/);
      fresh.replaceInConstant('OTHER_TIMEOUT', '2e4', '6e4 + ( /* other */');
      assert.throws(() => fresh.commit('apply'), /does not parse/);
      assert.equal(fs.readFileSync(mod.file, 'utf8'), out, 'invalid edit writes nothing');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('replaceInClass edits only the named top-level class and is idempotent', () => {
  const src = [
    'class First { timeout() { return 2e4; } }',
    'class Second { timeout() { return 2e4; } }',
  ].join('\n');
  const dir = tree({ 'cls-111.mjs': src });
  try {
    const mod = findModule(dir, { declares: 'First', kind: 'class', marker: MARK });
    assert.throws(() => mod.replaceInClass('First', 'missing()', 'x'), /anchor not found in First/);
    mod.replaceInClass('First', 'return 2e4', `return 6e4 ${MARK}`);
    mod.commit('check');
    assert.equal(fs.readFileSync(mod.file, 'utf8'), src, 'check mode writes nothing');
    mod.commit('apply');
    const out = fs.readFileSync(mod.file, 'utf8');
    assert.ok(out.includes(`return 6e4 ${MARK}`));
    assert.ok(out.includes('class Second { timeout() { return 2e4; } }'));
    const again = new PatchModule(mod.file, MARK);
    again.replaceInClass('First', 'return 2e4', `return 6e4 ${MARK}`);
    again.commit('apply');
    assert.equal(fs.readFileSync(mod.file, 'utf8'), out, 'second run is a no-op');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commitAll combines two lookups that land in the same file', () => {
  const src = [
    'const DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS = 2e4;',
    'async function browserScreenshotAction(opts) {',
    '  const timeoutMs = clampPositiveTimerTimeoutMs(opts.timeoutMs) ?? 2e4;',
    '  return timeoutMs;',
    '}',
  ].join('\n');
  const dir = tree({ 'a.mjs': src });
  try {
    const constants = findModule(dir, {
      declares: 'DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS',
      kind: 'const',
      marker: MARK,
    });
    const client = findModule(dir, {
      declares: 'browserScreenshotAction',
      marker: MARK,
    });
    assert.notEqual(constants, client);
    assert.equal(constants.file, client.file);

    constants.replaceInConstant('DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS', '2e4', `6e4 ${MARK}`);
    client.replaceInFunction(
      'browserScreenshotAction',
      'clampPositiveTimerTimeoutMs($opts.timeoutMs) ?? 2e4',
      `clampPositiveTimerTimeoutMs($opts.timeoutMs) ?? 6e4 ${MARK}`,
    );

    commitAll([constants, client], 'check');
    assert.equal(fs.readFileSync(constants.file, 'utf8'), src, 'check mode writes nothing');

    commitAll([constants, client], 'apply');
    const out = fs.readFileSync(constants.file, 'utf8');
    assert.ok(out.includes(`DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS = 6e4 ${MARK}`), out);
    assert.ok(out.includes(`clampPositiveTimerTimeoutMs(opts.timeoutMs) ?? 6e4 ${MARK}`), out);
    assert.ok(!out.includes('2e4'), out);

    const constantsAgain = findModule(dir, {
      declares: 'DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS',
      kind: 'const',
      marker: MARK,
    });
    const clientAgain = findModule(dir, {
      declares: 'browserScreenshotAction',
      marker: MARK,
    });
    constantsAgain.replaceInConstant('DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS', '2e4', `6e4 ${MARK}`);
    clientAgain.replaceInFunction(
      'browserScreenshotAction',
      'clampPositiveTimerTimeoutMs($opts.timeoutMs) ?? 2e4',
      `clampPositiveTimerTimeoutMs($opts.timeoutMs) ?? 6e4 ${MARK}`,
    );
    commitAll([constantsAgain, clientAgain], 'apply');
    assert.equal(fs.readFileSync(constants.file, 'utf8'), out, 'second run is a no-op');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commitAll rejects overlapping edits across separate instances without writing', () => {
  const srcA = 'const TIMEOUT = 2e4;\n';
  const srcB = 'const OTHER = 1;\n';
  const dir = tree({ 'a.mjs': srcA, 'b.mjs': srcB });
  try {
    const m1 = new PatchModule(path.join(dir, 'a.mjs'), MARK);
    const m2 = new PatchModule(path.join(dir, 'a.mjs'), MARK);
    const bMod = new PatchModule(path.join(dir, 'b.mjs'), MARK);
    m1.replaceInConstant('TIMEOUT', '2e4', `6e4 ${MARK}`);
    m2.replaceInConstant('TIMEOUT', '2e4', `9e4 ${MARK}`);
    bMod.replaceInConstant('OTHER', '1', `2 ${MARK}`);
    assert.throws(() => commitAll([m1, m2, bMod], 'apply'), /overlapping edits/);
    assert.equal(fs.readFileSync(path.join(dir, 'a.mjs'), 'utf8'), srcA);
    assert.equal(fs.readFileSync(path.join(dir, 'b.mjs'), 'utf8'), srcB);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commitAll rejects combined-parse failure and duplicate PatchModule instances', () => {
  const src = 'function alpha() { return 1; }\nfunction beta() { return 2; }\n';
  const dir = tree({ 'a.mjs': src });
  try {
    const file = path.join(dir, 'a.mjs');
    const m1 = new PatchModule(file, MARK);
    const m2 = new PatchModule(file, MARK);
    m1.insertAfterFunction('alpha', `const dupHelper = 1; ${MARK}`);
    m2.insertAfterFunction('beta', `const dupHelper = 2; ${MARK}`);
    assert.throws(() => commitAll([m1, m2], 'apply'), /does not parse/);
    assert.equal(fs.readFileSync(file, 'utf8'), src);

    const single = new PatchModule(file, MARK);
    single.replaceInFunction('alpha', 'return 1', `return 3 ${MARK}`);
    assert.throws(() => commitAll([single, single], 'apply'), /duplicate PatchModule instance/);
    assert.equal(fs.readFileSync(file, 'utf8'), src);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commitAll handles distinct markers on the same file', () => {
  const markA = '/* mark A */';
  const markB = '/* mark B */';
  const src = 'const FIRST = 1;\nconst SECOND = 2;\n';
  const dir = tree({ 'a.mjs': src });
  try {
    const file = path.join(dir, 'a.mjs');
    const a1 = new PatchModule(file, markA);
    const b1 = new PatchModule(file, markB);
    a1.replaceInConstant('FIRST', '1', `10 ${markA}`);
    b1.replaceInConstant('SECOND', '2', `20 ${markB}`);
    commitAll([a1, b1], 'apply');
    const both = fs.readFileSync(file, 'utf8');
    assert.ok(both.includes(`10 ${markA}`), both);
    assert.ok(both.includes(`20 ${markB}`), both);

    const a2 = new PatchModule(file, markA);
    const b2 = new PatchModule(file, markB);
    a2.replaceInConstant('FIRST', '1', `10 ${markA}`);
    b2.replaceInConstant('SECOND', '2', `20 ${markB}`);
    commitAll([a2, b2], 'apply');
    assert.equal(fs.readFileSync(file, 'utf8'), both, 'second run is a no-op');

    const partialSrc = `const FIRST = 10 ${markA};\nconst SECOND = 2;\n`;
    fs.writeFileSync(file, partialSrc);
    const a3 = new PatchModule(file, markA);
    const b3 = new PatchModule(file, markB);
    a3.replaceInConstant('FIRST', '1', `10 ${markA}`);
    b3.replaceInConstant('SECOND', '2', `20 ${markB}`);
    commitAll([a3, b3], 'apply');
    const partialOut = fs.readFileSync(file, 'utf8');
    assert.ok(partialOut.includes(`const FIRST = 10 ${markA};`), partialOut);
    assert.ok(partialOut.includes(`const SECOND = 20 ${markB};`), partialOut);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseNumericLiteral accepts only static numeric literals without executing code', () => {
  assert.equal(parseNumericLiteral('2e4'), 20000);
  assert.equal(parseNumericLiteral('6e4 /* marker */'), 60000);
  assert.equal(parseNumericLiteral('60000'), 60000);
  assert.equal(parseNumericLiteral('-1'), -1);
  assert.equal(parseNumericLiteral('+5'), 5);

  for (const bad of ['(() => 6e4)()', 'process.exit(0)', '2e4 + 1', "'60000'", 'foo']) {
    assert.throws(() => parseNumericLiteral(bad, 'timeout'), PatchError, bad);
  }
});
