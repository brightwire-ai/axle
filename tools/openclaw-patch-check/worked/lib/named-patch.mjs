// Name-scoped patching for OpenClaw builds whose dist is minified.
//
// The patch scripts in services/gateway-image/patches anchor on exact strings
// of formatted upstream code (patches/_lib.py). A minified build keeps
// top-level names (function declarations, module constants, import aliases)
// and drops everything those strings relied on: whitespace, local names, quote
// style. This helper anchors on what survives:
//
//   - a module is found by the top-level declaration it defines (function,
//     constant/variable, or class), not by its chunk file name (declarations
//     move between chunks from build to build);
//   - an edit is scoped to one named top-level function, constant initializer,
//     or class;
//   - inside that function an anchor is written once and tolerates whitespace,
//     quote style and renamed local identifiers;
//   - a function can be wrapped or replaced by name, guarded by a fingerprint
//     of the upstream text that was reviewed.
//
// It keeps the contract of _lib.py: every anchor must match exactly once, a
// miss exits non-zero, a marker makes a second run a no-op, and check mode
// never writes. Check mode also parses the patched text, so an edit that
// matches but yields invalid JavaScript fails before anything is written.
//
// Proof of form for the pin-move strategy
// (docs/design/openclaw-minified-dist-patch-strategy.md). Nothing in the
// gateway image build loads this file.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function loadAcorn() {
  const roots = [
    process.env.ACORN_FROM,
    path.join(here, '../../../isolation/package.json'),
    import.meta.url,
  ];
  for (const root of roots) {
    if (!root) continue;
    try {
      return createRequire(root)('acorn');
    } catch {}
  }
  throw new Error('acorn not found; run npm ci --prefix tools/isolation or set ACORN_FROM');
}
const acorn = loadAcorn();

export class PatchError extends Error {}

export function die(message) {
  throw new PatchError(message);
}

