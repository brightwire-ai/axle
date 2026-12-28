// VERIFY commands. A coding runner must not open a pull request when a VERIFY
// line is a command it did not run to exit 0, so the runner process — not the coder — runs
// each command VERIFY line, in order, after the coder exits and before any commit, push or
// pull request. `npm ci` runs only when its directory already has a lockfile. A non-zero
// exit, or a command that cannot be run, fails the job.
//
// This module holds the executing grammar. services/control-api/src/card-dispatch.js holds
// the dispatch-time mirror, so a card whose VERIFY names a command the runner cannot run is
// refused with 400 before any Job exists.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const VERIFY_COMMAND_TIMEOUT_MS = 600_000;

// First words that make a VERIFY line a command rather than a prose check a human reads.
// Detection is by first word only: a card's VERIFY prose embeds commands in backticks
// mid-sentence, and that prose must stay prose. The list is deliberately generous — a line
// that starts with any of these and is not the allowed grammar is refused (fail closed).
// Pure English sentence-starters (`test`, `date`, `open`) are left out.
const COMMAND_BINS = new Set([
  'cd',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'deno',
  'node',
  'git',
  'gh',
  'curl',
  'wget',
  'make',
  'cmake',
  'python',
  'python3',
  'pip',
  'pip3',
  'docker',
  'podman',
  'kubectl',
  'helm',
  'terraform',
  'sh',
  'bash',
  'zsh',
  'echo',
  'cat',
  'ls',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'touch',
  'sed',
  'awk',
  'grep',
  'find',
  'xargs',
  'go',
  'cargo',
  'rustc',
  'mvn',
  'gradle',
  'dotnet',
  'php',
  'composer',
  'ruby',
  'gem',
  'bundle',
  'java',
  'jq',
  'ssh',
  'scp',
  'rsync',
  'tar',
  'zip',
  'unzip',
  'tsc',
  'eslint',
  'prettier',
  'vitest',
  'jest',
  'pytest',
  'sudo',
  'apt',
  'brew',
  'export',
  'source',
  'env',
  'chmod',
  'head',
  'tail',
  'sort',
  'tee',
]);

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

