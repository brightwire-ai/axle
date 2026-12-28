// Command policy for the coder CLI inside an llm runner job.
//
// Claude Code is started with --permission-mode acceptEdits. In a non-interactive
// `claude -p` run, a Bash command that is not read-only and not pre-approved is
// refused. That refusal dropped `git fetch` of another branch of the same repo
// and `node --test`. This module is the allow/deny decision a PreToolUse hook
// returns. Everything it does not explicitly allow stays on the previous path
// (read-only commands run, everything else still prompts and is refused).
//
// git push, git commit, and gh stay refused, including a push of this job's own
// branch: the runner process commits and pushes that branch after the coder exits.
// A fetch is allowed only when the remote is `origin` (the checkout's remote).
// The git proxy (coder-git.mjs) checks that origin is still this claim's repository
// and is the only place the GitHub token is attached.
// Package scripts named test or lint (including test:* and lint:*) are allowed only
// when they were already in package.json at discovery. The script body and its
// pre/post hooks are frozen, so the coder cannot rewrite lint into another command.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const REF_RE =
  /^(?:refs\/heads\/)?(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!.*:)(?!.*[*?[])[A-Za-z0-9._/-]+$/;
const FETCH_BOOL = new Set([
  '--no-tags',
  '--tags',
  '-q',
  '--quiet',
  '-v',
  '--verbose',
  '--dry-run',
  '--no-recurse-submodules',
]);
const NODE_BOOL = new Set([
  '--test',
  '--test-force-exit',
  '--test-only',
  '--test-coverage',
  '--experimental-test-coverage',
  '--experimental-strip-types',
  '--experimental-transform-types',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
]);
const NODE_VALUE = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-timeout',
  '--test-concurrency',
  '--test-coverage-exclude',
  '--test-coverage-include',
  '--test-shard',
  '--test-isolation',
  '--test-reporter',
  '--test-reporter-destination',
]);
const REPORTERS = new Set(['spec', 'tap', 'dot', 'junit', 'lcov']);
const LOCAL_GIT = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'add',
  'restore',
  'checkout',
  'switch',
  'branch',
  'stash',
  'commit',
  'merge',
  'rebase',
  'reset',
  'clean',
  'mv',
  'rm',
  'ls-files',
  'blame',
  'grep',
  'describe',
  'shortlog',
  'tag',
  'reflog',
  'apply',
  'cherry-pick',
  'revert',
  'format-patch',
  'range-diff',
  'archive',
  'version',
  'help',
  'var',
]);

function base(bin) {
  const name = String(bin || '')
    .split('/')
    .pop();
  return name === 'git' || name.endsWith('.exe') ? name.replace(/\.exe$/, '') : name;
}

function safeRel(p) {
  if (
    typeof p !== 'string' ||
    p.length === 0 ||
    p.startsWith('/') ||
    p.startsWith('~') ||
    /^[A-Za-z]:/.test(p)
  )
    return false;
  if (p.includes('\\') || p.includes('\0')) return false;
  const parts = p.split('/');
  return parts.length > 0 && parts.every((seg) => seg.length > 0 && seg !== '..' && seg !== '.');
}

/**
 * Test commands that already exist in the checkout, frozen before the coder runs.
 * A script the coder adds to package.json is not on this list.
 * Each entry is { manager: 'npm'|'pnpm'|'yarn'|'make', cwd: '' | relative dir, script }.
 */
