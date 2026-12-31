// `llm` task kind (plan C62): pure helpers around the coder CLI run. No network here; the CLI itself
// talks to LiteLLM with the per-run key from the claim (`claim.llm`), and git is driven by runner.mjs.
// Everything is unit-tested in test/llm.test.mjs.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPLETION_MARKER } from './coder-loop.mjs';
import { coderSettings, discoverTestCommands, testCommandLines } from './coder-policy.mjs';
import { GATEWAY_CODING_MODEL, isCodingAlias, LOCAL_CODING_MARKER } from './coding-turn.mjs';
import { destructiveReplacement, redact, SHRINK_DEFAULTS, tailText } from './lib.mjs';
import { installDirs } from './prepare-deps.mjs';
import { parseVerifyCommand } from './verify-commands.mjs';

// ---------------------------------------------------------------- globs (same tiny dialect as the Control API's globs.js)
const globCache = new Map();
export function globToRegExp(glob) {
  const hit = globCache.get(glob);
  if (hit) return hit;
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') {
      re += '[^/]*';
    } else {
      re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  const out = new RegExp(`^${re}$`);
  globCache.set(glob, out);
  return out;
}
export const matchesGlob = (file, glob) => globToRegExp(glob).test(file);

/**
 * Every changed file must match one of `policy` (when non-null) and one of `owns` (when non-empty).
 * Returns { ok, outside: [files that fail either] }.
 */
export function checkChangedPaths(files, { policy = null, owns = [] } = {}) {
  const outside = [];
  for (const f of Array.isArray(files) ? files : []) {
    const inPolicy = !Array.isArray(policy) || policy.some((g) => matchesGlob(f, g));
    const inOwns = !Array.isArray(owns) || owns.length === 0 || owns.some((g) => matchesGlob(f, g));
    if (!inPolicy || !inOwns) outside.push(f);
  }
  return { ok: outside.length === 0, outside };
}

/**
 * Same rule as `checkChangedPaths`, split into files the commit may keep and files it must drop.
 * Out-of-scope files are not a reason to throw away the in-scope ones.
 */
export function splitChangedPaths(files, { policy = null, owns = [] } = {}) {
  const check = checkChangedPaths(files, { policy, owns });
  const dropped = new Set(check.outside);
  const inside = [];
  for (const f of Array.isArray(files) ? files : []) {
    if (!dropped.has(f)) inside.push(f);
  }
  return { ok: check.ok, inside, outside: check.outside };
}

/**
 * Put `files` back to HEAD (tracked) or delete them (untracked). Every other change stays.
 * A path that escapes the checkout is skipped.
 */
export function revertPaths(repoDir, files) {
  const root = path.resolve(repoDir);
  const unique = [];
  for (const f of Array.isArray(files) ? files : []) {
    if (
      typeof f !== 'string' ||
      !f ||
      f.includes('\0') ||
      f.startsWith('/') ||
      f.split('/').includes('..')
    )
      continue;
    const abs = path.resolve(root, f);
    if (abs !== root && !abs.startsWith(root + path.sep)) continue;
    if (!unique.includes(f)) unique.push(f);
  }
  if (!unique.length) return { reverted: [] };
  const tracked = [];
  const untracked = [];
  for (const f of unique) {
    let known = '';
    try {
      known = gitLocal(repoDir, ['ls-files', '--', f]);
    } catch {
      known = '';
    }
    if (known.trim()) tracked.push(f);
    else untracked.push(f);
  }
  if (tracked.length) gitLocal(repoDir, ['checkout', 'HEAD', '--', ...tracked]);
  for (const f of untracked) {
    try {
      fs.rmSync(path.resolve(root, f), { force: true });
    } catch {
      /* best effort */
    }
  }
  return { reverted: unique };
}

/**
 * What the runner does after the coder stops.
 * `partial` means commit and open a draft, then report failure so a later dispatch can resume.
 * A clean timeout with no checkpoint is `fail`. A clean exit 0 with a checkpoint already pushed is `succeed`.
 */
export function llmFinish({
  timedOut = false,
  status = 0,
  keepCount = 0,
  checkpoint = false,
} = {}) {
  const partial = Boolean(timedOut) || Number(status) !== 0;
  const kept = Number(keepCount) > 0;
  const saved = Boolean(checkpoint);
  if (!partial && !kept && !saved) return { action: 'fail', reason: 'no-changes' };
  if (!partial) return { action: 'succeed' };
  if (!kept && !saved) return { action: 'fail', reason: timedOut ? 'timeout' : 'exit' };
  return { action: 'partial', reason: timedOut ? 'timeout' : 'exit' };
}

/** How often a live coder run pushes in-scope work. `RUNNER_CHECKPOINT_SECONDS` is 30..900; anything else is 180. */
export const CHECKPOINT_DEFAULT_SECONDS = 180;
export function checkpointIntervalMs(env = process.env) {
  const raw = env?.RUNNER_CHECKPOINT_SECONDS;
  if (raw == null || String(raw).trim() === '') return CHECKPOINT_DEFAULT_SECONDS * 1000;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 30 || n > 900) return CHECKPOINT_DEFAULT_SECONDS * 1000;
  return n * 1000;
}

/**
 * Destructive-write guard for the coder's diff: every changed file that exists at HEAD and still exists
 * in the checkout is compared with its HEAD content (lib.mjs destructiveReplacement). `allowShrink` is the task's
 * opt-out: `true` for every file or a list of globs. Deletions are not whole-file writes and are not checked here.
 * Returns { ok, violations: [{ file, why }] }.
 */
export function checkShrunkFiles(
  repoDir,
  files,
  { allowShrink = false, policy = SHRINK_DEFAULTS } = {},
) {
  const violations = [];
  if (allowShrink === true) return { ok: true, violations };
  const allow = Array.isArray(allowShrink) ? allowShrink : [];
  for (const f of Array.isArray(files) ? files : []) {
    if (allow.some((g) => matchesGlob(f, g))) continue;
    const abs = path.join(repoDir, f);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    } // deleted
    if (!st.isFile()) continue;
    const head = spawnSync('git', ['show', `HEAD:${f}`], {
      cwd: repoDir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 64 * 1024 * 1024,
    });
    if (head.status !== 0) continue; // new file
    const why = destructiveReplacement(head.stdout, fs.readFileSync(abs), policy);
    if (why) violations.push({ file: f, why });
  }
  return { ok: violations.length === 0, violations };
}

// ---------------------------------------------------------------- environment for the coder CLI
const STRIP_ENV =
  /^(RUNNER_BOOTSTRAP_TOKEN|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|AXLE_CONTROL_API_URL|RUNNER_JOB_ID|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|OPENAI_BASE_URL|ANTHROPIC_BASE_URL|ANTHROPIC_DEFAULT_[A-Z]+_MODEL|GOOGLE_API_KEY|GEMINI_API_KEY|AWS_[A-Z_]+|GOOGLE_APPLICATION_CREDENTIALS|CLOUDSDK_[A-Z_]+|KUBECONFIG)$/;

// Claude Code 2.1.278 (Dockerfile ARG CODER_NPM_PACKAGE) catalogs this id. Dated form in that
// build: claude-sonnet-4-5-20250929. Hub aliases are not in the catalog. A modelPicker row's
// behavesAs applies this id's client handling (prompt profile, tools) and does not change the
// model id on the API request. The per-run LiteLLM key is minted with models: [alias], so the
// request must keep naming the alias.
export const CLAUDE_KNOWN_MODEL_ID = 'claude-sonnet-4-5';

// runners.llm.model values that are LiteLLM aliases, not Claude Code model ids. `default`
// and `coder` are mapped for both harnesses. `coding` and `litellm/coding` are not sent
// to LiteLLM: the runner calls the hub gateway coding turn instead (coding-turn.mjs).
// `litellm/` is the OpenClaw spelling of the other aliases. The rest are the role
// aliases in fleet llm/models.yaml. A claude-* id is not listed and is passed through
// unchanged. A name in none of those sets gets no modelPicker row, and Claude Code rejects it.
export const HUB_MODEL_ALIASES = Object.freeze([
  'default',
  'litellm/default',
  'coder',
  'litellm/coder',
  'coding',
  'litellm/coding',
  'leaf',
  'planner',
  'reviewer',
  'judge',
  'compactor',
  'oss-max',
  'simple',
  'medium',
  'complex',
  'auto',
  'auto-complexity',
]);
const HUB_MODEL_ALIAS_SET = new Set(HUB_MODEL_ALIASES);

/** `{ wire, behavesAs }` when `model` is a hub alias, else null. `wire` is the claim string. */
export function claudeModelMapping(model) {
  const wire = String(model || '').trim();
  if (!wire || !HUB_MODEL_ALIAS_SET.has(wire.toLowerCase())) return null;
  return { wire, behavesAs: CLAUDE_KNOWN_MODEL_ID };
}