function firstWord(raw) {
  return raw
    .replace(/^[\s`"']*/, '')
    .split(/\s+/)[0]
    .replace(/[`'".,;:]+$/, '')
    .toLowerCase();
}

const SAFE_PY_SCRIPT_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.py$/;
const SAFE_PY_MODULE_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;

function parsePythonVerifyStep(seg) {
  const tokens = seg.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  const bin = tokens[0];
  if (bin === 'pytest') {
    const args = tokens.slice(1);
    if (args.length > 1) return null;
    if (args.length === 1 && !safeRel(args[0])) return null;
    return { bin: 'python3', args: ['-m', 'pytest', ...args] };
  }
  if (bin !== 'python' && bin !== 'python3') return null;
  if (tokens.length === 2) {
    const script = tokens[1];
    if (SAFE_PY_SCRIPT_RE.test(script) && safeRel(script)) {
      return { bin: 'python3', args: [script] };
    }
    return null;
  }
  if (
    tokens.length >= 3 &&
    tokens[1] === '-m' &&
    (tokens[2] === 'unittest' || tokens[2] === 'pytest')
  ) {
    const mod = tokens[2];
    const target = tokens.slice(3);
    if (target.length > 1) return null;
    if (target.length === 1) {
      const t = target[0];
      const ok =
        mod === 'unittest'
          ? SAFE_PY_MODULE_RE.test(t) || (SAFE_PY_SCRIPT_RE.test(t) && safeRel(t)) || safeRel(t)
          : (SAFE_PY_SCRIPT_RE.test(t) && safeRel(t)) || safeRel(t);
      if (!ok) return null;
    }
    return { bin: 'python3', args: ['-m', mod, ...target] };
  }
  return null;
}

/**
 * One `## VERIFY` line.
 * - { kind: 'command', cwd, steps, requiresPython? } — an optional leading `cd <relative dir>`,
 *   then `npm ci`, `npm test`, `python[3] <script.py>`, `python[3] -m unittest [target]`, or
 *   `[python[3] -m] pytest [target]`, joined by `&&`. This is what the runner runs.
 * - { kind: 'text' } — prose a human checks; the runner does not run it.
 * - { kind: 'refuse', reason } — a command the runner cannot run; the job fails closed.
 */
export function parseVerifyCommand(line) {
  const raw = String(line ?? '').trim();
  if (!raw) return { kind: 'text' };
  if (!COMMAND_BINS.has(firstWord(raw))) return { kind: 'text' };
  const parts = raw.split('&&');
  if (parts.some((p) => !p.trim()))
    return { kind: 'refuse', reason: 'the command has an empty step around &&' };
  let cwd = '';
  const steps = [];
  let requiresPython = false;
  for (const seg of parts.map((p) => p.trim())) {
    if (/["'`]/.test(seg))
      return { kind: 'refuse', reason: 'a VERIFY command step is quoted; write it as plain argv' };
    if (/^cd\s+/i.test(seg)) {
      if (cwd) return { kind: 'refuse', reason: 'a VERIFY command takes at most one cd' };
      if (steps.length) return { kind: 'refuse', reason: 'cd must be the first step' };
      const dir = seg.slice(2).trim();
      if (!safeRel(dir))
        return {
          kind: 'refuse',
          reason: `cd ${dir} must be a relative directory inside the checkout`,
        };
      cwd = dir;
      continue;
    }
    if (seg === 'npm ci') {
      steps.push('ci');
      continue;
    }
    if (seg === 'npm test') {
      steps.push('test');
      continue;
    }
    const pyStep = parsePythonVerifyStep(seg);
    if (pyStep) {
      steps.push(pyStep);
      requiresPython = true;
      continue;
    }
    return {
      kind: 'refuse',
      reason: `VERIFY step "${seg}" is not one the runner runs; a VERIFY command is cd <dir> && npm ci && npm test (or python tests/verify.py, python -m unittest, pytest)`,
    };
  }
  if (!steps.length)
    return {
      kind: 'refuse',
      reason: 'a VERIFY command must run npm ci, npm test, or a Python test step',
    };
  return { kind: 'command', cwd, steps, ...(requiresPython ? { requiresPython: true } : {}) };
}

/** `npm ci` needs a lockfile that already exists in that directory. */
export function hasNpmLockfile(dir) {
  return (
    fs.existsSync(path.join(dir, 'package-lock.json')) ||
    fs.existsSync(path.join(dir, 'npm-shrinkwrap.json'))
  );
}

/**
 * The environment a VERIFY command runs in: the runner's own, without NODE_ENV. The runner
 * image sets NODE_ENV=production; with it, `npm ci` leaves devDependencies out and a test
 * runner such as vitest is missing (exit 127), and a test framework that is there runs in
 * production mode. CI runs these commands with NODE_ENV unset, so the runner does too. The
 * caller's object is not changed.
 */
export function verifyCommandEnv(env) {
  const out = { ...(env || {}) };
  delete out.NODE_ENV;
  return out;
}

/**
 * Run every command VERIFY line, in order, inside the checkout. Prose lines are skipped; a
 * line that is a command the runner cannot run fails immediately. `npm ci` is skipped (not
 * failed) when its directory has no lockfile, and installs devDependencies. Every command
 * runs with NODE_ENV unset (verifyCommandEnv). `spawnFn` is injectable so tests mock the
 * process and never touch the network.
 * @returns {{ ok: boolean, ran: string[], failures: [{ line: string, why: string }], outcomes: Array<'pass' | 'fail' | 'not-run'> }}
 */
export function runVerifyCommands(
  repoDir,
  lines,
  {
    spawnFn = spawnSync,
    env = process.env,
    log = () => {},
    timeoutMs = VERIFY_COMMAND_TIMEOUT_MS,
  } = {},
) {
  const inputLines = Array.isArray(lines) ? lines : [];
  const outcomes = Array(inputLines.length).fill('not-run');
  const ran = [];
  const childEnv = verifyCommandEnv(env);
  for (let i = 0; i < inputLines.length; i += 1) {
    const line = inputLines[i];
    const plan = parseVerifyCommand(line);
    if (plan.kind === 'text') continue;
    if (plan.kind === 'refuse') {
      outcomes[i] = 'fail';
      return { ok: false, ran, failures: [{ line: String(line), why: plan.reason }], outcomes };
    }
    const cwd = path.resolve(repoDir, plan.cwd || '.');
    for (const step of plan.steps) {
      let bin;
      let args;
      let label;
      let stepEnv = childEnv;
      if (typeof step === 'object' && step !== null && step.bin === 'python3') {
        bin = 'python3';
        args = step.args;
        label = `python3 ${args.join(' ')}`;
        stepEnv = { ...childEnv, PYTHONDONTWRITEBYTECODE: '1' };
      } else {
        if (step === 'ci' && !hasNpmLockfile(cwd)) {
          log(`verify: npm ci skipped in ${plan.cwd || '.'}: no lockfile`);
          continue;
        }
        bin = 'npm';
        args = step === 'ci' ? ['ci', '--include=dev'] : [step];
        label = `npm ${step}`;
      }
      log(`verify: ${label}${plan.cwd ? ` in ${plan.cwd}` : ''}`);
      const r = spawnFn(bin, args, {
        cwd,
        env: stepEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
      });
      if (r.error) {
        outcomes[i] = 'fail';
        return {
          ok: false,
          ran,
          failures: [
            {
              line: String(line),
              why: `${label} could not be run (${r.error.code || r.error.message})`,
            },
          ],
          outcomes,
        };
      }
      if (r.status !== 0) {
        outcomes[i] = 'fail';
        return {
          ok: false,
          ran,
          failures: [{ line: String(line), why: `${label} exited ${r.status}` }],
          outcomes,
        };
      }
    }
    ran.push(String(line));
    outcomes[i] = 'pass';
  }
  return { ok: true, ran, failures: [], outcomes };
}