export function discoverTestCommands(repoDir) {
  const out = [];
  const seen = new Set();
  const add = (entry) => {
    const key = `${entry.manager}\0${entry.cwd}\0${entry.script}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(entry);
  };
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.isSymbolicLink()) continue;
      const child = path.join(dir, ent.name);
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(child, childRel);
      else if (ent.name === 'package.json') addPackage(dir, rel, add);
      else if (ent.name === 'Makefile' || ent.name === 'makefile') addMake(dir, rel, add);
    }
  };
  walk(repoDir, '');
  return out;
}

/** Test and lint scripts the coder may run. Anything else stays off this list. */
export function isCheckScript(name) {
  return (
    name === 'test' ||
    name === 'lint' ||
    name.startsWith('test:') ||
    name.startsWith('test-') ||
    name.startsWith('lint:') ||
    name.startsWith('lint-')
  );
}

function addPackage(dir, rel, add) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return;
  }
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const names = Object.keys(scripts).filter((n) => isCheckScript(n));
  if (!names.length) return;
  const manager = fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : fs.existsSync(path.join(dir, 'yarn.lock'))
      ? 'yarn'
      : 'npm';
  for (const script of names) {
    add({
      manager,
      cwd: rel,
      script,
      body: String(scripts[script]),
      // npm/pnpm/yarn run `pre<script>` and `post<script>` around the script.
      // Freeze those too, including their absence, so a script added mid-run cannot ride along.
      hooks: Object.fromEntries(
        ['pre', 'post'].map((p) => {
          const name = `${p}${script}`;
          return [name, scripts[name] == null ? null : String(scripts[name])];
        }),
      ),
    });
  }
}

function addMake(dir, rel, add) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'Makefile'), 'utf8');
  } catch {
    try {
      text = fs.readFileSync(path.join(dir, 'makefile'), 'utf8');
    } catch {
      return;
    }
  }
  if (/^test\s*:/m.test(text)) {
    add({
      manager: 'make',
      cwd: rel,
      script: 'test',
      sha256: crypto.createHash('sha256').update(text).digest('hex'),
    });
  }
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * Claude Code user settings for CLAUDE_CONFIG_DIR. The hook is the only allow.
 * When `model` and `behavesAs` are set, a modelPicker row maps a LiteLLM alias to a
 * catalog id. Claude Code 2.1.278 keeps the alias as the API model id.
 */
export function coderSettings({ hookScript, policyFile, model, behavesAs } = {}) {
  const settings = {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: `${shQuote(process.execPath)} ${shQuote(hookScript)} ${shQuote(policyFile)}`,
            },
          ],
        },
      ],
    },
  };
  if (model && behavesAs) {
    settings.model = model;
    settings.modelPicker = {
      options: [
        {
          model,
          behavesAs,
          description:
            'LiteLLM alias. Client handling follows the catalog id. The API request still names this alias.',
        },
      ],
    };
  }
  return settings;
}

export function testCommandLines(tests, { limit = 12 } = {}) {
  const lines = (Array.isArray(tests) ? tests : []).slice(0, limit).map((t) => {
    const run =
      t.manager === 'make'
        ? 'make test'
        : t.script === 'test'
          ? `${t.manager} test`
          : `${t.manager} run ${t.script}`;
    return t.cwd ? `cd ${t.cwd} && ${run}` : run;
  });
  const more =
    Array.isArray(tests) && tests.length > limit
      ? [`and ${tests.length - limit} more test scripts already declared in this checkout`]
      : [];
  return [...lines, ...more];
}

/**
 * Decide one Bash tool call.
 * policy.tests is the frozen discoverTestCommands list. policy.repo is owner/name.
 * Returns { decision: 'allow'|'deny'|'passthrough', reason }.
 */
export function classifyCoderBash(command, policy = {}) {
  const parsed = splitShell(String(command ?? ''));
  const tests = Array.isArray(policy.tests) ? policy.tests : [];
  if (parsed.unparseable || parsed.expansion || parsed.redirect) {
    if (mentionsGatedCommand(parsed.raw)) {
      return {
        decision: 'deny',
        reason:
          'refusing a fetch, push, or test command that is not a plain argv (substitution, redirect, or an unclosed quote)',
      };
    }
    return { decision: 'passthrough', reason: '' };
  }
  if (parsed.parts.length === 2) {
    const cd = classifySegment(parsed.parts[0], tests);
    if (cd.decision === 'cd') {
      const second = classifySegment(parsed.parts[1], tests, { cwd: cd.path });
      if (second.decision === 'deny') return { decision: 'deny', reason: second.reason };
      if (second.decision === 'allow' && second.cwd === cd.path) {
        return { decision: 'allow', reason: second.reason, checks: checksOf(second) };
      }
      if (second.decision === 'allow')
        return { decision: 'deny', reason: 'the test directory and the cd target disagree' };
      return { decision: 'passthrough', reason: '' };
    }
  }
  const parts = parsed.parts.map((part) => classifySegment(part, tests));
  const denied = parts.find((p) => p.decision === 'deny');
  if (denied) return { decision: 'deny', reason: denied.reason };
  if (parts.length > 0 && parts.every((p) => p.decision === 'allow')) {
    return {
      decision: 'allow',
      reason: parts.map((p) => p.reason).join('; '),
      checks: parts.flatMap(checksOf),
    };
  }
  return { decision: 'passthrough', reason: '' };
}

function checksOf(part) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  return part && part.check ? [part.check] : [];
}

function mentionsGatedCommand(raw) {
  return /\bgit\b|\bgh\b|\bnpm\b|\bpnpm\b|\byarn\b|\bmake\b|\bnode\b/.test(raw);
}

function splitShell(raw) {
  const parts = [];
  let cur = '';
  let quote = null;
  let expansion = false;
  let redirect = false;
  const flush = () => {
    parts.push(cur);
    cur = '';
  };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      cur += c;
      if (c === quote && raw[i - 1] !== '\\') quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '`') {
      expansion = true;
      cur += c;
      continue;
    }
    if (c === '$' && (raw[i + 1] === '(' || raw[i + 1] === '{')) expansion = true;
    if (c === '<' || c === '>') {
      const fd = c === '>' && raw[i + 1] === '&';
      const devnull =
        raw.slice(i + 1).match(/^&?[12]?/) &&
        /^\s*\/dev\/null(?=\s|$)/.test(raw.slice(i + 1).replace(/^&/, ''));
      if (!(fd || devnull || (c === '>' && raw[i + 1] === '&'))) redirect = true;
      cur += c;
      continue;
    }
    if (c === '\n' || c === ';') {
      flush();
      continue;
    }
    if ((c === '&' && raw[i + 1] === '&') || (c === '|' && raw[i + 1] === '|')) {
      flush();
      i += 1;
      continue;
    }
    if (c === '|' || c === '&') {
      flush();
      continue;
    }
    cur += c;
  }
  if (quote) return { raw, parts: [], expansion: true, redirect, unparseable: true };
  flush();
  return {
    raw,
    parts: parts.map((p) => p.trim()).filter((p) => p.length > 0),
    expansion,
    redirect,
    unparseable: false,
  };
}