/** Run a patch body with the --dist/--root/--mode interface of patch.py. */
export async function main(description, body) {
  const argv = process.argv.slice(2);
  const args = { dist: undefined, root: undefined, mode: 'apply' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    if (!(key in args) || i + 1 >= argv.length) {
      console.error(`usage: --dist <dir> [--root <dir>] [--mode apply|check]  (${description})`);
      process.exit(2);
    }
    i += 1;
    args[key] = argv[i];
  }
  if (!args.dist || !['apply', 'check'].includes(args.mode)) {
    console.error(`usage: --dist <dir> [--root <dir>] [--mode apply|check]  (${description})`);
    process.exit(2);
  }
  try {
    await body(args);
  } catch (err) {
    if (!(err instanceof PatchError)) throw err;
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

function parse(src, file) {
  const base = { ecmaVersion: 'latest', allowHashBang: true };
  const types = file.endsWith('.cjs') ? ['script'] : ['module', 'script'];
  let first;
  for (const sourceType of types) {
    try {
      return acorn.parse(src, { ...base, sourceType });
    } catch (err) {
      first ??= err;
    }
  }
  die(`${path.basename(file)} does not parse: ${first.message}`);
}

function topLevelDeclarations(ast) {
  const functions = new Map();
  const constants = new Map();
  const classes = new Map();
  const record = (map, name, node) => {
    if (map.has(name)) map.set(name, null);
    else map.set(name, node);
  };
  for (const node of ast.body) {
    const decl =
      (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') &&
      node.declaration
        ? node.declaration
        : node;
    if (decl.type === 'FunctionDeclaration' && decl.id) {
      record(functions, decl.id.name, decl);
    } else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        if (d.id.type === 'Identifier') record(constants, d.id.name, d);
      }
    } else if (decl.type === 'ClassDeclaration' && decl.id) {
      record(classes, decl.id.name, decl);
    }
  }
  return { functions, constants, classes };
}

/** First 16 hex digits of the sha256 of a function's exact upstream text. */
export function fingerprint(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

const IDENT = '[A-Za-z_$][\\w$]*';
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Compile a readable anchor into a RegExp that tolerates what a minifier
 * changes. Rules:
 *   - whitespace between tokens is optional, and required only between two
 *     word tokens (`return x`, `void 0`);
 *   - `$name` matches one identifier; a second `$name` must be the same one;
 *   - a "double-quoted" literal matches the same text in ", ' or ` quotes;
 *   - a `template literal` and everything else matches exactly.
 * Property names, called top-level functions and string contents are written
 * out in full, because those survive minification.
 */
export function anchor(text) {
  const tokens = [];
  const re = new RegExp(
    [
      '(?<ws>\\s+)',
      '(?<hole>\\$[A-Za-z_][\\w]*)',
      '(?<str>"(?:[^"\\\\]|\\\\.)*")',
      '(?<tpl>`(?:[^`\\\\]|\\\\.)*`)',
      '(?<word>[A-Za-z_][\\w$]*|\\d[\\w.]*)',
      '(?<punct>[^\\s])',
    ].join('|'),
    'gy',
  );
  for (const m of text.matchAll(re)) {
    const g = m.groups;
    if (g.ws !== undefined) continue;
    if (g.hole !== undefined) tokens.push({ kind: 'word', hole: g.hole.slice(1) });
    else if (g.str !== undefined) tokens.push({ kind: 'str', body: g.str.slice(1, -1) });
    else if (g.tpl !== undefined) tokens.push({ kind: 'tpl', body: g.tpl });
    else if (g.word !== undefined) tokens.push({ kind: 'word', text: g.word });
    else tokens.push({ kind: 'punct', text: g.punct });
  }
  if (!tokens.length) die('empty anchor');
  const seen = new Set();
  let source = '';
  tokens.forEach((tok, i) => {
    if (i > 0) source += tokens[i - 1].kind === 'word' && tok.kind === 'word' ? '\\s+' : '\\s*';
    if (tok.hole) {
      source += seen.has(tok.hole) ? `\\k<${tok.hole}>` : `(?<${tok.hole}>${IDENT})`;
      seen.add(tok.hole);
    } else if (tok.kind === 'str') {
      source += `(?:"${escapeRe(tok.body)}"|'${escapeRe(tok.body)}'|\`${escapeRe(tok.body)}\`)`;
    } else if (tok.kind === 'tpl') {
      source += escapeRe(tok.body);
    } else if (tok.kind === 'word') {
      source += `(?<![\\w$])${escapeRe(tok.text)}(?![\\w$])`;
    } else {
      source += escapeRe(tok.text);
    }
  });
  return new RegExp(source, 'g');
}

function fill(template, match) {
  return template.replace(/\$(&|[A-Za-z_]\w*)/g, (whole, key) => {
    if (key === '&') return match[0];
    const value = match.groups?.[key];
    return value === undefined ? whole : value;
  });
}

function renderEdits(src, edits, name) {
  const sorted = [...edits].sort(
    (a, b) => a.start - b.start || (a.order ?? 0) - (b.order ?? 0) || a.end - b.end,
  );
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].start < sorted[i - 1].end) die(`overlapping edits in ${name}`);
  }
  let out = '';
  let at = 0;
  for (const edit of sorted) {
    out += src.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return out + src.slice(at);
}

function applyOutput(mod, out, mode) {
  if (out === null) console.log(`  already applied: ${mod.name}`);
  else if (mode === 'check') console.log(`  anchor ok: ${mod.name}`);
  else {
    fs.writeFileSync(mod.file, out);
    console.log(`  patched: ${mod.name}`);
  }
}

/** One module of a dist tree, with edits collected and applied together. */
export class PatchModule {
  constructor(file, marker) {
    this.file = file;
    this.name = path.basename(file);
    this.marker = marker;
    this.src = fs.readFileSync(file, 'utf8');
    this.applied = this.src.includes(marker);
    this.ast = parse(this.src, file);
    const decls = topLevelDeclarations(this.ast);
    this.functions = decls.functions;
    this.constants = decls.constants;
    this.classes = decls.classes;
    this.edits = [];
  }