// Engines the runner can spawn. `openclaw` is the default because the default public image ships OpenClaw only.
export const CODER_ENGINES = ['claude', 'openclaw'];

// Runner 26eaf6a7 (2026-10-26) died with "Reached max turns (120)" while
// timeoutSeconds was still 3600. That 120 is the fleet coderCommand (raised from this image's
// old 40 on 2026-10-18). Cheap-tier turns are often a few seconds, so 120 ends the job in
// minutes. The budget is one turn per two seconds of the job timeout, floor 120 (a short job
// keeps the old fleet cap), ceiling 4000. A 3600s job gets 1800 turns, so the wall clock is
// what stops it. RUNNER_MAX_TURNS overrides the formula. prepareCoder writes the number over
// any --max-turns already in the claude argv, so a stale 120 cannot undercut a long job.
export const CODER_MAX_TURNS_FLOOR = 120;
export const CODER_MAX_TURNS_CAP = 4000;
export const CODER_MAX_TURNS_SECONDS_PER_TURN = 2;
export const CODER_MAX_TURNS_HOUR = 1800;

export function coderMaxTurns({ timeoutSeconds, timeoutMs, env = {} } = {}) {
  const raw = env.RUNNER_MAX_TURNS;
  if (raw != null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n >= 1 && n <= CODER_MAX_TURNS_CAP) return n;
  }
  let seconds = Number(timeoutSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    const ms = Number(timeoutMs);
    seconds = Number.isFinite(ms) && ms > 0 ? ms / 1000 : 3600;
  }
  const scaled = Math.ceil(seconds / CODER_MAX_TURNS_SECONDS_PER_TURN);
  return Math.min(CODER_MAX_TURNS_CAP, Math.max(CODER_MAX_TURNS_FLOOR, scaled));
}

/** Replace or insert `--max-turns` on a claude argv string. Does not add other flags. */
export function applyClaudeMaxTurns(command, maxTurns) {
  const n = String(maxTurns);
  const src = String(command || '').trim();
  if (!src) return src;
  if (/--max-turns(?:=|\s+)\d+/.test(src))
    return src.replace(/--max-turns(?:=|\s+)\d+/, `--max-turns ${n}`);
  const sp = src.indexOf(' ');
  if (sp === -1) return `${src} --max-turns ${n}`;
  return `${src.slice(0, sp)} --max-turns ${n} ${src.slice(sp + 1)}`;
}

// Default when RUNNER_CODER_COMMAND is unset. 1800 is the one-hour (3600s) budget above.
// prepareCoder still replaces this flag from the job timeout or RUNNER_MAX_TURNS.
// {brief} is the user turn. A pointer at the system prompt leaves the task
// where a coding model under-reads it and spends the run on read tools.
// The system file still carries the same brief. {brief} is one argv element
// after the command is parsed, so spaces in the brief do not split it.
export const CLAUDE_CODER_COMMAND =
  'claude -p --permission-mode acceptEdits --max-turns 1800 --output-format text --disallowedTools "Bash(git commit*),Bash(git push*),Bash(gh *)" --append-system-prompt-file {brief-file} {brief}';

// Flags taken from `openclaw agent exec --help` on openclaw@2026.9.5 (build ec9c1a1), read 2026-10-23.
// `openclaw agent --local` also runs embedded (no Gateway), but that command has no --cwd, --state-dir, or
// --config. Help has no flag that denies `git commit` / `git push` / `gh`; those are refused by the wrappers
// prepareCoder puts on PATH. Placeholders are filled by runCoder.
export const OPENCLAW_CODER_COMMAND =
  'openclaw agent exec --message-file {brief-file} --cwd {repo-dir} --state-dir {state-dir} --config {config-file} --model {model} --timeout {timeout-seconds} --json';

function commandBasename(command) {
  const token = /^[^\s]+/.exec(String(command || '').trim())?.[0] || '';
  const base = token.split('/').pop();
  return base || '';
}

/**
 * `engine` (RUNNER_CODER_ENGINE) wins when it is set. Otherwise the command's first token selects
 * `openclaw` or `claude`. An unset command defaults to `openclaw`.
 */
export function resolveCoderEngine({ engine, command } = {}) {
  const explicit = String(engine ?? '')
    .trim()
    .toLowerCase();
  if (explicit) {
    if (!CODER_ENGINES.includes(explicit)) throw new Error(`unknown coder engine: ${explicit}`);
    return explicit;
  }
  const bin = commandBasename(command);
  if (bin === 'openclaw') return 'openclaw';
  if (bin === 'claude' || bin === 'claude.exe') return 'claude';
  return 'openclaw';
}

export function defaultCoderCommand(engine = 'openclaw') {
  const resolved = resolveCoderEngine({ engine });
  return resolved === 'openclaw' ? OPENCLAW_CODER_COMMAND : CLAUDE_CODER_COMMAND;
}

/** Model id the CLI is given. OpenClaw wants `provider/model`; a bare alias becomes `litellm/<alias>`. Alias `coding` is the loopback gateway marker, not a LiteLLM name. */
export function coderModelRef(model, engine = 'openclaw') {
  const m = String(model || '').trim();
  if (isCodingAlias(m)) return GATEWAY_CODING_MODEL;
  if (resolveCoderEngine({ engine }) !== 'openclaw') return m;
  if (!m || m.includes('/')) return m;
  return `litellm/${m}`;
}

function strippedEnv(base) {
  const out = {};
  for (const [k, v] of Object.entries(base)) if (!STRIP_ENV.test(k)) out[k] = v;
  return out;
}

function openclawPaths(home) {
  const root = path.join(home, 'openclaw');
  return {
    root,
    stateDir: path.join(root, 'state'),
    configFile: path.join(root, 'openclaw.json'),
    binDir: path.join(root, 'bin'),
  };
}

// OpenClaw model env. No ANTHROPIC_MODEL and no ANTHROPIC_DEFAULT_*_MODEL: the CLI model id is AXLE_CODER_MODEL.
function openclawModelEnv(claim, home, paths) {
  const url = String(claim?.llm?.baseUrl || '').replace(/\/+$/, '');
  const key = String(claim?.llm?.key || '');
  const model = claim?.llm?.model || '';
  const ref = coderModelRef(model, 'openclaw');
  return {
    OPENAI_BASE_URL: `${url}/v1`,
    OPENAI_API_KEY: key,
    ...(model ? { OPENAI_MODEL: model, AXLE_RUNNER_MODEL: model, AXLE_CODER_MODEL: ref } : {}),
    OPENCLAW_STATE_DIR: paths.stateDir,
    OPENCLAW_CONFIG_PATH: paths.configFile,
    OPENCLAW_NO_AUTO_UPDATE: '1',
    AXLE_RUNNER_ID: String(claim?.id || ''),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    CI: 'true',
    HOME: home,
  };
}

function claudeModelEnv(claim, home) {
  const url = String(claim?.llm?.baseUrl || '').replace(/\/+$/, '');
  const key = String(claim?.llm?.key || '');
  const model = claim?.llm?.model || '';
  const mapping = claudeModelMapping(model);
  // ANTHROPIC_MODEL stays the claim alias. The per-run key allows only that name, and
  // ANTHROPIC_DEFAULT_*_MODEL set to the alias is what Claude Code 2.1.278 warns is not
  // in its model list. behavesAs (coderSettings) maps the alias to CLAUDE_KNOWN_MODEL_ID.
  return {
    OPENAI_BASE_URL: `${url}/v1`,
    OPENAI_API_KEY: key,
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_AUTH_TOKEN: key,
    ...(model
      ? {
          ANTHROPIC_MODEL: model,
          OPENAI_MODEL: model,
          AXLE_RUNNER_MODEL: model,
          ...(mapping ? { AXLE_CLAUDE_MODEL: mapping.behavesAs } : {}),
        }
      : {}),
    AXLE_RUNNER_ID: String(claim?.id || ''),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    CI: 'true',
    HOME: home,
  };
}