function tokenize(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '\\' && i + 1 < segment.length) {
      cur += segment[++i];
      continue;
    }
    if (/\s/.test(c)) {
      if (cur) tokens.push(cur);
      cur = '';
      continue;
    }
    if (c === '$' || c === '`') return null;
    cur += c;
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

function stripWrappers(tokens) {
  const out = [...tokens];
  for (let n = 0; n < 4 && out.length; n++) {
    const b = base(out[0]);
    if (b === 'command' || b === 'builtin' || b === 'time') {
      out.shift();
      continue;
    }
    if (b === 'timeout' && /^\d+$/.test(out[1] || '')) {
      out.splice(0, 2);
      continue;
    }
    if (b === 'nice' && out[1] === '-n' && /^-?\d+$/.test(out[2] || '')) {
      out.splice(0, 3);
      continue;
    }
    if (b === 'nice') {
      out.shift();
      continue;
    }
    break;
  }
  return out;
}

function classifySegment(segment, tests, { cwd } = {}) {
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(segment)) {
    return { decision: 'passthrough', reason: '' };
  }
  const tokens = tokenize(segment);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!tokens || !tokens.length) return { decision: 'passthrough', reason: '' };
  const argv = stripWrappers(tokens);
  if (!argv.length) return { decision: 'passthrough', reason: '' };
  const bin = base(argv[0]);
  if (bin === 'cd') return classifyCd(argv);
  if (bin === 'git') return classifyGitArgs(argv.slice(1), { from: 'hook' });
  if (bin === 'gh')
    return { decision: 'deny', reason: 'gh is refused; the runner opens the pull request' };
  if (bin === 'node') return classifyNode(argv.slice(1));
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'make')
    return classifyPm(bin, argv.slice(1), tests, cwd || '');
  return { decision: 'passthrough', reason: '' };
}