  fn(name) {
    const node = this.functions.get(name);
    if (!node) die(`top-level function ${name} not found (or declared twice) in ${this.name}`);
    return { node, start: node.start, end: node.end, text: this.src.slice(node.start, node.end) };
  }

  constant(name) {
    const node = this.constants.get(name);
    if (!node) {
      die(`top-level constant/variable ${name} not found (or declared twice) in ${this.name}`);
    }
    return {
      node,
      start: node.start,
      end: node.end,
      text: this.src.slice(node.start, node.end),
      init: node.init,
      initStart: node.init ? node.init.start : null,
      initEnd: node.init ? node.init.end : null,
      initText: node.init ? this.src.slice(node.init.start, node.init.end) : null,
    };
  }

  cls(name) {
    const node = this.classes.get(name);
    if (!node) die(`top-level class ${name} not found (or declared twice) in ${this.name}`);
    return { node, start: node.start, end: node.end, text: this.src.slice(node.start, node.end) };
  }

  /** Fail unless the upstream text of `name` is one that was reviewed. */
  expectFingerprint(name, reviewed) {
    if (this.applied) return;
    const got = fingerprint(this.fn(name).text);
    if (!reviewed.includes(got)) {
      die(
        `${name} in ${this.name} has fingerprint ${got}, not a reviewed one (${reviewed.join(', ')}): ` +
          'upstream changed this function; review it and add the fingerprint',
      );
    }
  }

  _replaceInSpan(label, start, text, pattern, replacement) {
    const re = typeof pattern === 'string' ? anchor(pattern) : new RegExp(pattern.source, 'g');
    const hits = [...text.matchAll(re)];
    const shown = typeof pattern === 'string' ? pattern : pattern.source;
    if (hits.length === 0)
      die(`anchor not found in ${label} (${this.name}): ${shown.slice(0, 80)}`);
    if (hits.length > 1) {
      die(`anchor not unique (${hits.length}x) in ${label} (${this.name}): ${shown.slice(0, 80)}`);
    }
    const hit = hits[0];
    this.edits.push({
      start: start + hit.index,
      end: start + hit.index + hit[0].length,
      text: fill(replacement, hit),
    });
  }

  /** Replace exactly one match of `pattern` inside the named function. */
  replaceInFunction(name, pattern, replacement) {
    if (this.applied) return;
    const { start, text } = this.fn(name);
    this._replaceInSpan(name, start, text, pattern, replacement);
  }

  /** Replace exactly one match of `pattern` inside the named constant/variable initializer. */
  replaceInConstant(name, pattern, replacement) {
    if (this.applied) return;
    const c = this.constant(name);
    if (!c.init) die(`top-level constant/variable ${name} has no initializer in ${this.name}`);
    this._replaceInSpan(name, c.initStart, c.initText, pattern, replacement);
  }

  /** Replace exactly one match of `pattern` inside the named top-level class. */
  replaceInClass(name, pattern, replacement) {
    if (this.applied) return;
    const { start, text } = this.cls(name);
    this._replaceInSpan(name, start, text, pattern, replacement);
  }

  /**
   * Keep the upstream function under `<name>__axleUpstream` and put a wrapper
   * in its place. `build(upstreamName)` returns the wrapper's source, which
   * must declare a function called `name`. Callers and exports keep working
   * because they refer to the name.
   */
  wrapFunction(name, build) {
    if (this.applied) return;
    const { node, end } = this.fn(name);
    const upstream = `${name}__axleUpstream`;
    if (this.functions.has(upstream)) die(`${upstream} already exists in ${this.name}`);
    this.edits.push({ start: node.id.start, end: node.id.end, text: upstream });
    this.edits.push({ start: end, end, text: `\n${build(upstream)}\n` });
  }

