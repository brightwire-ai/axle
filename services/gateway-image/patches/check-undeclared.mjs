#!/usr/bin/env node
// Fails when build-time patches reference identifiers that no module scope
// declares: a missing import in a re-anchored patch parses fine (node --check)
// and only throws ReferenceError at runtime (brightwire
// restart-sentinel loadGatewaySessionEntry, 2026-12-14).
//
//   node check-undeclared.mjs <pristine dist> <patched dist>
//
// Every .js/.mjs/.cjs file under the patched dist that differs from (or is
// absent in) the pristine dist is parsed with acorn. A file fails when it
// references a name that is declared nowhere in the file, is not a runtime
// global, and was not already free in the pristine file. The analysis is
// scope-flat on purpose: it catches names declared nowhere, which is the
// missing-import class, without false positives from shadowing rules.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
function loadAcorn() {
  const roots = [
    process.env.ACORN_FROM,
    path.join(here, '../../../tools/isolation/package.json'),
    import.meta.url,
  ];
  for (const root of roots) {
    if (!root) continue;
    try {
      return createRequire(root)('acorn');
    } catch {}
  }
  throw new Error('acorn not found; run npm ci --prefix tools/isolation');
}
const acorn = loadAcorn();

const GLOBALS = new Set([
  ...Object.getOwnPropertyNames(globalThis),
  'arguments',
  'require',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'undefined',
  'NaN',
  'Infinity',
  'globalThis',
  'process',
  'Buffer',
]);

function parse(src, file) {
  const opts = {
    ecmaVersion: 'latest',
    locations: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
  };
  const order = file.endsWith('.cjs') ? ['script', 'module'] : ['module', 'script'];
  let err;
  for (const sourceType of order) {
    try {
      return acorn.parse(src, { ...opts, sourceType });
    } catch (e) {
      err = e;
    }
  }
  throw err;
}

export function freeNames(src, file = 'x.mjs') {
  const declared = new Set();
  const refs = new Map();
  const ref = (node) => {
    if (!refs.has(node.name)) refs.set(node.name, node.loc ? node.loc.start.line : node.start);
  };
  function bind(p) {
    if (!p) return;
    switch (p.type) {
      case 'Identifier':
        declared.add(p.name);
        break;
      case 'ObjectPattern':
        for (const prop of p.properties) {
          if (prop.type === 'RestElement') bind(prop.argument);
          else {
            if (prop.computed) walk(prop.key);
            bind(prop.value);
          }
        }
        break;
      case 'ArrayPattern':
        for (const el of p.elements) bind(el);
        break;
      case 'RestElement':
        bind(p.argument);
        break;
      case 'AssignmentPattern':
        bind(p.left);
        walk(p.right);
        break;
      default:
        walk(p);
    }
  }
  function fn(node) {
    if (node.id) declared.add(node.id.name);
    for (const param of node.params) bind(param);
    walk(node.body);
  }
  function walk(node) {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Identifier':
        ref(node);
        return;
      case 'PrivateIdentifier':
      case 'MetaProperty':
      case 'Literal':
      case 'TemplateElement':
        return;
      case 'VariableDeclarator':
        bind(node.id);
        walk(node.init);
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        fn(node);
        return;
      case 'ClassDeclaration':
      case 'ClassExpression':
        if (node.id) declared.add(node.id.name);
        walk(node.superClass);
        walk(node.body);
        return;
      case 'CatchClause':
        bind(node.param);
        walk(node.body);
        return;
      case 'ImportSpecifier':
      case 'ImportDefaultSpecifier':
      case 'ImportNamespaceSpecifier':
        declared.add(node.local.name);
        return;
      case 'ExportSpecifier':
        if (node.local.type === 'Identifier') ref(node.local);
        return;
      case 'ExportAllDeclaration':
        return;
      case 'ImportDeclaration':
        for (const s of node.specifiers) walk(s);
        return;
      case 'MemberExpression':
        walk(node.object);
        if (node.computed) walk(node.property);
        return;
      case 'Property':
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) walk(node.key);
        else if (node.type === 'Property' && node.shorthand) {
          walk(node.value);
          return;
        }
        walk(node.value);
        return;
      case 'LabeledStatement':
        walk(node.body);
        return;
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      case 'UnaryExpression':
        if (node.operator === 'typeof' && node.argument.type === 'Identifier') return;
        walk(node.argument);
        return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'type' || key === 'start' || key === 'end') continue;
      const v = node[key];
      if (Array.isArray(v)) for (const c of v) walk(c);
      else if (v && typeof v.type === 'string') walk(v);
    }
  }
  walk(parse(src, file));
  const free = new Map();
  for (const [name, line] of refs)
    if (!declared.has(name) && !GLOBALS.has(name)) free.set(name, line);
  return free;
}

function listJs(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name !== 'node_modules') listJs(p, base, out);
    } else if (/\.(m|c)?js$/.test(ent.name)) out.push(path.relative(base, p));
  }
  return out;
}

export function checkDists(pristine, patched) {
  const problems = [];
  let checked = 0;
  for (const rel of listJs(patched)) {
    const after = fs.readFileSync(path.join(patched, rel), 'utf8');
    const beforePath = path.join(pristine, rel);
    const before = fs.existsSync(beforePath) ? fs.readFileSync(beforePath, 'utf8') : null;
    if (before === after) continue;
    checked++;
    const baseline = before === null ? new Map() : freeNames(before, rel);
    for (const [name, line] of freeNames(after, rel)) {
      if (!baseline.has(name)) problems.push(`${rel}:${line}: ${name} is not declared or imported`);
    }
  }
  return { checked, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [pristine, patched] = process.argv.slice(2);
  if (!pristine || !patched) {
    console.error('usage: check-undeclared.mjs <pristine dist> <patched dist>');
    process.exit(2);
  }
  const { checked, problems } = checkDists(pristine, patched);
  if (problems.length) {
    console.error('[patches] undeclared identifiers in patched modules:');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`[patches] undeclared-identifier check ok (${checked} patched modules)`);
}