function classifyCd(argv) {
  if (argv.length !== 2) return { decision: 'passthrough', reason: '' };
  if (!safeRel(argv[1]))
    return { decision: 'deny', reason: 'cd must be a relative directory inside the checkout' };
  return { decision: 'cd', path: argv[1], reason: '' };
}

function classifyNode(args) {
  if (args[0] !== '--test' && !args.includes('--test')) {
    return { decision: 'passthrough', reason: '' };
  }
  // `node --test` must be the test runner, not `node -e` with a later --test, and not a custom loader.
  if (args[0] !== '--test')
    return {
      decision: 'deny',
      reason: 'node --test must be the first flag; other node invocations stay refused',
    };
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (NODE_BOOL.has(a)) continue;
    if (a === '--') {
      for (const p of args.slice(i + 1))
        if (!safeRel(p))
          return { decision: 'deny', reason: `node --test path ${p} escapes the checkout` };
      break;
    }
    const eq = a.indexOf('=');
    const flag = eq === -1 ? a : a.slice(0, eq);
    const inline = eq === -1 ? null : a.slice(eq + 1);
    if (a.startsWith('-')) {
      if (!NODE_VALUE.has(flag))
        return {
          decision: 'deny',
          reason: `node flag ${flag} is refused; node --test stays the test runner only`,
        };
      const value = inline == null ? args[++i] : inline;
      if (value == null) return { decision: 'deny', reason: `node flag ${flag} needs a value` };
      if (!nodeFlagValueOk(flag, value))
        return { decision: 'deny', reason: `node flag ${flag} value ${value} is refused` };
      continue;
    }
    if (!safeRel(a))
      return { decision: 'deny', reason: `node --test path ${a} escapes the checkout` };
  }
  return { decision: 'allow', reason: 'node --test', cwd: '' };
}

function nodeFlagValueOk(flag, value) {
  if (flag === '--test-reporter') return REPORTERS.has(value);
  if (flag === '--test-timeout' || flag === '--test-concurrency') return /^\d+$/.test(value);
  if (flag === '--test-isolation') return value === 'none' || value === 'process';
  if (
    flag === '--test-reporter-destination' ||
    flag === '--test-coverage-exclude' ||
    flag === '--test-coverage-include'
  )
    return safeRel(value) || (!value.startsWith('/') && !value.includes('..'));
  if (flag === '--test-name-pattern' || flag === '--test-skip-pattern' || flag === '--test-shard')
    return !value.includes('\0') && value.length < 400;
  return false;
}

function classifyPm(manager, args, tests, impliedCwd = '') {
  const parsed = parsePm(manager, args);
  if (!parsed) return { decision: 'passthrough', reason: '' };
  if (parsed.error) return { decision: 'deny', reason: parsed.error };
  const cwd = parsed.cwd || impliedCwd;
  const hit = tests.find(
    (t) => t.manager === manager && t.cwd === cwd && t.script === parsed.script,
  );
  if (!hit) {
    // An npm/pnpm/yarn script that is not on the frozen list stays on the
    // previous path (Claude still refuses it). `make test` in a directory
    // with no declared test target is an explicit miss, so refuse it.
    if (manager !== 'make') return { decision: 'passthrough', reason: '' };
    const where = cwd || 'the repository root';
    return { decision: 'deny', reason: `no make test target is declared in ${where}` };
  }
  const where = hit.cwd || '.';
  return {
    decision: 'allow',
    reason: `${manager} ${hit.script} in ${where}`,
    cwd: hit.cwd,
    check: {
      manager,
      cwd: hit.cwd,
      script: hit.script,
      body: hit.body,
      hooks: hit.hooks,
      sha256: hit.sha256,
    },
  };
}