  /** Replace the whole named function. Use with expectFingerprint. */
  replaceFunction(name, source) {
    if (this.applied) return;
    const { start, end } = this.fn(name);
    this.edits.push({ start, end, text: source });
  }

  /** Add a top-level declaration right after the named function. */
  insertAfterFunction(name, source) {
    if (this.applied) return;
    const { end } = this.fn(name);
    this.edits.push({ start: end, end, text: `\n${source}\n` });
  }

  /** Add an import line at the top of an ES module (after a hashbang). */
  addImport(line) {
    if (this.applied) return;
    if (this.file.endsWith('.cjs')) die(`${this.name} is CommonJS; addImport needs an ES module`);
    const at = this.src.startsWith('#!') ? this.src.indexOf('\n') + 1 : 0;
    this.edits.push({ start: at, end: at, text: `${line}\n`, order: -1 });
  }

  /** The name a module exports `local` under (`export { local as x }`). */
  exportAlias(local) {
    for (const node of this.ast.body) {
      if (node.type !== 'ExportNamedDeclaration') continue;
      if (node.declaration?.id?.name === local) return local;
      if (node.declaration?.type === 'VariableDeclaration') {
        for (const d of node.declaration.declarations) {
          if (d.id.type === 'Identifier' && d.id.name === local) return local;
        }
      }
      for (const spec of node.specifiers ?? []) {
        if (spec.local.name === local) return spec.exported.name ?? spec.exported.value;
      }
    }
    die(`${this.name} does not export ${local}`);
  }

  render() {
    return renderEdits(this.src, this.edits, this.name);
  }

  /** Render the edits and prove the result still parses. Writes nothing. */
  validate() {
    if (this.applied) return null;
    if (!this.edits.length) die(`no edits recorded for ${this.name}`);
    const out = this.render();
    if (!out.includes(this.marker)) die(`patched ${this.name} would not carry the marker`);
    parse(out, this.file);
    return out;
  }

  /** Validate, and in apply mode write. Mirrors replace_once's output lines. */
  commit(mode) {
    applyOutput(this, this.validate(), mode);
  }

  /** Source text of a top-level `const`/`let`/`var` `NAME = <init>` initializer. */
  constInit(name) {
    const c = this.constant(name);
    if (!c.init) die(`top-level constant/variable ${name} has no initializer in ${this.name}`);
    return c.initText;
  }
}

/** Validate every module first, then write: a miss leaves the tree untouched. */
export function commitAll(modules, mode) {
  const byFile = new Map();
  for (const mod of modules) {
    const key = fs.realpathSync(mod.file);
    let group = byFile.get(key);
    if (!group) {
      group = [];
      byFile.set(key, group);
    }
    if (group.includes(mod)) die(`duplicate PatchModule instance for ${mod.name}`);
    group.push(mod);
  }

  const plan = [];
  for (const group of byFile.values()) {
    const first = group[0];
    if (group.length === 1) {
      plan.push({ mod: first, out: first.validate() });
      continue;
    }
    for (const mod of group) {
      if (mod.src !== first.src) die(`conflicting source snapshots for ${first.name}`);
      mod.validate();
    }
    const unapplied = group.filter((mod) => !mod.applied);
    if (!unapplied.length) {
      plan.push({ mod: first, out: null });
      continue;
    }
    const combinedEdits = unapplied.flatMap((mod) => mod.edits);
    const out = renderEdits(first.src, combinedEdits, first.name);
    for (const mod of unapplied) {
      if (!out.includes(mod.marker)) die(`patched ${first.name} would not carry the marker`);
    }
    parse(out, first.file);
    plan.push({ mod: first, out });
  }

  for (const { mod, out } of plan) applyOutput(mod, out, mode);
}

const DECL_KINDS = {
  function: { label: 'top-level function', maps: (mod) => [mod.functions] },
  const: { label: 'top-level constant/variable', maps: (mod) => [mod.constants] },
  variable: { label: 'top-level constant/variable', maps: (mod) => [mod.constants] },
  class: { label: 'top-level class', maps: (mod) => [mod.classes] },
  any: {
    label: 'top-level declaration',
    maps: (mod) => [mod.functions, mod.constants, mod.classes],
  },
};