function gatewayCodingEnv(claim, home, engine, paths, baseUrl) {
  const url = String(baseUrl || '').replace(/\/+$/, '');
  if (!url) throw new Error('coding alias uses the hub gateway coding turn, not LiteLLM');
  const model = GATEWAY_CODING_MODEL;
  const common = {
    OPENAI_BASE_URL: `${url}/v1`,
    OPENAI_API_KEY: LOCAL_CODING_MARKER,
    AXLE_CODING_TURN: 'gateway',
    AXLE_RUNNER_MODEL: model,
    AXLE_RUNNER_ID: String(claim?.id || ''),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    CI: 'true',
    HOME: home,
  };
  if (engine === 'openclaw') {
    return {
      ...common,
      OPENAI_MODEL: model,
      AXLE_CODER_MODEL: 'hub-gateway/hub-gateway',
      OPENCLAW_STATE_DIR: paths.stateDir,
      OPENCLAW_CONFIG_PATH: paths.configFile,
      OPENCLAW_NO_AUTO_UPDATE: '1',
    };
  }
  return {
    ...common,
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_AUTH_TOKEN: LOCAL_CODING_MARKER,
    ANTHROPIC_MODEL: CLAUDE_KNOWN_MODEL_ID,
    OPENAI_MODEL: model,
    AXLE_CLAUDE_MODEL: CLAUDE_KNOWN_MODEL_ID,
  };
}

/**
 * The coder sees LiteLLM with the run key, and nothing that could reach GitHub, the Control API or a vendor
 * directly. `engine: 'openclaw'` (the default) emits `litellm/<alias>` on AXLE_CODER_MODEL and does not set
 * ANTHROPIC_MODEL or ANTHROPIC_DEFAULT_*_MODEL. `engine: 'claude'` keeps the Anthropic base URL and the claim
 * model id, and a hub alias also sets AXLE_CLAUDE_MODEL to the catalog id; behavesAs is written in settings,
 * not into ANTHROPIC_DEFAULT_*_MODEL.
 * Alias `coding` is the exception: the base URL is the loopback gateway proxy, the model id is
 * `hub-gateway`, and the claim's LiteLLM key is not copied into the child.
 */
export function coderEnv(claim, base = process.env, options = {}) {
  const engine = resolveCoderEngine({ engine: options.engine || 'openclaw' });
  const home = options.home || base.HOME || '/tmp';
  const out = strippedEnv(base);
  const paths = options.paths || openclawPaths(home);
  const modelEnv = isCodingAlias(claim?.llm?.model)
    ? gatewayCodingEnv(claim, home, engine, paths, options.codingTurnBaseUrl)
    : engine === 'openclaw'
      ? openclawModelEnv(claim, home, paths)
      : claudeModelEnv(claim, home);
  Object.assign(out, modelEnv);
  if (engine === 'openclaw') {
    for (const k of Object.keys(out)) {
      if (k === 'ANTHROPIC_MODEL' || /^ANTHROPIC_DEFAULT_[A-Z]+_MODEL$/.test(k)) delete out[k];
    }
  }
  return out;
}

function shSingle(value) {
  if (String(value).includes("'")) throw new Error('coder path cannot contain a single quote');
  return `'${value}'`;
}

/** Wrappers ahead of the coder's PATH. `git commit` and `git push` are refused; other git commands pass through. `gh` is always refused. */
export function writeDeniedBins(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const denyDir = shSingle(dir);
  const git = `#!/bin/sh
# The runner commits and pushes. Other git commands keep working.
deny_dir=${denyDir}
for arg in "$@"; do
  case "$arg" in
    commit|push)
      echo "refused: the runner commits and pushes" >&2
      exit 126
      ;;
  esac
done
IFS=:
for d in $PATH; do
  [ "$d" = "$deny_dir" ] && continue
  if [ -x "$d/git" ]; then
    exec "$d/git" "$@"
  fi
done
echo "git not found" >&2
exit 127
`;
  const gh = `#!/bin/sh
echo "refused: the runner opens the pull request" >&2
exit 126
`;
  for (const [name, body] of [
    ['git', git],
    ['gh', gh],
  ]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(file, 0o755);
  }
}

/**
 * Config for one OpenClaw run. The per-run key stays in OPENAI_API_KEY; the file holds the env reference
 * `${OPENAI_API_KEY}` and not the key. Shape checked against `openclaw config validate` and a live
 * `openclaw agent exec` on openclaw@2026.9.5 (a model entry needs only id and name).
 */
export function openclawRunConfig(claim, { binDir, baseUrl, modelRef, childScope = false } = {}) {
  const subscription = isCodingAlias(claim?.llm?.model) || modelRef === GATEWAY_CODING_MODEL;
  const ref = modelRef || coderModelRef(claim?.llm?.model, 'openclaw') || 'litellm/default';
  const slash = ref.indexOf('/');
  const provider = subscription ? 'hub-gateway' : slash === -1 ? 'litellm' : ref.slice(0, slash);
  const id = subscription ? GATEWAY_CODING_MODEL : slash === -1 ? ref : ref.slice(slash + 1);
  const url = String(baseUrl || claim?.llm?.baseUrl || '').replace(/\/+$/, '');
  const primary = subscription ? 'hub-gateway/hub-gateway' : ref;
  return {
    acp: { enabled: false },
    plugins: { deny: ['codex'] },
    agents: {
      defaults: {
        model: { primary, fallbacks: subscription ? [] : undefined },
        skipBootstrap: true,
        // F2. Depth 1, and the child uses this job's model. The key is
        // OPENAI_API_KEY, the only model key in the job, so a child shares
        // the container, the key, and the network policy. Absent when the
        // flag is off, which leaves the package default untouched.
        ...(childScope === true ? { subagents: { maxSpawnDepth: 1, model: primary } } : {}),
      },
    },
    models: {
      providers: {
        [provider]: {
          api: 'openai-completions',
          baseUrl: `${url}/v1`,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
          apiKey: '${OPENAI_API_KEY}',
          agentRuntime: { id: 'openclaw' },
          request: { allowPrivateNetwork: true },
          models: [{ id, name: id }],
        },
      },
    },
    tools: {
      profile: 'coding',
      fs: { workspaceOnly: true },
      exec: { ...(binDir ? { pathPrepend: [binDir] } : {}) },
    },
  };
}

/**
 * Resolve the command and env for one llm run. Claude does not touch the filesystem. OpenClaw creates a state
 * directory, a config file, and the git/gh deny wrappers under HOME (the Job's /tmp).
 */
export function prepareCoder({
  engine,
  claim,
  command,
  repoDir,
  baseEnv = process.env,
  timeoutMs,
  home,
  codingTurnBaseUrl,
  childScope = false,
} = {}) {
  const resolved = resolveCoderEngine({ engine, command });
  let cmd = command || defaultCoderCommand(resolved);
  if (isCodingAlias(claim?.llm?.model) && !codingTurnBaseUrl) {
    throw new Error('coding alias uses the hub gateway coding turn, not LiteLLM');
  }
  if (resolved !== 'openclaw') {
    const claudeBin = commandBasename(cmd) === 'claude' || commandBasename(cmd) === 'claude.exe';
    const turns = coderMaxTurns({ timeoutSeconds: claim?.timeoutSeconds, timeoutMs, env: baseEnv });
    if (claudeBin) cmd = applyClaudeMaxTurns(cmd, turns);
    return {
      engine: resolved,
      command: cmd,
      env: coderEnv(claim, baseEnv, { engine: resolved, home, codingTurnBaseUrl }),
      vars: { 'repo-dir': repoDir || '' },
      maxTurns: claudeBin ? turns : null,
    };
  }
  const envHome = home || baseEnv.HOME || '/tmp';
  const paths = openclawPaths(envHome);
  fs.mkdirSync(paths.stateDir, { recursive: true });
  writeDeniedBins(paths.binDir);
  const subscription = isCodingAlias(claim?.llm?.model);
  const config = openclawRunConfig(claim, {
    binDir: paths.binDir,
    ...(subscription ? { baseUrl: codingTurnBaseUrl, modelRef: GATEWAY_CODING_MODEL } : {}),
    childScope,
  });
  fs.writeFileSync(paths.configFile, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  const env = coderEnv(claim, baseEnv, {
    engine: 'openclaw',
    home: envHome,
    paths,
    codingTurnBaseUrl,
  });
  const basePath = env.PATH || baseEnv.PATH || '';
  env.PATH = basePath ? `${paths.binDir}${path.delimiter}${basePath}` : paths.binDir;
  const seconds = Math.max(1, Math.floor((Number(timeoutMs) || 60_000) / 1000));
  return {
    engine: 'openclaw',
    command: cmd,
    env,
    vars: {
      'repo-dir': repoDir || '',
      'state-dir': paths.stateDir,
      'config-file': paths.configFile,
      model: env.AXLE_CODER_MODEL || coderModelRef(claim?.llm?.model, 'openclaw'),
      'timeout-seconds': String(seconds),
    },
  };
}

// ---------------------------------------------------------------- brief -> prompt
export const COMPOSED_BRIEF_MAX_BYTES = 16 * 1024;
export const PLAYBOOK_BLOCK_MAX_BYTES = 1536;
export const HARNESS_INSTRUCTIONS_BEGIN =
  '<!-- BEGIN RUNNER HARNESS INSTRUCTIONS (build-time only; never copy into repository files) -->';
export const HARNESS_INSTRUCTIONS_END = '<!-- END RUNNER HARNESS INSTRUCTIONS -->';
const TASK_BODY_BEGIN_PREFIX = '<!-- BEGIN SUPPLIED TASK BODY (';
const TASK_BODY_END_PREFIX = '<!-- END SUPPLIED TASK BODY (';
const HARNESS_MARKER_MIN_CHARS = 48;
const PLAYBOOK_NAME_RE = /^[a-z0-9_-]{1,32}$/;
const PLAYBOOK_LINE_RE =
  /^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?playbook(?:\*\*)?[ \t]*:[ \t]*([a-z0-9_-]{1,32})\b/im;
const BRIEF_TRUNCATED_MARKER = '\n[brief truncated]';

function taskBodyDelimiters(claimId, taskBody) {
  const shortId = String(claimId || '').slice(0, 8);
  const baseTag = shortId ? `job ${shortId}` : 'run';
  const body = String(taskBody || '');
  let tag = baseTag;
  let suffix = 2;
  let begin = `${TASK_BODY_BEGIN_PREFIX}${tag}) -->`;
  let end = `${TASK_BODY_END_PREFIX}${tag}) -->`;
  const hasBareEnd = body.includes('<!-- END SUPPLIED TASK BODY');
  while (body.includes(begin) || body.includes(end) || (suffix === 2 && hasBareEnd)) {
    tag = `${baseTag}-${suffix}`;
    suffix += 1;
    begin = `${TASK_BODY_BEGIN_PREFIX}${tag}) -->`;
    end = `${TASK_BODY_END_PREFIX}${tag}) -->`;
  }
  return { tag, begin, end };
}

function collapseWs(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    count += 1;
    from = idx + needle.length;
  }
  return count;
}