/**
 * Re-read the frozen test script (and its pre/post hooks, or the Makefile) and
 * refuse the allow if the coder edited it after discovery. `root` is the checkout.
 */
export function verifyTestChecks(checks, root = process.cwd()) {
  if (!Array.isArray(checks) || checks.length === 0) return true;
  for (const c of checks) {
    const dir = path.resolve(root, c.cwd || '');
    if (c.manager === 'make') {
      if (typeof c.sha256 !== 'string' || !c.sha256) return false;
      const file = fs.existsSync(path.join(dir, 'Makefile'))
        ? path.join(dir, 'Makefile')
        : path.join(dir, 'makefile');
      let text;
      try {
        text = fs.readFileSync(file);
      } catch {
        return false;
      }
      if (crypto.createHash('sha256').update(text).digest('hex') !== c.sha256) return false;
      continue;
    }
    if (typeof c.body !== 'string' || !c.hooks || typeof c.hooks !== 'object') return false;
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch {
      return false;
    }
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    if (String(scripts[c.script] ?? '') !== c.body || scripts[c.script] == null) return false;
    for (const [name, body] of Object.entries(c.hooks)) {
      const cur = scripts[name] == null ? null : String(scripts[name]);
      if (cur !== body) return false;
    }
  }
  return true;
}

function parsePm(manager, args) {
  let i = 0;
  let cwd = '';
  const takeValue = (flag) => {
    if (args[i].startsWith(`${flag}=`)) return args[i++].slice(flag.length + 1);
    i += 1;
    return args[i++];
  };
  if (manager === 'npm' && (args[0] === '--prefix' || (args[0] || '').startsWith('--prefix='))) {
    const dir = takeValue('--prefix');
    if (!safeRel(dir))
      return { error: 'npm --prefix must be a relative directory inside the checkout' };
    cwd = dir;
  } else if (manager === 'pnpm' && (args[0] === '--dir' || (args[0] || '').startsWith('--dir='))) {
    const dir = takeValue('--dir');
    if (!safeRel(dir))
      return { error: 'pnpm --dir must be a relative directory inside the checkout' };
    cwd = dir;
  } else if (manager === 'yarn' && (args[0] === '--cwd' || (args[0] || '').startsWith('--cwd='))) {
    const dir = takeValue('--cwd');
    if (!safeRel(dir))
      return { error: 'yarn --cwd must be a relative directory inside the checkout' };
    cwd = dir;
  } else if (manager === 'make' && args[0] === '-C') {
    const dir = args[1];
    if (!safeRel(dir)) return { error: 'make -C must be a relative directory inside the checkout' };
    cwd = dir;
    i = 2;
  }
  if (manager === 'make') {
    if (args[i] !== 'test' || i !== args.length - 1)
      return args.includes('test') ? { error: 'make test takes no other targets or flags' } : null;
    return { cwd, script: 'test' };
  }
  let script = null;
  if (args[i] === 'test' || args[i] === 'lint') {
    script = args[i];
    i += 1;
  } else if (args[i] === 'run' && isCheckScript(args[i + 1] || '')) {
    script = args[i + 1];
    i += 2;
  } else if (args.some((a) => isCheckScript(a))) {
    return { error: `${manager} check script flags other than the declared script are refused` };
  } else return null;
  if (i < args.length) {
    if (args[i] !== '--')
      return {
        error: `${manager} ${script} does not take flags before the script's own arguments`,
      };
    for (const extra of args.slice(i + 1)) {
      if (extra.includes('\0') || extra.startsWith('/') || extra.split('/').includes('..'))
        return { error: 'test arguments must stay inside the checkout' };
    }
  }
  return { cwd, script };
}