function prefilter(kind, declares) {
  const ident = new RegExp(`(?<![\\w$])${escapeRe(declares)}(?![\\w$])`);
  if (kind === 'function') {
    const fnRe = new RegExp(`(?<![\\w$])function\\*?\\s+${escapeRe(declares)}\\s*\\(`);
    return (src) => src.includes(declares) && fnRe.test(src);
  }
  if (kind === 'const' || kind === 'variable') {
    return (src) =>
      src.includes(declares) && /(?<![\w$])(?:const|let|var)(?![\w$])/.test(src) && ident.test(src);
  }
  if (kind === 'class') {
    return (src) =>
      src.includes(declares) && /(?<![\w$])class(?![\w$])/.test(src) && ident.test(src);
  }
  return (src) => src.includes(declares) && ident.test(src);
}

/**
 * Find the one module under `dist/<dir>` that declares the top-level symbol
 * `declares`. `kind` selects which declaration kind matches:
 *   - `'function'` (default): top-level `function` declaration
 *   - `'const'` or `'variable'`: top-level `const`/`let`/`var` declaration
 *   - `'class'`: top-level `class` declaration
 *   - `'any'`: any of the three above
 * `fileRe` narrows by file name when two modules declare the same name (a
 * facade and its runtime); it should name the stable part of the chunk name,
 * never the hash.
 */
export function findModule(dist, { dir = '.', declares, kind = 'function', fileRe, marker }) {
  const spec = DECL_KINDS[kind];
  if (!spec) die(`unknown declaration kind: ${kind}`);
  const base = path.join(dist, dir);
  if (!fs.existsSync(base)) die(`no directory ${dir} under ${dist}`);
  const matchesText = prefilter(kind, declares);
  const hits = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(mjs|js|cjs)$/.test(entry.name)) continue;
    if (fileRe && !fileRe.test(entry.name)) continue;
    const file = path.join(base, entry.name);
    const src = fs.readFileSync(file, 'utf8');
    if (!matchesText(src)) continue;
    const mod = new PatchModule(file, marker);
    let found = 0;
    for (const map of spec.maps(mod)) {
      if (!map.has(declares)) continue;
      if (map.get(declares) === null) {
        die(`${declares} is declared more than once in ${mod.name}`);
      }
      found += 1;
    }
    if (found > 1) die(`${declares} is declared more than once in ${mod.name}`);
    if (found === 1) hits.push(mod);
  }
  if (!hits.length) die(`no module under ${dir} declares ${spec.label} ${declares}`);
  if (hits.length > 1) {
    die(
      `${declares} is declared by ${hits.length} modules under ${dir}: ${hits.map((h) => h.name)}`,
    );
  }
  return hits[0];
}

/**
 * Parse a numeric literal expression (optionally signed with `+` or `-` and
 * surrounded by whitespace/comments) using acorn without executing any code.
 * Throws PatchError for any other syntax or expression.
 */
export function parseNumericLiteral(expr, label = 'expression') {
  let ast;
  try {
    ast = acorn.parse(`(${expr});`, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (err) {
    die(`${label} is not a numeric literal: ${err.message}`);
  }
  if (ast.body.length !== 1 || ast.body[0].type !== 'ExpressionStatement') {
    die(`${label} is not a numeric literal`);
  }
  const node = ast.body[0].expression;
  if (node.type === 'Literal' && typeof node.value === 'number') {
    return node.value;
  }
  if (
    node.type === 'UnaryExpression' &&
    (node.operator === '+' || node.operator === '-') &&
    node.argument.type === 'Literal' &&
    typeof node.argument.value === 'number'
  ) {
    return node.operator === '-' ? -node.argument.value : +node.argument.value;
  }
  die(`${label} is not a numeric literal`);
}