/**
 * Extract distinctive runner-generated harness markers from a composed brief,
 * excluding the supplied task body and raw card-supplied VERIFY lines.
 */
export function extractHarnessMarkers(brief, { taskBody = '' } = {}) {
  const raw = String(brief || '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return [];
  const taskNorm = collapseWs(taskBody);
  const candidates = [];
  const seen = new Set();
  const add = (value) => {
    const norm = collapseWs(value);
    if (!norm || seen.has(norm)) return;
    if (taskNorm?.includes(norm)) return;
    seen.add(norm);
    candidates.push(norm);
  };

  let outside = raw;
  const beginRe = /<!-- BEGIN SUPPLIED TASK BODY \(([^)\n]+)\) -->\n?/;
  const beginMatch = beginRe.exec(raw);
  if (beginMatch) {
    const beginLine = beginMatch[0].trim();
    const endLine = `${TASK_BODY_END_PREFIX}${beginMatch[1]}) -->`;
    add(beginLine);
    add(endLine);
    const afterBegin = beginMatch.index + beginMatch[0].length;
    const endIdx = raw.indexOf(endLine, afterBegin);
    if (endIdx !== -1) {
      outside = `${raw.slice(0, beginMatch.index)}\n${raw.slice(endIdx + endLine.length)}`;
    } else {
      outside = raw.slice(0, beginMatch.index);
    }
  }

  let section = '';
  for (const rawLine of outside.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('# Coding runner brief (Axle runner ')) {
      add(line);
      continue;
    }
    if (line === HARNESS_INSTRUCTIONS_BEGIN || line === HARNESS_INSTRUCTIONS_END) {
      add(line);
      continue;
    }
    if (line.startsWith('## ')) {
      section = line;
      continue;
    }
    if (line.startsWith('#')) continue;
    if (section === '## Verify (from the card)') continue;
    const cleaned = collapseWs(line.replace(/^[-*]\s+/, ''));
    if (cleaned.length >= HARNESS_MARKER_MIN_CHARS) add(cleaned);
  }
  return candidates;
}