/**
 * Classify git argv after the `git` binary. `from: 'hook'` denies push/commit/remote
 * and allows a same-repo fetch. The proxy calls the same function and only attaches
 * the GitHub token when decision is allow and auth is true.
 */
export function classifyGitArgs(args, { from = 'proxy' } = {}) {
  if (!Array.isArray(args) || args.length === 0)
    return { decision: 'passthrough', reason: '', auth: false };
  let i = 0;
  if (args[i] === '--') i += 1;
  // biome-ignore lint/correctness/noUnreachable: branch is existing control flow
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (
      a === '-c' ||
      a.startsWith('-c') ||
      a === '-C' ||
      a.startsWith('--git-dir') ||
      a.startsWith('--work-tree') ||
      a.startsWith('--namespace') ||
      a.startsWith('--config-env') ||
      a === '--exec-path' ||
      a.startsWith('--super-prefix')
    ) {
      return { decision: 'deny', reason: 'git -c, -C, and --git-dir are refused', auth: false };
    }
    if (a.startsWith('-'))
      return {
        decision: 'deny',
        reason: 'git flags before the subcommand are refused',
        auth: false,
      };
    return classifyGitSub(a, args.slice(i + 1), from);
  }
  return { decision: 'passthrough', reason: '', auth: false };
}

function classifyGitSub(sub, args, from) {
  if (sub === 'push')
    return {
      decision: 'deny',
      reason: "git push is refused, including this job's own branch; the runner pushes that branch",
      auth: false,
    };
  if (sub === 'commit')
    return { decision: 'deny', reason: 'git commit is refused; the runner commits', auth: false };
  if (
    sub === 'pull' ||
    sub === 'clone' ||
    sub === 'remote' ||
    sub === 'submodule' ||
    sub === 'config' ||
    sub === 'credential'
  ) {
    return { decision: 'deny', reason: `git ${sub} is refused`, auth: false };
  }
  if (sub === 'fetch') return classifyFetch(args);
  if (from === 'proxy' && !LOCAL_GIT.has(sub))
    return { decision: 'deny', reason: `git ${sub} is refused`, auth: false };
  return { decision: 'passthrough', reason: '', auth: false };
}

function classifyFetch(args) {
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (FETCH_BOOL.has(a)) continue;
    if (a.startsWith('--depth=')) {
      if (!/^\d+$/.test(a.slice('--depth='.length)))
        return { decision: 'deny', reason: 'git fetch --depth must be an integer', auth: false };
      continue;
    }
    if (a === '--depth') {
      const n = args[++i];
      if (!/^\d+$/.test(n || ''))
        return { decision: 'deny', reason: 'git fetch --depth must be an integer', auth: false };
      continue;
    }
    if (a.startsWith('-'))
      return { decision: 'deny', reason: `git fetch flag ${a} is refused`, auth: false };
    positionals.push(a);
  }
  if (positionals.length > 2)
    return {
      decision: 'deny',
      reason: 'git fetch takes origin and at most one branch',
      auth: false,
    };
  const [remote, ref] = positionals;
  if (remote && remote !== 'origin')
    return {
      decision: 'deny',
      reason: `git fetch of ${remote} is refused; only origin, this repository`,
      auth: false,
    };
  if (ref && !REF_RE.test(ref))
    return { decision: 'deny', reason: `git fetch ref ${ref} is refused`, auth: false };
  const what = remote ? `origin${ref ? ` ${ref}` : ''}` : 'origin';
  return { decision: 'allow', reason: `fetch ${what}`, auth: true, cwd: '' };
}

export function expectedOrigins(repo) {
  return [`https://github.com/${repo}.git`, `https://github.com/${repo}`];
}