function resolveBaseRef(repoDir, base) {
  const ref = String(base ?? '').trim();
  if (!ref || ref.startsWith('-')) return null;
  const candidates = ref.startsWith('origin/') ? [ref] : [ref, `origin/${ref}`];
  for (const candidate of candidates) {
    const resolved = spawnSync(
      'git',
      ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`],
      {
        cwd: repoDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        encoding: 'utf8',
      },
    );
    if (resolved.status === 0) return candidate;
  }
  return null;
}

function baselineFileText(repoDir, file, base) {
  const resolved = resolveBaseRef(repoDir, base);
  if (resolved) {
    const atBase = spawnSync('git', ['show', `${resolved}:${file}`], {
      cwd: repoDir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      maxBuffer: 64 * 1024 * 1024,
    });
    return atBase.status === 0 ? atBase.stdout.toString('utf8') : '';
  }
  const atHead = spawnSync('git', ['show', `HEAD:${file}`], {
    cwd: repoDir,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 64 * 1024 * 1024,
  });
  return atHead.status === 0 ? atHead.stdout.toString('utf8') : '';
}

function addedDiffBlocks(repoDir, file, baseRef) {
  const ref = baseRef || 'HEAD';
  const diff = spawnSync('git', ['diff', '-U0', ref, '--', file], {
    cwd: repoDir,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (diff.status !== 0 || !diff.stdout) return [];
  const blocks = [];
  let current = [];
  const flush = () => {
    if (!current.length) return;
    const joined = collapseWs(current.join(' '));
    if (joined) blocks.push(joined);
    current = [];
  };
  for (const line of diff.stdout.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const text = line.slice(1);
      current.push(text);
      const single = collapseWs(text);
      if (single) blocks.push(single);
    } else {
      flush();
    }
  }
  flush();
  return blocks;
}

/**
 * Pre-commit guard: detect distinctive verbatim runner harness instructions
 * copied into changed text files (or left behind on a PR branch relative to `base`).
 * Returns { ok, violations: [{ file, snippet }] }.
 */
export function checkHarnessLeak(repoDir, files, { brief = '', taskBody = '', base = null } = {}) {
  const markers = extractHarnessMarkers(brief, { taskBody });
  if (!markers.length) return { ok: true, violations: [] };
  const resolvedBase = resolveBaseRef(repoDir, base);
  const violations = [];
  for (const f of Array.isArray(files) ? files : []) {
    const abs = path.join(repoDir, f);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const rawBuf = fs.readFileSync(abs);
    if (rawBuf.includes(0)) continue;
    const currentNorm = collapseWs(rawBuf.toString('utf8').replace(/\r\n?/g, '\n'));
    if (!currentNorm) continue;
    const baseText = baselineFileText(repoDir, f, base);
    const baseNorm = collapseWs(baseText.replace(/\r\n?/g, '\n'));
    let addedBlocks = null;
    for (const marker of markers) {
      const currentCount = countOccurrences(currentNorm, marker);
      if (currentCount === 0) continue;
      const baseCount = countOccurrences(baseNorm, marker);
      if (currentCount > baseCount) {
        violations.push({ file: f, snippet: marker.slice(0, 120) });
        break;
      }
      if (baseCount > 0) {
        if (addedBlocks === null) addedBlocks = addedDiffBlocks(repoDir, f, resolvedBase);
        if (addedBlocks.some((block) => block.includes(marker))) {
          violations.push({ file: f, snippet: marker.slice(0, 120) });
          break;
        }
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

function deriveDefaultBaseRef(repoDir) {
  const sym = spawnSync('git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
    cwd: repoDir,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
  });
  if (sym.status !== 0) return null;
  const candidate = (sym.stdout || '').trim();
  return candidate ? resolveBaseRef(repoDir, candidate) : null;
}

/**
 * Validate the union of uncommitted worktree files and files committed between
 * `base` (or `origin/<base>`, or `refs/remotes/origin/HEAD` when omitted) and
 * `HEAD`, classifying violations by whether the file is currently dirty or
 * already committed on the branch. Fails closed when no base ref can be
 * resolved so committed leaks can never be silently skipped.
 */
export function validateBranchHarnessFiles(
  repoDir,
  { paths = {}, brief = '', taskBody = '', base = null } = {},
) {
  const explicitBase = typeof base === 'string' ? base.trim() : '';
  const resolvedBase = explicitBase
    ? resolveBaseRef(repoDir, explicitBase)
    : deriveDefaultBaseRef(repoDir);
  if (!resolvedBase) {
    const label = explicitBase || '.';
    return {
      ok: false,
      violations: [
        {
          file: label,
          snippet: 'cannot resolve base ref to verify committed branch files for harness leaks',
        },
      ],
      dirtyViolations: [],
      committedViolations: [label],
    };
  }
  const dirtySet = new Set(omitRunReport(changedFiles(repoDir)));
  const branchFiles = omitRunReport(changedFiles(repoDir, { base: resolvedBase }));
  const inside = splitChangedPaths(branchFiles, paths || {}).inside;
  const result = checkHarnessLeak(repoDir, inside, { brief, taskBody, base: resolvedBase });
  return {
    ...result,
    dirtyViolations: result.violations.filter((v) => dirtySet.has(v.file)).map((v) => v.file),
    committedViolations: result.violations.filter((v) => !dirtySet.has(v.file)).map((v) => v.file),
  };
}

/** Checkpoint guard: revert dirty contaminated files and skip checkpointing if committed leaks exist. */
export function enforceCheckpointHarnessGuard(
  repoDir,
  { paths = {}, brief = '', taskBody = '', base = null, log = null } = {},
) {
  const leaked = validateBranchHarnessFiles(repoDir, { paths, brief, taskBody, base });
  if (!leaked.ok) {
    if (leaked.dirtyViolations.length) {
      revertPaths(repoDir, leaked.dirtyViolations);
      log?.(
        `checkpoint dropped harness-contaminated writes: ${leaked.dirtyViolations
          .slice(0, 5)
          .join(', ')}`,
      );
    }
    if (leaked.committedViolations.length) {
      log?.(
        `checkpoint skipped: committed harness-contaminated files on branch: ${leaked.committedViolations
          .slice(0, 5)
          .join(', ')}`,
      );
      return { ...leaked, skipCheckpoint: true };
    }
  }
  return { ...leaked, skipCheckpoint: false };
}

/**
 * Full checkpoint filtering and commit pipeline: drops out-of-scope files,
 * drops destructive writes, enforces the branch-wide harness-leak guard, and
 * calls `commitAndPush(keep)` only when clean in-scope changes remain and no
 * committed harness leaks exist on the branch.
 */
export async function runCheckpointWithCommit({
  repoDir,
  paths = {},
  allowShrink = false,
  shrinkPolicy = SHRINK_DEFAULTS,
  brief = '',
  taskBody = '',
  base = null,
  commitAndPush,
  log = null,
} = {}) {
  const split = splitChangedPaths(omitRunReport(changedFiles(repoDir)), paths || {});
  if (split.outside.length) {
    revertPaths(repoDir, split.outside);
    log?.(`checkpoint dropped out of scope: ${split.outside.slice(0, 10).join(', ')}`);
  }
  let keep = splitChangedPaths(omitRunReport(changedFiles(repoDir)), paths || {}).inside;
  const shrunk = checkShrunkFiles(repoDir, keep, { allowShrink, policy: shrinkPolicy });
  if (!shrunk.ok) {
    revertPaths(
      repoDir,
      shrunk.violations.map((v) => v.file),
    );
    log?.(
      `checkpoint dropped destructive writes: ${shrunk.violations
        .slice(0, 5)
        .map((v) => v.file)
        .join(', ')}`,
    );
    keep = splitChangedPaths(omitRunReport(changedFiles(repoDir)), paths || {}).inside;
  }
  const guard = enforceCheckpointHarnessGuard(repoDir, { paths, brief, taskBody, base, log });
  if (guard.skipCheckpoint) {
    return { committed: false, sha: null, keep: [], outside: split.outside, skipCheckpoint: true };
  }
  if (!guard.ok) {
    keep = splitChangedPaths(omitRunReport(changedFiles(repoDir)), paths || {}).inside;
  }
  if (!keep.length) {
    return { committed: false, sha: null, keep: [], outside: split.outside, skipCheckpoint: false };
  }
  const sha = await commitAndPush(keep);
  return { committed: true, sha, keep, outside: split.outside, skipCheckpoint: false };
}

/** Settle guard: revert dirty contaminated files and throw an actionable error on any leak. */
export function enforceSettleHarnessGuard(
  repoDir,
  { paths = {}, brief = '', taskBody = '', base = null } = {},
) {
  const leaked = validateBranchHarnessFiles(repoDir, { paths, brief, taskBody, base });
  if (!leaked.ok) {
    if (leaked.dirtyViolations.length) revertPaths(repoDir, leaked.dirtyViolations);
    const summary = leaked.violations
      .slice(0, 5)
      .map((v) => `${v.file} ("${v.snippet}")`)
      .join('; ');
    const extra = leaked.violations.length > 5 ? ` (+${leaked.violations.length - 5})` : '';
    throw Object.assign(
      new Error(
        `runner harness instructions copied into output, reverted and not committed (remove Allowed paths, Verify, Rules, or Playbooks harness text and keep only the requested file content): ${summary}${extra}`,
      ),
      { code: 'HARNESS_LEAK', violations: leaked.violations },
    );
  }
  return leaked;
}

/** Extract the card's declared playbook kind (`task.playbook` or a `Playbook:` line), or null. */
export function parsePlaybookKind(claim) {
  const fromField =
    typeof claim?.task?.playbook === 'string' ? claim.task.playbook.trim().toLowerCase() : '';
  if (PLAYBOOK_NAME_RE.test(fromField)) return fromField;
  const fromText = (
    PLAYBOOK_LINE_RE.exec(String(claim?.task?.brief || ''))?.[1] ??
    PLAYBOOK_LINE_RE.exec(String(claim?.body || ''))?.[1] ??
    ''
  )
    .trim()
    .toLowerCase();
  return PLAYBOOK_NAME_RE.test(fromText) ? fromText : null;
}

function playbooksActive({ playbooksEnabled, env = process.env } = {}) {
  if (typeof playbooksEnabled === 'boolean') return playbooksEnabled;
  return env?.SF_PLAYBOOKS === 'true';
}

function isBugFixPlaybook(kind) {
  return kind === 'bug-fix' || kind === 'bug' || kind === 'bugfix';
}

function buildPlaybookBlock(kind) {
  const bugFix = isBugFixPlaybook(kind);
  const heading = kind ? `## Playbooks (${kind})` : '## Playbooks';
  const lines = [
    heading,
    '',
    bugFix
      ? '- Repro first (bug-fix): write a failing test that reproduces the defect before editing production code, confirm it fails on the base code, then apply the minimal fix and re-run until green.'
      : '- Repro first: on any bug-fix work, write a failing test first, confirm it fails before changing production code, then make the smallest fix that passes.',
    ...(kind === 'refactor'
      ? [
          '- Refactor: delete dead paths before adding a new shape and keep existing tests green with no behavior change.',
        ]
      : kind === 'feature'
        ? [
            '- Feature: establish the data shape or interface contract before wiring implementation details.',
          ]
        : []),
    '- Runtime verify: exercise the changed behavior in the real runtime or local test harness, prove exit criteria, and clean up every spawned process and temp file before exiting.',
    '- Blast radius: trace callers, schemas, charts, and consumers outside your diff and confirm they stay compatible before finishing.',
    '- Handoff note: when stopping or checkpointing (or writing `.axle/report.md`), leave a bounded summary with what was verified, what failed or remains, exact files and tests touched, and the next step.',
  ];
  return capUtf8(lines.join('\n'), PLAYBOOK_BLOCK_MAX_BYTES);
}

function testRule(tests) {
  const lines = testCommandLines(tests);
  const declared = lines.length ? ` Declared test and lint commands: ${lines.join('; ')}.` : '';
  return `- You may run \`node --test\` on files in this checkout, and any declared test or lint script.${declared} Do not run package installs, other scripts, or node except \`node --test\`.`;
}

export function composeBrief(
  claim,
  { tests = [], playbooksEnabled, env = process.env, maxBytes } = {},
) {
  const t = claim.task || {};
  const p = claim.paths || {};
  const owns = Array.isArray(p.owns) && p.owns.length ? p.owns : null;
  const policy = Array.isArray(p.policy) ? p.policy : null;
  const verifyCommands = (Array.isArray(t.verify) ? t.verify : []).filter(
    (v) => parseVerifyCommand(v).kind === 'command',
  );
  const depDirs = installDirs(t.verify).map((dir) => dir || '.');
  const existing = t.existingHead && typeof t.existingHead === 'object' ? t.existingHead : null;
  const pinned =
    existing && Number.isInteger(Number(existing.number)) ? Number(existing.number) : 0;
  const enabled = playbooksActive({ playbooksEnabled, env });
  const headerLines = [
    `# Coding runner brief (Axle runner ${String(claim.id || '').slice(0, 8)})`,
    '',
    `Repository: ${claim.repo} · base: ${claim.base} · branch: ${claim.branch}`,
    ...(existing
      ? [
          `This checkout is already \`${claim.branch}\`${pinned ? `, the head of pull request #${pinned}` : ''}. Edit files in place. Do not create another branch, rebase onto a new branch, or open a pull request. The runner commits and pushes this branch with a normal push.`,
        ]
      : []),
    `PR title: ${claim.title}`,
    ...(claim.card ? [`Card: ${claim.card}`] : []),
    '',
    '## Task',
    '',
  ];
  const taskBody = String(t.brief || '').trim();
  const delimiters = taskBodyDelimiters(claim.id, taskBody);
  const footerLines = [
    '',
    HARNESS_INSTRUCTIONS_BEGIN,
    '',
    '## Allowed paths',
    '',
    owns
      ? `You may create or change files only under: ${owns.join(', ')} (the card's OWNS).`
      : 'The card names no OWNS globs.',
    policy
      ? `The repository policy further limits changes to: ${policy.join(', ')}.`
      : 'No repository path policy applies; stay within what the task needs.',
    'A file outside these paths is left out of the commit and named on the card. Files inside the paths are kept. If every change is outside the paths, nothing is pushed and the run fails.',
    '',
    '## Verify (from the card)',
    '',
    ...(Array.isArray(t.verify) && t.verify.length
      ? t.verify
      : ['(none given: check your change compiles/validates where the repository offers a way)']
    ).map((v) => `- ${v}`),
    '',
    '## Rules',
    '',
    ...(t.resume === false
      ? ['This run starts from a fresh branch. Do not continue an earlier branch of this card.']
      : [
          'If this checkout already has commits, continue from them. Do not revert work already on the branch.',
        ]),
    ...(t.continuing
      ? [
          'This checkout is the card branch from an earlier run, including a timeout checkpoint. Finish the task on top of it.',
        ]
      : []),
    ...(t.coderLoop === true
      ? [
          `- When the task is finished, print ${COMPLETION_MARKER} on its own line. The runner treats that marker as the end of this pass.`,
        ]
      : []),
    ...(t.coderLoop === true && t.freshPass
      ? [
          `This is fresh pass ${Number.isInteger(Number(t.loopPass)) && Number(t.loopPass) > 1 ? Number(t.loopPass) : 2}. Continue from the checkout and the card state. Do not rely on an earlier transcript.`,
        ]
      : []),
    existing
      ? '- Work only in the current directory (the checkout). Never run git commit, git push, gh, or anything that publishes to GitHub: the runner commits and pushes this branch with a normal push. Do not push any branch, including this one, and do not force-push. Do not write patch files or copies outside the allowed paths to move commits onto another branch.'
      : '- Work only in the current directory (the checkout). Never run git commit, git push, gh, or anything that publishes to GitHub: the runner commits and opens the PR. Do not push any branch, including this one.',
    `- You may \`git fetch origin <branch>\` to read another branch of ${claim.repo}. Do not fetch any other remote, URL, or repository.`,
    testRule(tests),
    ...(verifyCommands.length
      ? [
          `- After you exit, the runner runs each command VERIFY line itself, in order, and a non-zero exit fails the job with no commit and no pull request. \`npm ci\` runs only where a lockfile already exists. You may still run the declared test commands yourself; do not run package installs (${verifyCommands.map((v) => `\`${v}\``).join('; ')}).` +
            (depDirs.length
              ? ` The runner installed the dependencies of ${depDirs.join(', ')}` +
                ' before the coder started, so `node --test` works on their test files.'
              : ''),
        ]
      : []),
    '- Write no secret, token, credential, hostname or customer data into files or output.',
    '- Never copy these runner harness instructions (Allowed paths, Verify, Rules, or Playbooks) into any repository file, especially agent skills or instruction files.',
    '- Do not install global tools or change files outside the allowed paths; do not touch .github/, CI, charts or policy files unless they are inside the allowed paths.',
    '- Edit existing files in place. Never replace a file with a placeholder, a stub or a truncated copy: a changed file that ends up as placeholder content or far smaller than before fails the run.',
    '- Make the first in-scope edit within the first few turns. Do not spend the run only reading.',
    '- Keep the change minimal and complete for the task; leave a short summary of what you did as your final message.',
    ...(enabled ? ['', buildPlaybookBlock(parsePlaybookKind(claim))] : []),
    '',
    HARNESS_INSTRUCTIONS_END,
  ];
  const assemble = (body) =>
    [...headerLines, delimiters.begin, body, delimiters.end, ...footerLines].join('\n');
  let out = assemble(taskBody);
  if (!enabled && maxBytes === undefined) return out;
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : COMPOSED_BRIEF_MAX_BYTES;
  if (Buffer.byteLength(out, 'utf8') <= limit) return out;
  const emptyBytes = Buffer.byteLength(assemble(''), 'utf8');
  const markerBytes = Buffer.byteLength(BRIEF_TRUNCATED_MARKER, 'utf8');
  if (emptyBytes + markerBytes <= limit) {
    const bodyRoom = limit - emptyBytes - markerBytes;
    const trimmed = `${capUtf8(taskBody, bodyRoom).trimEnd()}${BRIEF_TRUNCATED_MARKER}`;
    out = assemble(trimmed);
  }
  return Buffer.byteLength(out, 'utf8') > limit ? capUtf8(out, limit) : out;
}

// ---------------------------------------------------------------- command line
/** Shell-free argv parsing (double/single quotes, backslash escapes) with {name} placeholders. */
export function parseCommand(text, vars = {}) {
  const src = String(text || '').trim();
  if (!src) throw new Error('coder command is empty');
  const out = [];
  let cur = '';
  let q = null;
  let has = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < src.length) cur += src[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      has = true;
      continue;
    }
    if (c === '\\' && i + 1 < src.length) {
      cur += src[++i];
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (cur || has) out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += c;
    has = true;
  }
  if (q) throw new Error('coder command has an unterminated quote');
  if (cur || has) out.push(cur);
  return out.map((a) => a.replace(/\{([a-z-]+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)));
}

function isExecutableFile(filePath) {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the executable named by `command` on `pathEnv`, returning its path or `null` when absent. */
export function resolveExecutable(command, pathEnv = process.env.PATH) {
  const [bin] = parseCommand(command);
  if (!bin) return null;
  if (bin.includes('/')) return isExecutableFile(bin) ? bin : null;
  for (const dir of String(pathEnv || '')
    .split(path.delimiter)
    .filter(Boolean)) {
    const candidate = path.join(dir, bin);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Format an actionable missing-binary error for the configured coder CLI. */
export function missingCoderBinaryMessage(bin, { engine } = {}) {
  const base = commandBasename(bin);
  if (base === 'claude' || base === 'claude.exe' || engine === 'claude') {
    return `coder binary "${bin}" not found on PATH: the default public runner image ships OpenClaw only (not @anthropic-ai/claude-code); switch runners.llm.coderCommand to the OpenClaw argv (or unset it to use the default), or supply CODER_NPM_PACKAGE in a private build`;
  }
  return `coder binary "${bin}" not found on PATH (check runners.llm.coderCommand / RUNNER_CODER_COMMAND and the runner image)`;
}

/** Fail fast before cloning if the configured coder binary is missing from `pathEnv`. */
export function assertCoderBinary(command, { pathEnv = process.env.PATH, engine } = {}) {
  const [bin] = parseCommand(command);
  // Repo-relative paths (e.g. ./bin/coder) resolve against repoDir after cloning, not cwd before clone.
  if (bin?.includes('/') && !path.isAbsolute(bin)) return bin;
  const resolved = resolveExecutable(command, pathEnv);
  if (resolved) return resolved;
  throw Object.assign(new Error(missingCoderBinaryMessage(bin, { engine })), {
    code: 'CODER_BINARY_MISSING',
  });
}

// ---------------------------------------------------------------- git helpers (local only; no auth)
function gitLocal(repoDir, args) {
  const r = spawnSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim().slice(-300)}`);
  return r.stdout;
}

/** Repo-relative paths from `git status` (modified, added, deleted, untracked; directories expanded). */
function statusFiles(repoDir) {
  const out = gitLocal(repoDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const files = [];
  for (const entry of out.split('\0')) {
    if (!entry) continue;
    const p = entry.slice(3);
    if (p) files.push(p.includes(' -> ') ? p.split(' -> ').pop() : p);
  }
  return files;
}

/**
 * Files changed between the merge-base of `base` and HEAD (`git diff --name-only <base>...HEAD`).
 * A missing ref, or no merge base, returns null so the caller keeps the uncommitted list.
 */
function filesSinceBase(repoDir, base) {
  const ref = resolveBaseRef(repoDir, base);
  if (!ref) return null;
  try {
    const out = gitLocal(repoDir, ['diff', '--name-only', '-z', `${ref}...HEAD`]);
    return out.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Repo-relative paths the report should name.
 * Always includes uncommitted and untracked files. When `base` is a ref that exists, also includes
 * files committed on this branch since the merge-base with that ref (checkpoint commits are clean
 * in `git status`, so status alone reports nothing). A missing base ref leaves the status list.
 * Each path is returned once.
 */
export function changedFiles(repoDir, { base } = {}) {
  const pending = statusFiles(repoDir);
  const committed = base ? filesSinceBase(repoDir, base) : null;
  if (!committed || committed.length === 0) return [...new Set(pending)];
  const seen = new Set();
  const files = [];
  for (const f of [...committed, ...pending]) {
    if (!f || seen.has(f)) continue;
    seen.add(f);
    files.push(f);
  }
  return files;
}

/** Drop every change and untracked file: the checkout is back at HEAD. */
export function revertAll(repoDir) {
  gitLocal(repoDir, ['reset', '-q', '--hard', 'HEAD']);
  gitLocal(repoDir, ['clean', '-fdq']);
}

function safeRepoPath(repoDir, file) {
  if (
    typeof file !== 'string' ||
    !file ||
    file.includes('\0') ||
    file.startsWith('/') ||
    file.split('/').includes('..')
  )
    return null;
  const root = path.resolve(repoDir);
  const abs = path.resolve(root, file);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

/**
 * Capture every uncommitted and untracked path, including content, so a later
 * restore can put the tree back even when a reviewer edits a file that was
 * already dirty.
 */
export function snapshotWorktree(repoDir) {
  const entries = [];
  for (const file of [...new Set(statusFiles(repoDir))]) {
    const abs = safeRepoPath(repoDir, file);
    if (!abs) continue;
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        entries.push({ path: file, kind: 'symlink', target: fs.readlinkSync(abs) });
      } else if (st.isFile()) {
        entries.push({
          path: file,
          kind: 'file',
          mode: st.mode & 0o777,
          content: fs.readFileSync(abs),
        });
      } else {
        entries.push({ path: file, kind: 'missing' });
      }
    } catch {
      entries.push({ path: file, kind: 'missing' });
    }
  }
  return { entries };
}

/** Put the checkout back to a snapshotWorktree() capture. Reviewer edits are discarded. */
export function restoreWorktree(repoDir, snapshot) {
  revertAll(repoDir);
  for (const entry of Array.isArray(snapshot?.entries) ? snapshot.entries : []) {
    const abs = safeRepoPath(repoDir, entry?.path);
    if (!abs) continue;
    if (entry.kind === 'missing') {
      fs.rmSync(abs, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.rmSync(abs, { force: true, recursive: true });
    if (entry.kind === 'symlink') {
      try {
        fs.symlinkSync(entry.target, abs);
      } catch {
        /* best effort: a leftover path is removed on the next restore */
      }
      continue;
    }
    if (entry.kind !== 'file' || !Buffer.isBuffer(entry.content)) continue;
    fs.writeFileSync(abs, entry.content);
    try {
      fs.chmodSync(abs, entry.mode ?? 0o644);
    } catch {
      /* mode restore is best effort */
    }
  }
}

// ---------------------------------------------------------------- run report (hub-card-report.v1, HAK-PM PM2)
// A coder may end its run by writing `.axle/report.md` in the checkout: one paragraph, `### Done`, `### Verified`,
// `### Learned`, `### Next`, `RESULT:` (PRD hub-admin-kit 6.11.1). The runner takes the file out of the checkout
// before the path check, so it is never committed and never trips OWNS, and sends its redacted text to the
// Control API as `report` on the result post. reporting.js puts it on the succeeded `## REPORT coding-agent`.
export const RUN_REPORT_PATH = '.axle/report.md';
export const RUN_REPORT_MAX_BYTES = 8 * 1024;

/** Drop the run report from a path list so a checkpoint neither reverts it nor treats it as a commit. */
export function omitRunReport(files) {
  return (Array.isArray(files) ? files : []).filter((f) => f !== RUN_REPORT_PATH);
}

/**
 * `git add` arguments that stage the worktree except `.axle/report.md`. A checkpoint's `git add -A`
 * would otherwise commit the coder's report, and the end of the run would then treat the tracked
 * file as not a report. Leaving it untracked lets the final `takeRunReport` read it.
 */
export function stageWorktreeArgs() {
  return ['add', '-A', '--', '.', `:(exclude)${RUN_REPORT_PATH}`];
}

/** The coder's final `.axle/report.md` text, or null. This is what the card result and the PR section carry. */
export function coderRunReport(report) {
  const text = typeof report === 'string' ? report.trim() : '';
  return text || null;
}
const RUN_REPORT_READ_BYTES = 256 * 1024;

/** First `maxBytes` of a UTF-8 string, never splitting a character. */
function capUtf8(text, maxBytes) {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/�+$/, '');
}

/**
 * Read and remove the run's `.axle/report.md`. Returns the redacted text (at most `maxBytes` UTF-8 bytes) or
 * null. A symlink or non-file is removed and never read. A tracked file the coder did not change is not a run
 * report and is left alone; a tracked file it changed is read and restored to HEAD. Never throws.
 */
export function takeRunReport(repoDir, { maxBytes = RUN_REPORT_MAX_BYTES } = {}) {
  const file = path.join(repoDir, RUN_REPORT_PATH);
  let st;
  try {
    st = fs.lstatSync(file);
  } catch {
    return null;
  }
  let tracked = false;
  try {
    tracked = gitLocal(repoDir, ['ls-files', '--', RUN_REPORT_PATH]).trim() !== '';
    if (
      tracked &&
      gitLocal(repoDir, ['status', '--porcelain=v1', '--', RUN_REPORT_PATH]).trim() === ''
    )
      return null;
  } catch {
    /* not a git checkout: treat the file as untracked */
  }
  let text = null;
  if (st.isFile()) {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, RUN_REPORT_READ_BYTES));
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        text = buf.subarray(0, n).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      text = null;
    }
  }
  try {
    if (tracked) gitLocal(repoDir, ['checkout', '--', RUN_REPORT_PATH]);
    else {
      fs.rmSync(file, { force: true });
      try {
        fs.rmdirSync(path.dirname(file));
      } catch {
        /* .axle holds other files */
      }
    }
  } catch {
    /* best effort; the path check still sees what is left */
  }
  if (text == null) return null;
  const clean = capUtf8(redact(text.replace(/\r\n?/g, '\n')).trim(), maxBytes).trim();
  return clean ? clean : null;
}

// ---------------------------------------------------------------- run the coder
/**
 * Write the brief, run the coder command (argv, no shell) in the checkout with `env`, capture a redacted
 * tail of its output. Returns { status, timedOut, stdoutTail, stderrTail, briefFile }.
 */
function launchCoder({
  repoDir,
  claim,
  command,
  env,
  vars = {},
  briefDir = process.env.RUNNER_BRIEF_DIR || process.env.HOME || '/tmp',
  playbooksEnabled,
  briefOverride = null,
}) {
  fs.mkdirSync(briefDir, { recursive: true });
  const briefFile = path.join(briefDir, `brief-${String(claim.id || 'run').slice(0, 8)}.md`);
  const tests = discoverTestCommands(repoDir);
  const brief =
    typeof briefOverride === 'string' && briefOverride.trim()
      ? briefOverride
      : composeBrief(claim, { tests, playbooksEnabled, env: env ?? process.env });
  fs.writeFileSync(briefFile, brief, { encoding: 'utf8', mode: 0o600 });
  // The hook lives in a private config dir, not the checkout, so it cannot be committed.
  // OpenClaw does not read CLAUDE_CONFIG_DIR; the same dir is still written so the Claude
  // engine keeps the PreToolUse allowlist. Placeholders from prepareCoder ({repo-dir},
  // {state-dir}, {model}, …) are substituted with the brief path.
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-coder-cfg-'));
  const policyFile = path.join(configDir, 'policy.json');
  const hookScript = fileURLToPath(new URL('./coder-policy-hook.mjs', import.meta.url));
  fs.writeFileSync(policyFile, JSON.stringify({ repo: claim.repo, branch: claim.branch, tests }));
  // Alias coding is not a modelPicker wire name. The child requests the catalog
  // id from the loopback proxy, and the proxy drops the model before the Control API.
  const mapping = isCodingAlias(claim?.llm?.model) ? null : claudeModelMapping(claim?.llm?.model);
  fs.writeFileSync(
    path.join(configDir, 'settings.json'),
    JSON.stringify(
      coderSettings({
        hookScript,
        policyFile,
        model: mapping?.wire,
        behavesAs: mapping?.behavesAs,
      }),
    ),
  );
  const childEnv = { ...env, CLAUDE_CONFIG_DIR: configDir };
  const argv = parseCommand(command, { 'brief-file': briefFile, brief, ...vars });
  return { argv, childEnv, briefFile, brief, configDir };
}

function coderResultFrom(r, briefFile, bin = '', brief = '') {
  const timedOut = Boolean(r.error && r.error.code === 'ETIMEDOUT') || r.signal === 'SIGKILL';
  const errorMessage =
    r.error && !timedOut
      ? r.error.code === 'ENOENT' && bin
        ? missingCoderBinaryMessage(bin)
        : redact(r.error.message)
      : null;
  return {
    status: r.error && !timedOut ? 127 : (r.status ?? (timedOut ? 124 : 1)),
    timedOut,
    error: errorMessage,
    stdout: r.stdout || '',
    stdoutTail: redact(tailText(r.stdout || '', 4096)),
    stderrTail: redact(tailText(r.stderr || '', 2048)),
    briefFile,
    brief,
  };
}

function appendCap(prev, chunk, max) {
  const next = prev + chunk.toString('utf8');
  return next.length > max ? next.slice(next.length - max) : next;
}

export function runCoder({
  repoDir,
  claim,
  command,
  env,
  timeoutMs,
  vars = {},
  briefDir = process.env.RUNNER_BRIEF_DIR || process.env.HOME || '/tmp',
  playbooksEnabled,
  briefOverride = null,
}) {
  const launched = launchCoder({
    repoDir,
    claim,
    command,
    env,
    vars,
    briefDir,
    playbooksEnabled,
    briefOverride,
  });
  let r;
  try {
    r = spawnSync(launched.argv[0], launched.argv.slice(1), {
      cwd: repoDir,
      env: launched.childEnv,
      encoding: 'utf8',
      timeout: Math.max(1000, Number(timeoutMs) || 60_000),
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } finally {
    fs.rmSync(launched.configDir, { recursive: true, force: true });
  }
  return coderResultFrom(r, launched.briefFile, launched.argv[0], launched.brief);
}

/**
 * Same coder launch as `runCoder`, but the child is async so `onCheckpoint` can run while it is alive.
 * A checkpoint error is swallowed: it must not kill the coder. The caller awaits this before it commits again.
 */
export async function runCoderWatched({
  repoDir,
  claim,
  command,
  env,
  timeoutMs,
  vars = {},
  briefDir = process.env.RUNNER_BRIEF_DIR || process.env.HOME || '/tmp',
  playbooksEnabled,
  checkpointEveryMs = CHECKPOINT_DEFAULT_SECONDS * 1000,
  onCheckpoint = null,
  onBrief = null,
  spawnImpl = spawn,
  abortSignal = null,
  briefOverride = null,
} = {}) {
  const launched = launchCoder({
    repoDir,
    claim,
    command,
    env,
    vars,
    briefDir,
    playbooksEnabled,
    briefOverride,
  });
  if (typeof onBrief === 'function') {
    try {
      onBrief(launched.brief);
    } catch {
      /* caller callback must not abort launch */
    }
  }
  const cap = 1024 * 1024;
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let startError = null;
  let child;
  try {
    child = spawnImpl(launched.argv[0], launched.argv.slice(1), {
      cwd: repoDir,
      env: launched.childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk) => {
      stdout = appendCap(stdout, chunk, cap);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendCap(stderr, chunk, cap);
    });
    let inflight = null;
    let ceilingStopped = false;
    const stopCoder = () => {
      ceilingStopped = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    };
    if (abortSignal) {
      if (abortSignal.aborted) stopCoder();
      else abortSignal.addEventListener('abort', stopCoder, { once: true });
    }
    const every = Math.max(1000, Number(checkpointEveryMs) || CHECKPOINT_DEFAULT_SECONDS * 1000);
    const timer = onCheckpoint
      ? setInterval(() => {
          if (inflight) return;
          inflight = Promise.resolve()
            .then(() => onCheckpoint())
            .catch(() => {})
            .finally(() => {
              inflight = null;
            });
        }, every)
      : null;
    const killer = setTimeout(
      () => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      },
      Math.max(1000, Number(timeoutMs) || 60_000),
    );
    const status = await new Promise((resolve) => {
      child.on('error', (err) => {
        startError = err;
      });
      child.on('close', (code) => resolve(code));
    });
    if (timer) clearInterval(timer);
    clearTimeout(killer);
    if (inflight) await inflight;
    const failed = startError && !timedOut && !ceilingStopped;
    return {
      ...coderResultFrom(
        {
          status: ceilingStopped ? 1 : (status ?? (timedOut ? 124 : 1)),
          signal: ceilingStopped ? null : timedOut ? 'SIGKILL' : null,
          error: failed
            ? {
                message:
                  startError?.code === 'ENOENT'
                    ? missingCoderBinaryMessage(launched.argv[0])
                    : 'coder failed to start',
              }
            : null,
          stdout,
          stderr,
        },
        launched.briefFile,
        launched.argv[0],
        launched.brief,
      ),
      ceilingStopped,
    };
  } finally {
    fs.rmSync(launched.configDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- PR body report
export function composeReport({
  claim,
  touched = [],
  spendUsd = null,
  coder = {},
  dropped = [],
  partial = false,
  verifyRan = [],
  runReport = null,
  review = null,
} = {}) {
  const t = claim.task || {};
  const briefLine = String(t.brief || '')
    .trim()
    .split('\n')[0]
    .slice(0, 200);
  const budget = claim.llm?.budgetUsd;
  const spend = isCodingAlias(claim.llm?.model)
    ? 'unknown (subscription sign-in)'
    : spendUsd == null
      ? 'unknown'
      : `USD ${Number(spendUsd).toFixed(2)}${budget != null ? ` of ${budget}` : ''}`;
  const ran = Array.isArray(verifyRan) ? verifyRan.map(String) : [];
  const coderText = coderRunReport(runReport);
  const lines = [
    String(claim.body || '').replace(/\s+$/, ''),
    '',
    '## Runner report (llm)',
    '',
    `Brief: ${redact(briefLine)}`,
    `Files: ${touched.length ? touched.map((f) => `\`${f}\``).join(', ') : '(none)'}`,
    ...(dropped.length
      ? [
          `Dropped (outside OWNS or repo policy, not in this pull request): ${dropped
            .slice(0, 20)
            .map((f) => `\`${redact(f)}\``)
            .join(', ')}`,
        ]
      : []),
    ...(partial
      ? [
          'This pull request is a checkpoint of partial work. The run did not finish; a later dispatch of the same card continues this branch. Nothing here is merged.',
        ]
      : []),
    'Verify (from the card):',
    ...(Array.isArray(t.verify) && t.verify.length ? t.verify : ['(none given)']).map(
      (v) => `- [${ran.includes(String(v)) ? 'x' : ' '}] ${redact(v)}`,
    ),
    ...(ran.length
      ? ['The runner ran the checked command lines above after the coder exited.']
      : []),
    `Spend: ${spend}${claim.llm?.alias ? ` (LiteLLM key \`${claim.llm.alias}\`)` : ''}`,
    `Coder: ${coder.timedOut ? 'timed out' : coder.status === 0 ? 'exit 0' : `exit ${coder.status}`}${claim.llm?.model ? ` · model alias \`${claim.llm.model}\`` : ''}`,
    ...(coderText ? ['', 'Coder report:', '', coderText] : []),
    ...(review && typeof review === 'object'
      ? [
          '',
          'Typed review:',
          `Score: ${review.score ?? 'n/a'}`,
          String(review.summary || ''),
          ...(Array.isArray(review.blockingFindings) && review.blockingFindings.length
            ? review.blockingFindings.map((finding) => `- ${finding}`)
            : ['No blocking findings.']),
        ]
      : []),
    ...(claim.card && !String(claim.body || '').includes(claim.card)
      ? [`Card: ${claim.card}`]
      : []),
    '',
    'Reviewer: run the verify steps above; routine paths auto-merge on approve + green CI, anything else is a human merge.',
  ];
  return lines.join('\n');
}

/**
 * Fleet self-improvement P1a: a failed llm run explains itself. Append the coder's (already redacted) stdout tail
 * to the failure message as `--- coder stdout (last N lines) ---`, keeping the original message intact and the
 * whole string within maxBytes (the tail is cut from the front). An empty tail returns the message unchanged.
 */
export function withCoderTail(message, stdoutTail, { lines = 60, maxBytes = 2048 } = {}) {
  const base = String(message || '').slice(0, maxBytes);
  const tailLines = String(stdoutTail || '')
    .split('\n')
    .filter((l) => l.trim() !== '');
  if (!tailLines.length) return base;
  const picked = tailLines.slice(-lines);
  const header = `\n--- coder stdout (last ${picked.length} lines) ---\n`;
  const room = maxBytes - base.length - header.length;
  if (room < 40) return base;
  let tail = picked.join('\n');
  if (tail.length > room) tail = tail.slice(tail.length - room);
  return base + header + tail;
}
