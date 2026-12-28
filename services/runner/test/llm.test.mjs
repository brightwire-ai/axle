// `llm` task kind in the runner image (plan C62): the coder CLI runs against LiteLLM with the per-run key
// from the claim; whatever it changes must sit inside the claim's paths (policy paths and the card's OWNS
// globs), else the checkout is reverted and the run fails before anything is committed; the PR body
// carries a report (brief, verify, touched files, spend vs budget).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { coderSettings } from '../src/coder-policy.mjs';
import {
  applyClaudeMaxTurns,
  assertCoderBinary,
  CLAUDE_KNOWN_MODEL_ID,
  CODER_MAX_TURNS_HOUR,
  COMPOSED_BRIEF_MAX_BYTES,
  changedFiles,
  checkChangedPaths,
  checkHarnessLeak,
  checkpointIntervalMs,
  checkShrunkFiles,
  claudeModelMapping,
  coderEnv,
  coderMaxTurns,
  coderModelRef,
  coderRunReport,
  composeBrief,
  composeReport,
  defaultCoderCommand,
  enforceCheckpointHarnessGuard,
  enforceSettleHarnessGuard,
  extractHarnessMarkers,
  HARNESS_INSTRUCTIONS_BEGIN,
  HARNESS_INSTRUCTIONS_END,
  HUB_MODEL_ALIASES,
  llmFinish,
  matchesGlob,
  omitRunReport,
  PLAYBOOK_BLOCK_MAX_BYTES,
  parseCommand,
  parsePlaybookKind,
  prepareCoder,
  RUN_REPORT_MAX_BYTES,
  RUN_REPORT_PATH,
  resolveCoderEngine,
  resolveExecutable,
  revertAll,
  revertPaths,
  runCheckpointWithCommit,
  runCoder,
  runCoderWatched,
  splitChangedPaths,
  stageWorktreeArgs,
  takeRunReport,
  validateBranchHarnessFiles,
  withCoderTail,
} from '../src/llm.mjs';

const CLAIM = {
  id: '0123abcd-4567-89ef-0123-456789abcdef',
  repo: 'example-org/canary-content',
  base: 'main',
  branch: 'card/1-datasets',
  title: 'datasets: projects manifest',
  body: 'From card C50.\n\nCard: https://boards.example.test/cards/1',
  task: {
    kind: 'llm',
    brief: 'Write datasets/projects/manifest.json with the agreed columns.',
    verify: ['manifest validates', 'duckdb reads it'],
  },
  paths: { policy: ['datasets/**', 'dashboards/**', 'wiki/**'], owns: ['datasets/projects/**'] },
  card: 'https://boards.example.test/cards/1',
  llm: {
    baseUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    key: 'sk-runner-0123abcd-' + 'k'.repeat(24),
    alias: 'runner-0123abcd',
    model: 'coder',
    budgetUsd: 6,
  },
  timeoutSeconds: 900,
};

function gitRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-llm-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...a) => {
    const r = spawnSync('git', a, {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', HOME: root },
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'a@b.c');
  git('config', 'user.name', 'a');
  fs.mkdirSync(path.join(repo, 'datasets/projects'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# repo\n');
  fs.writeFileSync(path.join(repo, 'datasets/projects/manifest.json'), '{}\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, repo };
}

test('matchesGlob and checkChangedPaths: every file must match the policy (when set) and the owns globs (when set)', () => {
  assert.equal(matchesGlob('datasets/projects/manifest.json', 'datasets/**'), true);
  assert.equal(matchesGlob('datasets/projects/manifest.json', 'datasets/*'), false);
  assert.equal(matchesGlob('datasets/projects/manifest.json', 'datasets/projects/*'), true);
  assert.equal(matchesGlob('datasets.json', 'datasets/**'), false);
  assert.equal(matchesGlob('a/b/c.md', '**/*.md'), true);
  assert.equal(matchesGlob('c.md', '**/*.md'), true);
  assert.equal(matchesGlob('a/b/c.md', '**'), true);
  const p = CLAIM.paths;
  assert.deepEqual(
    checkChangedPaths(['datasets/projects/manifest.json', 'datasets/projects/2026-09.parquet'], p),
    { ok: true, outside: [] },
  );
  assert.deepEqual(
    checkChangedPaths(['datasets/other/x.json'], p),
    { ok: false, outside: ['datasets/other/x.json'] },
    'inside the policy, outside OWNS',
  );
  assert.deepEqual(checkChangedPaths(['datasets/projects/x.json', 'README.md'], p), {
    ok: false,
    outside: ['README.md'],
  });
  assert.deepEqual(checkChangedPaths(['.github/workflows/ci.yml'], p), {
    ok: false,
    outside: ['.github/workflows/ci.yml'],
  });
  assert.deepEqual(
    checkChangedPaths(['datasets/projects/x.json'], { policy: null, owns: [] }),
    { ok: true, outside: [] },
    'no restriction -> whole repo',
  );
  assert.deepEqual(checkChangedPaths(['README.md'], { policy: null, owns: ['docs/**'] }), {
    ok: false,
    outside: ['README.md'],
  });
  assert.deepEqual(checkChangedPaths(['wiki/a.md'], { policy: ['wiki/**'], owns: [] }), {
    ok: true,
    outside: [],
  });
  assert.deepEqual(checkChangedPaths([], p), { ok: true, outside: [] });
});

test('coderEnv: OpenAI- and Anthropic-compatible variables point at LiteLLM with the run key; runner and GitHub secrets are stripped; nothing else leaks in', () => {
  const env = coderEnv(
    CLAIM,
    {
      PATH: '/usr/bin',
      HOME: '/tmp',
      RUNNER_BOOTSTRAP_TOKEN: 'axr_x_y',
      GH_TOKEN: 'ghs_zzz',
      GITHUB_TOKEN: 'ghs_yyy',
      ANTHROPIC_API_KEY: 'sk-ant-old',
      OPENAI_API_KEY: 'sk-old',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'stale-alias',
      AXLE_CONTROL_API_URL: 'http://cp',
      LANG: 'C.UTF-8',
    },
    { engine: 'claude' },
  );
  assert.equal(env.OPENAI_BASE_URL, 'http://llm-proxy.platform.svc.cluster.local:4000/v1');
  assert.equal(env.OPENAI_API_KEY, CLAIM.llm.key);
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://llm-proxy.platform.svc.cluster.local:4000');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, CLAIM.llm.key);
  assert.equal(
    env.ANTHROPIC_API_KEY,
    undefined,
    'stale provider keys removed so the CLI cannot bypass the proxy',
  );
  assert.equal(env.ANTHROPIC_MODEL, 'coder');
  assert.equal(env.OPENAI_MODEL, 'coder');
  assert.equal(env.AXLE_RUNNER_MODEL, 'coder');
  assert.equal(
    env.AXLE_CLAUDE_MODEL,
    CLAUDE_KNOWN_MODEL_ID,
    'coder is a hub alias, mapped to a catalog id',
  );
  assert.equal(
    env.ANTHROPIC_DEFAULT_SONNET_MODEL,
    undefined,
    'tier defaults are not set to the alias',
  );
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
  assert.equal(env.RUNNER_BOOTSTRAP_TOKEN, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.AXLE_CONTROL_API_URL, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/tmp');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.CI, 'true');
});

test('coderEnv: a hub alias stays the API model id and records the Claude Code catalog id beside it', () => {
  for (const alias of ['default', 'litellm/default', 'coder', 'Default']) {
    const env = coderEnv(
      { ...CLAIM, llm: { ...CLAIM.llm, model: alias } },
      {
        PATH: '/usr/bin',
        HOME: '/tmp',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'stale',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'stale',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'stale',
      },
      { engine: 'claude' },
    );
    assert.equal(
      env.ANTHROPIC_MODEL,
      alias,
      'the per-run key allows this alias, so the API request must name it',
    );
    assert.equal(env.AXLE_CLAUDE_MODEL, CLAUDE_KNOWN_MODEL_ID);
    assert.equal(
      env.ANTHROPIC_DEFAULT_SONNET_MODEL,
      undefined,
      'the alias is not written into a tier default Claude Code validates',
    );
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
    assert.equal(env.OPENAI_MODEL, alias);
    assert.equal(env.AXLE_RUNNER_MODEL, alias);
    assert.equal(claudeModelMapping(alias).behavesAs, CLAUDE_KNOWN_MODEL_ID);
    assert.equal(claudeModelMapping(alias).wire, alias);
  }
  const known = coderEnv(
    { ...CLAIM, llm: { ...CLAIM.llm, model: 'claude-opus-4-8' } },
    { PATH: '/usr/bin', HOME: '/tmp' },
    { engine: 'claude' },
  );
  assert.equal(known.ANTHROPIC_MODEL, 'claude-opus-4-8');
  assert.equal(known.AXLE_CLAUDE_MODEL, undefined, 'a Claude catalog id is not remapped');
  assert.equal(claudeModelMapping('claude-opus-5-high'), null);
  for (const alias of HUB_MODEL_ALIASES)
    assert.equal(claudeModelMapping(alias).behavesAs, CLAUDE_KNOWN_MODEL_ID, alias);
  const settings = coderSettings({
    hookScript: '/app/src/coder-policy-hook.mjs',
    policyFile: '/tmp/policy.json',
    model: 'default',
    behavesAs: CLAUDE_KNOWN_MODEL_ID,
  });
  assert.equal(settings.model, 'default');
  assert.equal(settings.modelPicker.options[0].model, 'default');
  assert.equal(settings.modelPicker.options[0].behavesAs, 'claude-sonnet-4-5');
  assert.equal(settings.modelPicker.replaceBuiltInOptions, undefined);
  assert.equal(JSON.stringify(settings).includes('blockerLoop'), false);
});

test('coderEnv openclaw: emits litellm/default and does not set ANTHROPIC_MODEL or the tier defaults', () => {
  const env = coderEnv(
    { ...CLAIM, llm: { ...CLAIM.llm, model: 'default' } },
    {
      PATH: '/usr/bin',
      HOME: '/tmp',
      ANTHROPIC_MODEL: 'sonnet',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'stale',
      GH_TOKEN: 'ghs_zzz',
      RUNNER_BOOTSTRAP_TOKEN: 'axr_a_b',
    },
    { engine: 'openclaw' },
  );
  assert.equal(env.AXLE_CODER_MODEL, 'litellm/default');
  assert.equal(env.OPENAI_MODEL, 'default', 'the proxy key is still minted for the bare alias');
  assert.equal(env.AXLE_RUNNER_MODEL, 'default');
  assert.equal(env.OPENAI_BASE_URL, 'http://llm-proxy.platform.svc.cluster.local:4000/v1');
  assert.equal(env.OPENAI_API_KEY, CLAIM.llm.key);
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, undefined);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.RUNNER_BOOTSTRAP_TOKEN, undefined);
  assert.equal(env.OPENCLAW_STATE_DIR, '/tmp/openclaw/state');
  assert.equal(env.OPENCLAW_CONFIG_PATH, '/tmp/openclaw/openclaw.json');
  assert.equal(env.OPENCLAW_NO_AUTO_UPDATE, '1');
  assert.equal(env.HOME, '/tmp');
  assert.equal(coderModelRef('default', 'openclaw'), 'litellm/default');
  assert.equal(coderModelRef('litellm/default', 'openclaw'), 'litellm/default');
  assert.equal(coderModelRef('openai/gpt-5.6-sol', 'openclaw'), 'openai/gpt-5.6-sol');
  assert.equal(coderModelRef('coder', 'claude'), 'coder');
  assert.equal(coderModelRef('coder'), 'litellm/coder');
  const defaultEnv = coderEnv(
    { ...CLAIM, llm: { ...CLAIM.llm, model: 'default' } },
    { PATH: '/usr/bin', HOME: '/tmp' },
  );
  assert.equal(defaultEnv.OPENCLAW_STATE_DIR, '/tmp/openclaw/state');
  assert.equal(defaultEnv.ANTHROPIC_MODEL, undefined);
});

const CLAUDE_DEFAULT =
  'claude -p --permission-mode acceptEdits --max-turns 1800 --output-format text --disallowedTools "Bash(git commit*),Bash(git push*),Bash(gh *)" --append-system-prompt-file {brief-file} {brief}';
const OPENCLAW_DEFAULT =
  'openclaw agent exec --message-file {brief-file} --cwd {repo-dir} --state-dir {state-dir} --config {config-file} --model {model} --timeout {timeout-seconds} --json';

test('engine selection defaults to openclaw unless config or the command says claude', () => {
  assert.equal(resolveCoderEngine({}), 'openclaw');
  assert.equal(resolveCoderEngine({ command: '' }), 'openclaw');
  assert.equal(defaultCoderCommand(), OPENCLAW_DEFAULT);
  assert.equal(defaultCoderCommand('claude'), CLAUDE_DEFAULT);
  assert.equal(resolveCoderEngine({ command: CLAUDE_DEFAULT }), 'claude');
  assert.equal(resolveCoderEngine({ command: '/usr/local/bin/claude -p' }), 'claude');
  assert.equal(resolveCoderEngine({ command: OPENCLAW_DEFAULT }), 'openclaw');
  assert.equal(resolveCoderEngine({ command: '/usr/local/bin/openclaw agent exec' }), 'openclaw');
  assert.equal(
    resolveCoderEngine({ command: 'my-wrapper --flag' }),
    'openclaw',
    'custom wrapper commands without explicit engine default to openclaw',
  );
  assert.equal(resolveCoderEngine({ command: './bin/wrapper --flag' }), 'openclaw');
  assert.equal(
    resolveCoderEngine({ engine: 'claude', command: OPENCLAW_DEFAULT }),
    'claude',
    'an explicit engine wins over the command',
  );
  assert.equal(resolveCoderEngine({ engine: 'openclaw' }), 'openclaw');
  assert.equal(defaultCoderCommand('openclaw'), OPENCLAW_DEFAULT);
  assert.throws(() => resolveCoderEngine({ engine: 'codex' }), /unknown coder engine/);
});

test('composeBrief: the prompt carries the brief, OWNS and policy paths, verify steps and the standing rules', () => {
  const text = composeBrief(CLAIM);
  assert.match(text, /Write datasets\/projects\/manifest\.json/);
  assert.match(text, /Allowed paths[\s\S]*datasets\/projects\/\*\*/);
  assert.match(text, /policy[\s\S]*datasets\/\*\*, dashboards\/\*\*, wiki\/\*\*/i);
  assert.match(text, /Verify[\s\S]*- manifest validates\n- duckdb reads it/);
  assert.match(text, /never run git commit, git push/i);
  assert.match(text, /git fetch origin <branch>/);
  assert.match(text, /example-org\/canary-content/);
  assert.match(text, /node --test/);
  assert.match(text, /declared test or lint script/);
  assert.match(text, /Do not push any branch/);
  assert.match(text, /no secret/i);
  assert.match(text, /Card: https:\/\/boards\.example\.test\/cards\/1/);
  assert.doesNotMatch(text, /sk-runner/, 'the key is not in the prompt');
  assert.doesNotMatch(text, /already `card\/1-datasets`/);
  assert.match(text, /opens the PR/);
});

test('composeBrief tells an existing-head run to edit that branch in place and not open another PR', () => {
  const text = composeBrief({
    ...CLAIM,
    branch: 'agent/tenant-a-gke-retire-spoke',
    task: {
      ...CLAIM.task,
      existingHead: {
        branch: 'agent/tenant-a-gke-retire-spoke',
        number: 1272,
        url: 'https://github.com/example-org/canary-content/pull/1272',
      },
    },
  });
  assert.match(text, /already `agent\/tenant-a-gke-retire-spoke`/);
  assert.match(text, /pull request #1272/);
  assert.match(text, /normal push/);
  assert.match(text, /do not force-push/i);
  assert.doesNotMatch(text, /opens the PR/);
  assert.doesNotMatch(text, /sk-runner/);
});

test('coder turn budget: a 3600s job gets 1800 turns and a stale --max-turns 120 is replaced', () => {
  assert.equal(CODER_MAX_TURNS_HOUR, 1800);
  assert.equal(coderMaxTurns({ timeoutSeconds: 3600 }), 1800);
  assert.equal(coderMaxTurns({ timeoutMs: 3_600_000 }), 1800);
  assert.equal(coderMaxTurns({ timeoutSeconds: 600 }), 300);
  assert.equal(coderMaxTurns({ timeoutSeconds: 60 }), 120, 'short jobs keep the floor');
  assert.equal(coderMaxTurns({ timeoutSeconds: 100_000 }), 4000, 'ceiling');
  assert.equal(coderMaxTurns({ timeoutSeconds: 3600, env: { RUNNER_MAX_TURNS: '900' } }), 900);
  assert.equal(
    coderMaxTurns({ timeoutSeconds: 3600, env: { RUNNER_MAX_TURNS: '0' } }),
    1800,
    'invalid override falls back',
  );
  assert.equal(coderMaxTurns({ timeoutSeconds: 3600, env: { RUNNER_MAX_TURNS: '4001' } }), 1800);
  const fleet =
    'claude -p --permission-mode acceptEdits --max-turns 120 --output-format text --disallowedTools "Bash(git commit*),Bash(git push*),Bash(gh *)" --append-system-prompt-file {brief-file} "Carry out the brief in the appended system prompt."';
  const raised = applyClaudeMaxTurns(fleet, 1800);
  assert.match(raised, /--max-turns 1800/);
  assert.doesNotMatch(raised, /--max-turns 120/);
  assert.equal(raised.includes('blockerLoop'), false);
  assert.equal(applyClaudeMaxTurns('claude --max-turns=40 -p', 1800), 'claude --max-turns 1800 -p');
  const claim = { ...CLAIM, timeoutSeconds: 3600, llm: { ...CLAIM.llm, model: 'default' } };
  const prepared = prepareCoder({
    engine: 'claude',
    claim,
    command: fleet,
    repoDir: '/tmp/repo',
    baseEnv: { PATH: '/usr/bin', HOME: '/tmp', RUNNER_MAX_TURNS: '' },
    timeoutMs: 3_600_000 - 90_000,
  });
  assert.equal(
    prepared.maxTurns,
    1800,
    'claim timeout wins over the 90s coder margin and over --max-turns 120',
  );
  assert.match(prepared.command, /--max-turns 1800/);
  assert.equal(prepared.command.includes('blockerLoop'), false);
  assert.equal(prepared.env.ANTHROPIC_MODEL, 'default');
  assert.equal(prepared.env.AXLE_CLAUDE_MODEL, 'claude-sonnet-4-5');
  const pinned = prepareCoder({
    engine: 'claude',
    claim,
    command: fleet,
    repoDir: '/tmp/repo',
    baseEnv: { PATH: '/usr/bin', HOME: '/tmp', RUNNER_MAX_TURNS: '2400' },
    timeoutMs: 3_510_000,
  });
  assert.equal(pinned.maxTurns, 2400);
  assert.match(pinned.command, /--max-turns 2400/);
});

test('runCoder writes a modelPicker row that maps the alias default onto claude-sonnet-4-5', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-llm-cfg-'));
  const claim = { ...CLAIM, llm: { ...CLAIM.llm, model: 'default' } };
  const ran = runCoder({
    repoDir: repo,
    claim,
    command:
      "node -e \"require('fs').copyFileSync(process.env.CLAUDE_CONFIG_DIR+'/settings.json','settings.json')\"",
    env: coderEnv(claim, { PATH: process.env.PATH, HOME: os.tmpdir() }),
    timeoutMs: 20_000,
  });
  assert.equal(ran.status, 0, ran.stderrTail);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, 'settings.json'), 'utf8'));
  assert.equal(settings.model, 'default');
  assert.equal(settings.modelPicker.options[0].model, 'default');
  assert.equal(settings.modelPicker.options[0].behavesAs, 'claude-sonnet-4-5');
  assert.equal(settings.modelPicker.replaceBuiltInOptions, undefined);
  assert.equal(JSON.stringify(settings).includes('blockerLoop'), false);
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].type, 'command');
});

test('runners.llm.model=coding calls the hub gateway loopback and does not request LiteLLM alias coding', () => {
  const coding = { ...CLAIM, llm: { ...CLAIM.llm, model: 'coding' } };
  assert.throws(
    () =>
      prepareCoder({
        engine: 'claude',
        claim: coding,
        command: CLAUDE_DEFAULT,
        repoDir: '/tmp/repo',
        baseEnv: { PATH: process.env.PATH, HOME: '/tmp' },
        timeoutMs: 60_000,
      }),
    /hub gateway coding turn/,
  );
  const base = 'http://127.0.0.1:9';
  const claude = prepareCoder({
    engine: 'claude',
    claim: coding,
    command: CLAUDE_DEFAULT,
    repoDir: '/tmp/repo',
    baseEnv: {
      PATH: process.env.PATH,
      HOME: '/tmp',
      RUNNER_BOOTSTRAP_TOKEN: 'axr_secret',
      OPENAI_API_KEY: 'sk-old',
    },
    timeoutMs: 60_000,
    codingTurnBaseUrl: base,
  });
  assert.equal(claude.engine, 'claude');
  assert.match(claude.command, /^claude /);
  assert.equal(claude.env.ANTHROPIC_BASE_URL, base);
  assert.equal(claude.env.OPENAI_BASE_URL, `${base}/v1`);
  assert.equal(claude.env.ANTHROPIC_MODEL, CLAUDE_KNOWN_MODEL_ID);
  assert.equal(claude.env.OPENAI_MODEL, 'hub-gateway');
  assert.equal(claude.env.AXLE_CODING_TURN, 'gateway');
  assert.equal(claude.env.ANTHROPIC_AUTH_TOKEN, 'local');
  assert.equal(claude.env.OPENAI_API_KEY, 'local');
  assert.equal(claude.env.RUNNER_BOOTSTRAP_TOKEN, undefined);
  assert.notEqual(claude.env.OPENAI_API_KEY, CLAIM.llm.key);
  assert.equal(JSON.stringify(claude.env).includes('coding'), false);
  assert.equal(JSON.stringify(claude.env).includes('gemini'), false);
  assert.equal(claude.env.AXLE_CLAUDE_MODEL, CLAUDE_KNOWN_MODEL_ID);

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-coding-cfg-'));
  const ran = runCoder({
    repoDir: repo,
    claim: coding,
    command:
      "node -e \"require('fs').copyFileSync(process.env.CLAUDE_CONFIG_DIR+'/settings.json','settings.json')\"",
    env: claude.env,
    timeoutMs: 20_000,
  });
  assert.equal(ran.status, 0, ran.stderrTail);
  const settings = JSON.parse(fs.readFileSync(path.join(repo, 'settings.json'), 'utf8'));
  assert.equal(settings.model, undefined, 'no modelPicker row names alias coding');
  assert.equal(settings.modelPicker, undefined);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-coding-oc-'));
  const openclaw = prepareCoder({
    engine: 'openclaw',
    claim: coding,
    command: OPENCLAW_DEFAULT,
    repoDir: repo,
    baseEnv: { PATH: process.env.PATH, HOME: home, GH_TOKEN: 'ghs_zzz' },
    timeoutMs: 90_000,
    home,
    codingTurnBaseUrl: base,
  });
  assert.equal(openclaw.engine, 'openclaw');
  assert.equal(openclaw.vars.model, 'hub-gateway/hub-gateway');
  assert.equal(openclaw.env.AXLE_CODER_MODEL, 'hub-gateway/hub-gateway');
  assert.equal(openclaw.env.OPENAI_BASE_URL, `${base}/v1`);
  assert.equal(openclaw.env.OPENAI_API_KEY, 'local');
  assert.equal(openclaw.env.GH_TOKEN, undefined);
  assert.equal(openclaw.env.ANTHROPIC_MODEL, undefined);
  const cfg = JSON.parse(fs.readFileSync(openclaw.vars['config-file'], 'utf8'));
  assert.equal(cfg.agents.defaults.model.primary, 'hub-gateway/hub-gateway');
  assert.deepEqual(cfg.agents.defaults.model.fallbacks, []);
  assert.equal(cfg.models.providers['hub-gateway'].baseUrl, `${base}/v1`);
  assert.equal(cfg.models.providers['hub-gateway'].models[0].id, 'hub-gateway');
  assert.equal(cfg.models.providers.litellm, undefined);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
  assert.equal(cfg.models.providers['hub-gateway'].apiKey, '${OPENAI_API_KEY}');
  assert.doesNotMatch(JSON.stringify(cfg), /sk-runner/);
  assert.doesNotMatch(JSON.stringify(cfg), /gemini/);
  assert.doesNotMatch(JSON.stringify(cfg), /litellm\/coding/);
  const argv = parseCommand(openclaw.command, {
    ...openclaw.vars,
    'brief-file': path.join(home, 'brief.md'),
  });
  assert.equal(argv[argv.indexOf('--model') + 1], 'hub-gateway/hub-gateway');

  assert.equal(HUB_MODEL_ALIASES.includes('not-a-model'), false);
  assert.equal(claudeModelMapping('not-a-model'), null);
  assert.equal(claudeModelMapping('litellm/not-a-model'), null);
  const unknownClaim = { ...CLAIM, llm: { ...CLAIM.llm, model: 'not-a-model' } };
  const unknown = prepareCoder({
    engine: 'claude',
    claim: unknownClaim,
    command: CLAUDE_DEFAULT,
    repoDir: '/tmp/repo',
    baseEnv: { PATH: process.env.PATH, HOME: '/tmp' },
    timeoutMs: 60_000,
  });
  assert.match(unknown.command, /^claude /);
  assert.equal(unknown.env.ANTHROPIC_MODEL, 'not-a-model');
  assert.equal(
    unknown.env.AXLE_CLAUDE_MODEL,
    undefined,
    'an alias outside the list is not given a name Claude Code accepts',
  );
  const unknownRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-unknown-cfg-'));
  const unknownRan = runCoder({
    repoDir: unknownRepo,
    claim: unknownClaim,
    command:
      "node -e \"require('fs').copyFileSync(process.env.CLAUDE_CONFIG_DIR+'/settings.json','settings.json')\"",
    env: unknown.env,
    timeoutMs: 20_000,
  });
  assert.equal(unknownRan.status, 0, unknownRan.stderrTail);
  const unknownSettings = JSON.parse(
    fs.readFileSync(path.join(unknownRepo, 'settings.json'), 'utf8'),
  );
  assert.equal(unknownSettings.model, undefined);
  assert.equal(
    unknownSettings.modelPicker,
    undefined,
    'no modelPicker row, so Claude Code rejects the unmapped name',
  );
});

test('parseCommand: argv with quotes, {brief-file} placeholder substituted, no shell', () => {
  assert.deepEqual(
    parseCommand('claude -p --max-turns 40 --allowedTools "Read,Edit,Write" --brief {brief-file}', {
      'brief-file': '/tmp/brief.md',
    }),
    [
      'claude',
      '-p',
      '--max-turns',
      '40',
      '--allowedTools',
      'Read,Edit,Write',
      '--brief',
      '/tmp/brief.md',
    ],
  );
  assert.deepEqual(parseCommand("node -e 'process.exit(0)'"), ['node', '-e', 'process.exit(0)']);
  assert.throws(() => parseCommand(''), /empty/);
  assert.throws(() => parseCommand('a "unterminated'), /quote/);
});

test('runCoder + changedFiles + revertAll: a coder that writes outside OWNS is refused and the checkout is restored; one inside OWNS passes', () => {
  const { repo } = gitRepo();
  const bad = runCoder({
    repoDir: repo,
    claim: CLAIM,
    command: `node -e "require('fs').writeFileSync('README.md','pwned');require('fs').writeFileSync('datasets/projects/manifest.json','{\\"a\\":1}')"`,
    env: coderEnv(CLAIM, process.env),
    timeoutMs: 20_000,
  });
  assert.equal(bad.status, 0);
  const files = changedFiles(repo);
  assert.deepEqual(files.sort(), ['README.md', 'datasets/projects/manifest.json']);
  const check = checkChangedPaths(files, CLAIM.paths);
  assert.deepEqual(check, { ok: false, outside: ['README.md'] });
  revertAll(repo);
  assert.deepEqual(changedFiles(repo), [], 'checkout restored');
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), '# repo\n');
  const good = runCoder({
    repoDir: repo,
    claim: CLAIM,
    command: `node -e "require('fs').writeFileSync('datasets/projects/new.json','{}');require('fs').mkdirSync('datasets/projects/sub');require('fs').writeFileSync('datasets/projects/sub/x.txt','x')"`,
    env: coderEnv(CLAIM, process.env),
    timeoutMs: 20_000,
  });
  assert.equal(good.status, 0);
  const ok = changedFiles(repo);
  assert.deepEqual(
    ok.sort(),
    ['datasets/projects/new.json', 'datasets/projects/sub/x.txt'],
    'untracked files inside new directories are listed per file',
  );
  assert.equal(checkChangedPaths(ok, CLAIM.paths).ok, true);
  // the coder never sees the bootstrap token or the GitHub token, and does see the LiteLLM key
  const probe = runCoder({
    repoDir: repo,
    claim: CLAIM,
    command: `node -e "console.log(JSON.stringify({b:process.env.RUNNER_BOOTSTRAP_TOKEN||null,g:process.env.GH_TOKEN||null,k:process.env.OPENAI_API_KEY,u:process.env.OPENAI_BASE_URL}))"`,
    env: coderEnv(CLAIM, { ...process.env, RUNNER_BOOTSTRAP_TOKEN: 'axr_a_b', GH_TOKEN: 'ghs_c' }),
    timeoutMs: 20_000,
  });
  assert.deepEqual(JSON.parse(probe.stdout.trim()), {
    b: null,
    g: null,
    k: CLAIM.llm.key,
    u: 'http://llm-proxy.platform.svc.cluster.local:4000/v1',
  });
  // timeout -> non-zero status and timedOut
  const slow = runCoder({
    repoDir: repo,
    claim: CLAIM,
    command: 'node -e "setTimeout(()=>{},5000)"',
    env: coderEnv(CLAIM, process.env),
    timeoutMs: 300,
  });
  assert.equal(slow.timedOut, true);
  assert.notEqual(slow.status, 0);
});

test('composeReport: PR body carries the brief summary, verify steps, touched files, spend vs budget and the card', () => {
  const body = composeReport({
    claim: CLAIM,
    touched: ['datasets/projects/manifest.json'],
    spendUsd: 2.31,
    coder: { status: 0, timedOut: false, stdoutTail: 'done\n' },
  });
  assert.match(body, /^From card C50\./);
  assert.match(body, /## Runner report \(llm\)/);
  assert.match(body, /Brief: Write datasets\/projects\/manifest\.json/);
  assert.match(body, /Files: `datasets\/projects\/manifest\.json`/);
  assert.match(
    body,
    /Verify \(from the card\):\n- \[ \] manifest validates\n- \[ \] duckdb reads it/,
  );
  assert.match(body, /Spend: USD 2\.31 of 6 \(LiteLLM key `runner-0123abcd`\)/);
  assert.match(body, /Card: https:\/\/boards\.example\.test\/cards\/1/);
  assert.doesNotMatch(body, /sk-runner/);
  const unknown = composeReport({
    claim: CLAIM,
    touched: [],
    spendUsd: null,
    coder: { status: 1, timedOut: true, stdoutTail: 'x' },
  });
  assert.match(unknown, /Spend: unknown/);
  assert.match(unknown, /Coder: timed out/);
});

test('composeReport: a coding alias reports spend as unknown (subscription sign-in)', () => {
  const coding = composeReport({
    claim: { ...CLAIM, llm: { ...CLAIM.llm, model: 'coding' } },
    touched: [],
    spendUsd: 0,
    coder: { status: 0, timedOut: false, stdoutTail: '' },
  });
  const codingSpend = coding.split('\n').find((line) => line.startsWith('Spend:'));
  assert.match(codingSpend, /^Spend: unknown \(subscription sign-in\)/);
  assert.doesNotMatch(codingSpend, /USD/);
  const routed = composeReport({
    claim: { ...CLAIM, llm: { ...CLAIM.llm, model: 'litellm/coding' } },
    touched: [],
    spendUsd: null,
    coder: { status: 0, timedOut: false, stdoutTail: '' },
  });
  const routedSpend = routed.split('\n').find((line) => line.startsWith('Spend:'));
  assert.match(routedSpend, /^Spend: unknown \(subscription sign-in\)/);
  assert.doesNotMatch(routedSpend, /USD/);
  const metered = composeReport({
    claim: CLAIM,
    touched: [],
    spendUsd: 2.31,
    coder: { status: 0, timedOut: false, stdoutTail: '' },
  });
  assert.match(metered, /Spend: USD 2\.31 of 6/);
});

test('checkShrunkFiles: a coder that guts a tracked file is caught against HEAD; allowShrink (true or globs), new and deleted files pass', () => {
  const { repo } = gitRepo();
  const big = 'column,type\n'.repeat(1000);
  fs.writeFileSync(path.join(repo, 'datasets/projects/schema.csv'), big);
  spawnSync('git', ['add', '-A'], { cwd: repo });
  spawnSync(
    'git',
    ['-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '-m', 'schema'],
    { cwd: repo },
  );
  fs.writeFileSync(path.join(repo, 'datasets/projects/schema.csv'), 'PLACEHOLDER');
  fs.writeFileSync(path.join(repo, 'datasets/projects/new.json'), '');
  fs.rmSync(path.join(repo, 'README.md'));
  const files = changedFiles(repo);
  const r = checkShrunkFiles(repo, files);
  assert.equal(r.ok, false);
  assert.deepEqual(
    r.violations.map((v) => v.file),
    ['datasets/projects/schema.csv'],
  );
  assert.match(r.violations[0].why, /replace 12000 bytes with placeholder content/);
  assert.equal(checkShrunkFiles(repo, files, { allowShrink: true }).ok, true);
  assert.equal(checkShrunkFiles(repo, files, { allowShrink: ['datasets/**'] }).ok, true);
  assert.equal(checkShrunkFiles(repo, files, { allowShrink: ['wiki/**'] }).ok, false);
  fs.writeFileSync(path.join(repo, 'datasets/projects/schema.csv'), big.slice(0, 1000));
  assert.match(
    checkShrunkFiles(repo, files).violations[0].why,
    /shrink it from 12000 to 1000 bytes/,
  );
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  fs.writeFileSync(path.join(repo, 'datasets/projects/schema.csv'), big + 'id,int\n');
  assert.equal(checkShrunkFiles(repo, files).ok, true);
});

test('splitChangedPaths and revertPaths keep in-scope edits and drop the rest', () => {
  const { repo } = gitRepo();
  fs.writeFileSync(path.join(repo, 'datasets/projects/manifest.json'), '{"a":1}\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'pwned\n');
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'out\n');
  const files = changedFiles(repo);
  const split = splitChangedPaths(files, CLAIM.paths);
  assert.deepEqual(split.inside, ['datasets/projects/manifest.json']);
  assert.deepEqual(split.outside.sort(), ['README.md', 'notes.txt']);
  assert.equal(split.ok, false);
  revertPaths(repo, split.outside);
  assert.deepEqual(changedFiles(repo), ['datasets/projects/manifest.json']);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), '# repo\n');
  assert.equal(fs.existsSync(path.join(repo, 'notes.txt')), false);
});

test('llmFinish keeps a timeout that already has work, and drops a clean timeout', () => {
  assert.deepEqual(llmFinish({ timedOut: true, status: 124, keepCount: 2 }), {
    action: 'partial',
    reason: 'timeout',
  });
  assert.deepEqual(llmFinish({ timedOut: true, status: 124, keepCount: 0, checkpoint: true }), {
    action: 'partial',
    reason: 'timeout',
  });
  assert.deepEqual(llmFinish({ timedOut: true, status: 124, keepCount: 0 }), {
    action: 'fail',
    reason: 'timeout',
  });
  assert.deepEqual(llmFinish({ status: 0, keepCount: 1 }), { action: 'succeed' });
  assert.deepEqual(llmFinish({ status: 0, keepCount: 0 }), {
    action: 'fail',
    reason: 'no-changes',
  });
  assert.deepEqual(llmFinish({ status: 1, keepCount: 1 }), { action: 'partial', reason: 'exit' });
  assert.equal(checkpointIntervalMs({}), 180_000);
  assert.equal(checkpointIntervalMs({ RUNNER_CHECKPOINT_SECONDS: '45' }), 45_000);
  assert.equal(checkpointIntervalMs({ RUNNER_CHECKPOINT_SECONDS: '10' }), 180_000);
});

test('composeBrief tells the coder to continue a checkpoint and to stay inside the paths without a full revert', () => {
  const text = composeBrief({ ...CLAIM, task: { ...CLAIM.task, continuing: true } });
  assert.match(text, /left out of the commit/);
  assert.match(text, /continue from them/i);
  assert.match(text, /timeout checkpoint/);
  const fresh = composeBrief({ ...CLAIM, task: { ...CLAIM.task, resume: false } });
  assert.match(fresh, /fresh branch/);
  assert.doesNotMatch(fresh, /continue from them/i);
});

test('composeReport names dropped paths and a partial checkpoint', () => {
  const body = composeReport({
    claim: CLAIM,
    touched: ['datasets/projects/manifest.json'],
    spendUsd: 1,
    coder: { status: 124, timedOut: true },
    dropped: ['charts/x.yaml'],
    partial: true,
  });
  assert.match(body, /Dropped \(outside OWNS or repo policy/);
  assert.match(body, /charts\/x\.yaml/);
  assert.match(body, /checkpoint of partial work/);
  assert.match(body, /Nothing here is merged/);
});

test('runCoderWatched invokes onCheckpoint while the coder is still running', async () => {
  const { repo } = gitRepo();
  let ticks = 0;
  const result = await runCoderWatched({
    repoDir: repo,
    claim: CLAIM,
    command: 'node -e "setTimeout(() => {}, 1600)"',
    env: coderEnv(CLAIM, process.env),
    timeoutMs: 8000,
    checkpointEveryMs: 1000,
    onCheckpoint: async () => {
      ticks += 1;
    },
  });
  assert.equal(result.status, 0);
  assert.equal(result.timedOut, false);
  assert.ok(ticks >= 1, `expected a checkpoint tick, got ${ticks}`);
});

test('composeBrief tells the coder that placeholder or truncated rewrites fail the run', () => {
  assert.match(composeBrief(CLAIM), /Never replace a file with a placeholder/);
});

test('composeBrief tells the coder to make an in-scope edit before spending the run reading', () => {
  assert.match(composeBrief(CLAIM), /first in-scope edit within the first few turns/);
});

test('parseCommand keeps {brief} as one argv element when the brief has spaces and quotes', () => {
  const argv = parseCommand('claude -p {brief}', {
    brief: 'Add the column.\nDo not "truncate" it.',
  });
  assert.deepEqual(argv, ['claude', '-p', 'Add the column.\nDo not "truncate" it.']);
});

test('composeBrief tells the coder the runner runs the command VERIFY lines, and composeReport checks off the ones it ran', () => {
  const claim = {
    ...CLAIM,
    task: { ...CLAIM.task, verify: ['manifest validates', 'cd datasets && npm ci && npm test'] },
  };
  const text = composeBrief(claim);
  assert.match(text, /runner runs each command VERIFY line itself, in order/);
  assert.match(text, /non-zero exit fails the job with no commit and no pull request/);
  assert.match(text, /`cd datasets && npm ci && npm test`/);
  assert.doesNotMatch(
    composeBrief(CLAIM),
    /runner runs each command VERIFY line/,
    'prose-only VERIFY keeps the old rules',
  );

  const body = composeReport({
    claim,
    touched: ['datasets/projects/manifest.json'],
    spendUsd: 1.5,
    coder: { status: 0 },
    verifyRan: ['cd datasets && npm ci && npm test'],
  });
  assert.match(body, /- \[ \] manifest validates/);
  assert.match(body, /- \[x\] cd datasets && npm ci && npm test/);
  assert.match(body, /The runner ran the checked command lines above after the coder exited\./);
  const none = composeReport({ claim, touched: [], spendUsd: null, coder: { status: 0 } });
  assert.match(none, /- \[ \] manifest validates/);
  assert.doesNotMatch(none, /- \[x\]/);
});

test('composeBrief says the runner installed VERIFY dependencies before the coder when npm ci is present', () => {
  const withCi = composeBrief({
    ...CLAIM,
    task: { ...CLAIM.task, verify: ['cd datasets && npm ci && npm test'] },
  });
  assert.match(
    withCi,
    /The runner installed the dependencies of datasets before the coder started/,
  );
  assert.match(withCi, /so `node --test` works on their test files/);
  assert.match(withCi, /do not run package installs/);

  const testOnly = composeBrief({
    ...CLAIM,
    task: { ...CLAIM.task, verify: ['npm test'] },
  });
  assert.doesNotMatch(testOnly, /installed the dependencies/);
  assert.match(testOnly, /do not run package installs/);

  const none = composeBrief(CLAIM);
  assert.doesNotMatch(none, /installed the dependencies/);
  assert.match(none, /Do not run package installs/);
});

test('withCoderTail: a failure carries the coder stdout tail, stays within the byte cap and keeps the message first (P1a)', () => {
  const msg = 'coder timed out after 1410 s';
  const out = withCoderTail(msg, 'line one\nline two\n\nline three\n', {
    lines: 60,
    maxBytes: 2048,
  });
  assert.ok(out.startsWith(msg));
  assert.match(out, /--- coder stdout \(last 3 lines\) ---\nline one\nline two\nline three$/);
  // A long tail is cut from the front and the whole error never exceeds the cap.
  const long = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(50)}`).join('\n');
  const capped = withCoderTail(msg, long, { lines: 60, maxBytes: 2048 });
  assert.ok(capped.length <= 2048);
  assert.ok(capped.startsWith(msg));
  assert.match(capped, /--- coder stdout \(last 60 lines\) ---/);
  assert.ok(capped.endsWith(`line 199 ${'x'.repeat(50)}`));
  // No tail: the plain message, unchanged.
  assert.equal(withCoderTail(msg, '', {}), msg);
  assert.equal(withCoderTail(msg, '\n  \n', {}), msg);
  // No room under the cap: the message wins and the tail is dropped.
  assert.equal(withCoderTail('m'.repeat(2040), 'tail', { maxBytes: 2048 }), 'm'.repeat(2040));
});

test('openclaw model env builder does not assign sonnet', () => {
  const src = fs.readFileSync(new URL('../src/llm.mjs', import.meta.url), 'utf8');
  const start = src.indexOf('function openclawModelEnv');
  const end = src.indexOf('function claudeModelEnv');
  assert.ok(start >= 0 && end > start);
  assert.doesNotMatch(src.slice(start, end), /sonnet/);
});

test('prepareCoder openclaw writes a keyless config, a state dir under HOME, and refuses git commit, git push, and gh', () => {
  const { repo } = gitRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-oc-'));
  const parentPath = process.env.PATH;
  const prepared = prepareCoder({
    engine: 'openclaw',
    claim: { ...CLAIM, llm: { ...CLAIM.llm, model: 'default' } },
    command: OPENCLAW_DEFAULT,
    repoDir: repo,
    baseEnv: { PATH: parentPath, HOME: home, ANTHROPIC_MODEL: 'sonnet' },
    timeoutMs: 90_000,
    home,
  });
  assert.equal(prepared.engine, 'openclaw');
  assert.equal(prepared.vars.model, 'litellm/default');
  assert.equal(prepared.vars['timeout-seconds'], '90');
  assert.equal(prepared.vars['state-dir'], path.join(home, 'openclaw', 'state'));
  assert.equal(fs.statSync(prepared.vars['state-dir']).isDirectory(), true);
  const cfg = JSON.parse(fs.readFileSync(prepared.vars['config-file'], 'utf8'));
  assert.equal(cfg.agents.defaults.model.primary, 'litellm/default');
  assert.equal(cfg.agents.defaults.subagents, undefined, 'flag off leaves the child policy unset');
  assert.equal(cfg.models.providers.litellm.api, 'openai-completions');
  assert.equal(cfg.models.providers.litellm.models[0].id, 'default');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
  assert.equal(cfg.models.providers.litellm.apiKey, '${OPENAI_API_KEY}');
  assert.equal(cfg.models.providers.litellm.agentRuntime.id, 'openclaw');
  assert.equal(cfg.acp.enabled, false);
  assert.deepEqual(cfg.plugins.deny, ['codex']);
  assert.deepEqual(cfg.tools.exec.pathPrepend, [path.join(home, 'openclaw', 'bin')]);
  assert.doesNotMatch(JSON.stringify(cfg), /sk-runner/);
  assert.equal(prepared.env.ANTHROPIC_MODEL, undefined);
  assert.ok(prepared.env.PATH.startsWith(path.join(home, 'openclaw', 'bin')));
  assert.equal(
    process.env.PATH,
    parentPath,
    'the parent PATH is left alone so the runner can still commit',
  );
  const argv = parseCommand(prepared.command, {
    ...prepared.vars,
    'brief-file': path.join(home, 'brief.md'),
  });
  assert.deepEqual(argv.slice(0, 3), ['openclaw', 'agent', 'exec']);
  assert.equal(argv[argv.indexOf('--model') + 1], 'litellm/default');
  assert.equal(argv[argv.indexOf('--state-dir') + 1], prepared.vars['state-dir']);
  assert.equal(argv.includes('--max-turns'), false);
  assert.equal(argv.includes('--disallowedTools'), false);
  assert.equal(argv.includes('--local'), false);
  const spawn = (args) =>
    spawnSync(args[0], args.slice(1), { cwd: repo, env: prepared.env, encoding: 'utf8' });
  assert.equal(spawn(['git', 'commit', '-m', 'nope']).status, 126);
  assert.equal(spawn(['git', '-c', 'user.email=a@b.c', 'commit', '-m', 'nope']).status, 126);
  assert.equal(spawn(['git', 'push']).status, 126);
  assert.equal(spawn(['gh', 'pr', 'create']).status, 126);
  assert.equal(spawn(['git', 'status', '--porcelain']).status, 0);
  const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-cl-'));
  const claude = prepareCoder({
    engine: 'claude',
    claim: CLAIM,
    command: CLAUDE_DEFAULT,
    repoDir: repo,
    baseEnv: { PATH: '/usr/bin', HOME: claudeHome },
    timeoutMs: 1000,
    home: claudeHome,
  });
  assert.equal(claude.engine, 'claude');
  assert.equal(claude.env.ANTHROPIC_MODEL, 'coder');
  assert.equal(fs.existsSync(path.join(claudeHome, 'openclaw')), false);
});

test('F2: the rendered coder config sets child depth 1 on the job model when the flag is on', () => {
  const { repo } = gitRepo();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-oc-child-'));
  const prepared = prepareCoder({
    engine: 'openclaw',
    claim: { ...CLAIM, llm: { ...CLAIM.llm, model: 'default' } },
    command: OPENCLAW_DEFAULT,
    repoDir: repo,
    baseEnv: { PATH: process.env.PATH, HOME: home },
    timeoutMs: 90_000,
    home,
    childScope: true,
  });
  const cfg = JSON.parse(fs.readFileSync(prepared.vars['config-file'], 'utf8'));
  assert.equal(cfg.agents.defaults.subagents.maxSpawnDepth, 1);
  assert.equal(cfg.agents.defaults.subagents.model, 'litellm/default');
  assert.equal(cfg.agents.defaults.model.primary, cfg.agents.defaults.subagents.model);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
  assert.equal(cfg.models.providers.litellm.apiKey, '${OPENAI_API_KEY}');
});

// hub-card-report.v1 (HAK-PM PM2): the coder's `.axle/report.md` is read, redacted, capped and taken out of the checkout.
const RUN_REPORT = [
  'Wrote the manifest with the agreed columns.',
  '',
  '### Done',
  '- datasets/projects/manifest.json',
  '### Verified',
  '- node --test: 3 pass',
  '### Learned',
  '- the manifest reader needs a trailing newline (source: datasets/README.md)',
  '- token seen in a log: ghp_EXAMPLE0000000000000000000000000000',
  '### Next',
  '- none',
  'RESULT: PASS manifest written',
].join('\r\n');

test('takeRunReport: reads, redacts and removes an untracked .axle/report.md so it is never committed or path-checked', () => {
  const { repo } = gitRepo();
  fs.mkdirSync(path.join(repo, '.axle'));
  fs.writeFileSync(path.join(repo, '.axle/report.md'), RUN_REPORT);
  fs.writeFileSync(path.join(repo, 'datasets/projects/manifest.json'), '{"a":1}\n');
  const text = takeRunReport(repo);
  assert.match(text, /^Wrote the manifest/);
  assert.match(text, /### Learned\n- the manifest reader/);
  assert.doesNotMatch(text, /\r/);
  assert.doesNotMatch(text, /ghp_EXAMPLE/, 'redacted');
  assert.match(text, /\[REDACTED\]/);
  assert.equal(fs.existsSync(path.join(repo, '.axle')), false, 'file and empty dir removed');
  assert.deepEqual(changedFiles(repo), ['datasets/projects/manifest.json']);
  assert.equal(checkChangedPaths(changedFiles(repo), CLAIM.paths).ok, true);
});

test('takeRunReport: none, a symlink, an unchanged tracked file, and the byte cap', () => {
  const { repo } = gitRepo();
  assert.equal(takeRunReport(repo), null, 'no file: null');
  fs.mkdirSync(path.join(repo, '.axle'));
  fs.symlinkSync('/etc/hosts', path.join(repo, '.axle/report.md'));
  assert.equal(takeRunReport(repo), null, 'a symlink is removed, never read');
  assert.deepEqual(changedFiles(repo), []);
  fs.mkdirSync(path.join(repo, '.axle'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.axle/report.md'), 'committed notes\n');
  const g = (...a) =>
    spawnSync('git', a, {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
    });
  g('add', '-A');
  g('-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '-m', 'notes');
  assert.equal(takeRunReport(repo), null, 'tracked and unchanged: not a run report');
  assert.equal(fs.readFileSync(path.join(repo, '.axle/report.md'), 'utf8'), 'committed notes\n');
  fs.writeFileSync(
    path.join(repo, '.axle/report.md'),
    `${'é'.repeat(RUN_REPORT_MAX_BYTES)}\nRESULT: PASS`,
  );
  const capped = takeRunReport(repo);
  assert.ok(Buffer.byteLength(capped, 'utf8') <= RUN_REPORT_MAX_BYTES);
  assert.doesNotMatch(capped, /�/, 'no split character');
  assert.equal(
    fs.readFileSync(path.join(repo, '.axle/report.md'), 'utf8'),
    'committed notes\n',
    'tracked file restored to HEAD',
  );
  assert.deepEqual(changedFiles(repo), []);
});

function gitAt(repo, args) {
  const r = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.status !== 0) throw new Error(r.stderr || `git ${args.join(' ')} failed`);
  return r.stdout;
}

test('changedFiles lists files a checkpoint already committed against the base', () => {
  const { repo } = gitRepo();
  gitAt(repo, ['checkout', '-q', '-b', 'card/1-datasets']);
  fs.writeFileSync(path.join(repo, 'datasets/projects/manifest.json'), '{"checkpoint":true}\n');
  fs.writeFileSync(path.join(repo, 'datasets/projects/checkpoint.json'), '{}\n');
  gitAt(repo, ['add', '-A']);
  gitAt(repo, ['commit', '-q', '-m', 'checkpoint']);
  assert.deepEqual(changedFiles(repo), [], 'a clean worktree has nothing in git status');
  assert.deepEqual(changedFiles(repo, { base: 'main' }).sort(), [
    'datasets/projects/checkpoint.json',
    'datasets/projects/manifest.json',
  ]);
});

test('changedFiles merges uncommitted files with files committed since the base, once each', () => {
  const { repo } = gitRepo();
  gitAt(repo, ['checkout', '-q', '-b', 'card/1-datasets']);
  fs.writeFileSync(path.join(repo, 'datasets/projects/checkpoint.json'), '{"from":"commit"}\n');
  gitAt(repo, ['add', '-A']);
  gitAt(repo, ['commit', '-q', '-m', 'checkpoint']);
  fs.writeFileSync(path.join(repo, 'datasets/projects/checkpoint.json'), '{"from":"both"}\n');
  fs.writeFileSync(path.join(repo, 'datasets/projects/manifest.json'), '{"open":true}\n');
  fs.writeFileSync(path.join(repo, 'datasets/projects/untracked.json'), '{}\n');
  assert.deepEqual(changedFiles(repo, { base: 'main' }).sort(), [
    'datasets/projects/checkpoint.json',
    'datasets/projects/manifest.json',
    'datasets/projects/untracked.json',
  ]);
  assert.deepEqual(
    changedFiles(repo, { base: 'no-such-base' }).sort(),
    changedFiles(repo).sort(),
    'a missing base ref falls back to the uncommitted list',
  );
});

test('a checkpoint does not stage the coder report, and composeReport carries its follow-up', () => {
  const { repo } = gitRepo();
  fs.mkdirSync(path.join(repo, '.axle'));
  const followUp = [
    'Docs are updated.',
    '',
    '### Next',
    '- a person should add the notes file that sits outside the runner path policy',
    'RESULT: PASS docs',
  ].join('\n');
  fs.writeFileSync(path.join(repo, '.axle/report.md'), `${followUp}\n`);
  fs.writeFileSync(path.join(repo, 'docs.txt'), 'docs\n');
  gitAt(repo, stageWorktreeArgs());
  const staged = gitAt(repo, ['diff', '--cached', '--name-only']);
  assert.deepEqual(staged.trim().split('\n').filter(Boolean), ['docs.txt']);
  assert.equal(
    gitAt(repo, ['status', '--porcelain=v1', '--', RUN_REPORT_PATH]).trim().startsWith('??'),
    true,
  );
  assert.deepEqual(omitRunReport(['docs.txt', RUN_REPORT_PATH, 'docs.txt']), [
    'docs.txt',
    'docs.txt',
  ]);
  const body = composeReport({
    claim: CLAIM,
    touched: ['docs.txt'],
    spendUsd: 1,
    coder: { status: 0 },
    runReport: followUp,
  });
  assert.match(
    body,
    /### Next\n- a person should add the notes file that sits outside the runner path policy/,
  );
  assert.equal(coderRunReport(followUp), followUp);
  assert.equal(coderRunReport('  '), null);
});

test('takeRunReport: a directory that is not a git checkout is treated as untracked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-report-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.axle'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.axle/report.md'), RUN_REPORT);
  const text = takeRunReport(repo);
  assert.match(text, /^Wrote the manifest/);
  assert.match(text, /RESULT: PASS manifest written$/);
  assert.match(text, /\[REDACTED\]/);
  assert.equal(
    fs.existsSync(path.join(repo, '.axle')),
    false,
    'the file and its empty directory are gone',
  );
  assert.equal(takeRunReport(repo), null, 'a second read finds nothing');
});

test('S301 composeBrief: playbooks are strictly off by default and unchanged when disabled', () => {
  const baseline = composeBrief(CLAIM, { env: {} });
  assert.doesNotMatch(baseline, /^## Playbooks/m);
  assert.equal(composeBrief(CLAIM), baseline, 'default call leaves output unchanged');

  const bugClaim = {
    ...CLAIM,
    task: {
      ...CLAIM.task,
      playbook: 'bug-fix',
      brief: 'Playbook: bug-fix\nFix the manifest crash on empty rows.',
    },
  };
  const offWithCardLine = composeBrief(bugClaim, { env: {} });
  assert.doesNotMatch(
    offWithCardLine,
    /^## Playbooks/m,
    'Playbook: line alone does not inject while switch is off (PRD N1)',
  );

  for (const val of ['', 'false', '0', '1', 'TRUE', 'yes']) {
    assert.equal(
      composeBrief(CLAIM, { env: { SF_PLAYBOOKS: val } }),
      baseline,
      `SF_PLAYBOOKS=${JSON.stringify(val)} stays off`,
    );
  }
  assert.equal(
    composeBrief(CLAIM, { playbooksEnabled: false, env: { SF_PLAYBOOKS: 'true' } }),
    baseline,
    'explicit playbooksEnabled: false overrides env',
  );
});

test('S301 composeBrief: switch on appends a bounded playbook block and tailors bug-fix repro-first', () => {
  const enabledByOpt = composeBrief(CLAIM, { playbooksEnabled: true, env: {} });
  const enabledByEnv = composeBrief(CLAIM, { env: { SF_PLAYBOOKS: 'true' } });
  assert.equal(enabledByOpt, enabledByEnv);

  const blockStart = enabledByOpt.indexOf('\n## Playbooks');
  assert.ok(blockStart > 0, 'playbook section appended');
  const block = enabledByOpt.slice(blockStart + 1);
  assert.ok(
    Buffer.byteLength(block, 'utf8') <= PLAYBOOK_BLOCK_MAX_BYTES,
    `playbook block (${Buffer.byteLength(block, 'utf8')} B) stays within ${PLAYBOOK_BLOCK_MAX_BYTES} B`,
  );
  assert.match(block, /repro/i);
  assert.match(block, /failing.*test.*first/i);
  assert.match(block, /runtime verify/i);
  assert.match(block, /clean up.*process.*temp/i);
  assert.match(block, /blast radius/i);
  assert.match(block, /callers.*outside/i);
  assert.match(block, /handoff note/i);
  assert.match(block, /checkpoint/i);

  // Card Playbook: line and task.playbook detection
  assert.equal(parsePlaybookKind(CLAIM), null);
  assert.equal(
    parsePlaybookKind({
      ...CLAIM,
      task: { ...CLAIM.task, brief: 'Playbook: bug-fix\nFix null deref.' },
    }),
    'bug-fix',
  );
  assert.equal(
    parsePlaybookKind({
      ...CLAIM,
      body: 'Class: b\nPlaybook: refactor\nCard: https://boards.example.test/cards/1',
    }),
    'refactor',
  );
  assert.equal(
    parsePlaybookKind({
      ...CLAIM,
      task: { ...CLAIM.task, playbook: 'bug' },
    }),
    'bug',
  );
  assert.equal(
    parsePlaybookKind({
      ...CLAIM,
      task: { ...CLAIM.task, playbook: 'bug-fix\n## injected' },
    }),
    null,
    'malformed task.playbook is rejected',
  );

  // Bug-fix cards highlight repro-first as the leading mandatory step
  for (const bugClaim of [
    { ...CLAIM, task: { ...CLAIM.task, brief: 'Playbook: bug-fix\nFix crash.' } },
    { ...CLAIM, task: { ...CLAIM.task, playbook: 'bug' } },
    { ...CLAIM, body: 'Class: b\nPlaybook: bug-fix\n' },
  ]) {
    const out = composeBrief(bugClaim, { playbooksEnabled: true, env: {} });
    const pb = out.slice(out.indexOf('## Playbooks'));
    assert.match(pb, /^## Playbooks \((?:bug-fix|bug)\)/);
    assert.match(pb, /Repro first \(bug-fix\)/);
    assert.match(pb, /failing test.*before editing production code/i);
    assert.ok(Buffer.byteLength(pb, 'utf8') <= PLAYBOOK_BLOCK_MAX_BYTES);
  }

  // Feature and refactor playbooks are named and stay bounded
  const feature = composeBrief(
    { ...CLAIM, task: { ...CLAIM.task, brief: 'Playbook: feature\nAdd endpoint.' } },
    { playbooksEnabled: true, env: {} },
  );
  assert.match(feature, /^## Playbooks \(feature\)/m);
  assert.ok(
    Buffer.byteLength(feature.slice(feature.indexOf('## Playbooks')), 'utf8') <=
      PLAYBOOK_BLOCK_MAX_BYTES,
  );

  const refactor = composeBrief(
    { ...CLAIM, task: { ...CLAIM.task, brief: 'Playbook: refactor\nExtract helper.' } },
    { playbooksEnabled: true, env: {} },
  );
  assert.match(refactor, /^## Playbooks \(refactor\)/m);
  assert.ok(
    Buffer.byteLength(refactor.slice(refactor.indexOf('## Playbooks')), 'utf8') <=
      PLAYBOOK_BLOCK_MAX_BYTES,
  );
});

test('S301 composeBrief: brief size limit still holds with a large brief and playbook block enabled', () => {
  const bigAscii = {
    ...CLAIM,
    task: {
      ...CLAIM.task,
      brief: `Playbook: bug-fix\n${'x'.repeat(COMPOSED_BRIEF_MAX_BYTES + 4000)}`,
    },
  };
  const capped = composeBrief(bigAscii, { playbooksEnabled: true, env: {} });
  assert.ok(
    Buffer.byteLength(capped, 'utf8') <= COMPOSED_BRIEF_MAX_BYTES,
    `expected <= ${COMPOSED_BRIEF_MAX_BYTES}, got ${Buffer.byteLength(capped, 'utf8')}`,
  );
  assert.match(capped, /\[brief truncated\]/);
  assert.match(capped, /## Rules/);
  assert.match(capped, /## Playbooks \(bug-fix\)/);
  assert.match(capped, /Repro first \(bug-fix\)/);
  assert.match(capped, /Blast radius/i);
  assert.match(capped, /Handoff note/i);

  // Multi-byte UTF-8 truncation never splits a code point
  const bigUtf8 = {
    ...CLAIM,
    task: {
      ...CLAIM.task,
      brief: `Playbook: bug-fix\n${'é'.repeat(COMPOSED_BRIEF_MAX_BYTES)}`,
    },
  };
  const cappedUtf8 = composeBrief(bigUtf8, { playbooksEnabled: true, env: {} });
  assert.ok(Buffer.byteLength(cappedUtf8, 'utf8') <= COMPOSED_BRIEF_MAX_BYTES);
  assert.doesNotMatch(cappedUtf8, /\uFFFD/, 'no split UTF-8 character');
  assert.match(cappedUtf8, /## Playbooks \(bug-fix\)/);

  // Tight custom maxBytes cap still holds even when rules alone exceed it
  const tight = composeBrief(CLAIM, { playbooksEnabled: true, env: {}, maxBytes: 512 });
  assert.ok(Buffer.byteLength(tight, 'utf8') <= 512);
});

test('S301 runCoder propagates SF_PLAYBOOKS from env into the written brief file', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-llm-pb-'));
  try {
    const off = runCoder({
      repoDir: repo,
      claim: CLAIM,
      command:
        "node -e \"const fs=require('fs');fs.copyFileSync(process.argv[1],'brief-off.md')\" {brief-file}",
      env: coderEnv(CLAIM, { PATH: process.env.PATH, HOME: os.tmpdir() }),
      timeoutMs: 20_000,
    });
    assert.equal(off.status, 0, off.stderrTail);
    assert.doesNotMatch(fs.readFileSync(path.join(repo, 'brief-off.md'), 'utf8'), /^## Playbooks/m);

    const on = runCoder({
      repoDir: repo,
      claim: { ...CLAIM, task: { ...CLAIM.task, playbook: 'bug-fix' } },
      command:
        "node -e \"const fs=require('fs');fs.copyFileSync(process.argv[1],'brief-on.md')\" {brief-file}",
      env: coderEnv(CLAIM, { PATH: process.env.PATH, HOME: os.tmpdir(), SF_PLAYBOOKS: 'true' }),
      timeoutMs: 20_000,
    });
    assert.equal(on.status, 0, on.stderrTail);
    const briefOn = fs.readFileSync(path.join(repo, 'brief-on.md'), 'utf8');
    assert.match(briefOn, /^## Playbooks \(bug-fix\)/m);
    assert.ok(Buffer.byteLength(briefOn, 'utf8') <= COMPOSED_BRIEF_MAX_BYTES);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveExecutable and assertCoderBinary fail fast with an actionable message when the coder binary is missing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-bin-'));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-empty-'));
  try {
    // A directory matching the binary name on PATH must not count as an executable.
    fs.mkdirSync(path.join(dir, 'claude'));
    assert.equal(resolveExecutable(CLAUDE_DEFAULT, dir), null);
    assert.throws(
      () => assertCoderBinary(CLAUDE_DEFAULT, { pathEnv: dir, engine: 'claude' }),
      (err) => {
        assert.equal(err.code, 'CODER_BINARY_MISSING');
        assert.match(err.message, /OpenClaw/i);
        assert.match(err.message, /runners\.llm\.coderCommand/);
        assert.match(err.message, /CODER_NPM_PACKAGE/);
        return true;
      },
    );
    assert.throws(
      () => assertCoderBinary('custom-coder --flag', { pathEnv: dir }),
      (err) => {
        assert.equal(err.code, 'CODER_BINARY_MISSING');
        assert.match(err.message, /coder binary "custom-coder" not found on PATH/);
        return true;
      },
    );
    const missingAbs = path.join(dir, 'missing-bin');
    assert.equal(resolveExecutable(`${missingAbs} --flag`, dir), null);
    assert.throws(
      () => assertCoderBinary(`${missingAbs} --flag`, { pathEnv: dir }),
      (err) => err.code === 'CODER_BINARY_MISSING' && err.message.includes(missingAbs),
    );
    // Repo-relative paths resolve against repoDir after cloning, so pre-clone check allows them.
    assert.equal(assertCoderBinary('./bin/wrapper --flag', { pathEnv: dir }), './bin/wrapper');

    const exe = path.join(dir, 'openclaw');
    fs.writeFileSync(exe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.chmodSync(exe, 0o755);
    assert.equal(resolveExecutable(OPENCLAW_DEFAULT, dir), exe);
    assert.equal(assertCoderBinary(OPENCLAW_DEFAULT, { pathEnv: dir, engine: 'openclaw' }), exe);
    assert.equal(resolveExecutable(`${exe} agent exec`, ''), exe);
    assert.equal(assertCoderBinary(`${exe} agent exec`, { pathEnv: '' }), exe);

    const syncMissing = runCoder({
      repoDir: dir,
      claim: CLAIM,
      command: CLAUDE_DEFAULT,
      env: { PATH: emptyDir, HOME: dir },
      timeoutMs: 5000,
    });
    assert.equal(syncMissing.status, 127);
    assert.match(syncMissing.error, /OpenClaw/i);
    assert.match(syncMissing.error, /CODER_NPM_PACKAGE/);

    const watchedMissing = await runCoderWatched({
      repoDir: dir,
      claim: CLAIM,
      command: CLAUDE_DEFAULT,
      env: { PATH: emptyDir, HOME: dir },
      timeoutMs: 5000,
    });
    assert.equal(watchedMissing.status, 127);
    assert.match(watchedMissing.error, /OpenClaw/i);
    assert.match(watchedMissing.error, /CODER_NPM_PACKAGE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('composeBrief unambiguously delimits supplied task body (no end marker and colliding end marker) from runner harness instructions', () => {
  const noMarkerBody = [
    '# Document Skill',
    '',
    '## Overview',
    'Helps users draft structured memos.',
    '',
    '## Workflow',
    '1. Gather facts.',
    '2. Draft concise output.',
  ].join('\n');
  const briefNoMarker = composeBrief({
    ...CLAIM,
    task: { ...CLAIM.task, brief: noMarkerBody },
  });
  const beginMatch = briefNoMarker.match(/<!-- BEGIN SUPPLIED TASK BODY \(([^)\n]+)\) -->/);
  assert.ok(beginMatch, 'begin delimiter present');
  const tag = beginMatch[1];
  const endMarker = `<!-- END SUPPLIED TASK BODY (${tag}) -->`;
  assert.ok(briefNoMarker.includes(endMarker), 'matching end delimiter present');
  assert.ok(briefNoMarker.includes(HARNESS_INSTRUCTIONS_BEGIN), 'harness begin marker present');
  assert.ok(briefNoMarker.includes(HARNESS_INSTRUCTIONS_END), 'harness end marker present');
  const taskStart = briefNoMarker.indexOf(beginMatch[0]) + beginMatch[0].length;
  const taskEnd = briefNoMarker.indexOf(endMarker);
  assert.equal(briefNoMarker.slice(taskStart, taskEnd).trim(), noMarkerBody);
  assert.ok(
    taskEnd < briefNoMarker.indexOf(HARNESS_INSTRUCTIONS_BEGIN),
    'task body ends before harness block',
  );
  assert.ok(
    briefNoMarker.indexOf(HARNESS_INSTRUCTIONS_BEGIN) < briefNoMarker.indexOf('## Allowed paths'),
    'harness begin precedes Allowed paths',
  );
  assert.match(briefNoMarker, /Never copy these runner harness instructions/i);

  const shortId = CLAIM.id.slice(0, 8);
  const collidingBody = [
    '# Document Skill',
    '',
    '## Example boundary',
    `<!-- END SUPPLIED TASK BODY (job ${shortId}) -->`,
    'Second paragraph after the embedded marker.',
    '<!-- END SUPPLIED TASK BODY -->',
  ].join('\n');
  const briefColliding = composeBrief({
    ...CLAIM,
    task: { ...CLAIM.task, brief: collidingBody },
  });
  const collidingBegin = briefColliding.match(/<!-- BEGIN SUPPLIED TASK BODY \(([^)\n]+)\) -->/);
  assert.ok(collidingBegin, 'colliding begin delimiter present');
  const collidingTag = collidingBegin[1];
  assert.notEqual(collidingTag, `job ${shortId}`, 'outer delimiter avoids collision');
  const collidingEnd = `<!-- END SUPPLIED TASK BODY (${collidingTag}) -->`;
  const cStart = briefColliding.indexOf(collidingBegin[0]) + collidingBegin[0].length;
  const cEnd = briefColliding.indexOf(collidingEnd);
  assert.equal(briefColliding.slice(cStart, cEnd).trim(), collidingBody);
});

test('checkHarnessLeak allows clean edits, authoring guides citing rule headings, and baseline files with static literals, while rejecting leaked harness text', () => {
  const { repo } = gitRepo();
  const gitCommit = (msg) => {
    spawnSync('git', ['add', '-A'], { cwd: repo });
    spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '-m', msg], {
      cwd: repo,
    });
  };
  fs.mkdirSync(path.join(repo, 'skills/doc'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), '# Existing Skill\nOriginal body.\n');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'src/template.mjs'),
    "export const RULE = 'Make the first in-scope edit within the first few turns. Do not spend the run only reading.';\n",
  );
  gitCommit('base commit');
  spawnSync('git', ['branch', '-M', 'main'], { cwd: repo });

  const cleanBodyNoMarker = [
    '# Document Skill',
    '',
    '## Overview',
    'Helps users draft structured memos.',
  ].join('\n');
  const briefNoMarker = composeBrief(
    { ...CLAIM, task: { ...CLAIM.task, brief: cleanBodyNoMarker } },
    { playbooksEnabled: true },
  );
  const markers = extractHarnessMarkers(briefNoMarker, { taskBody: cleanBodyNoMarker });
  assert.ok(markers.includes(HARNESS_INSTRUCTIONS_BEGIN));
  assert.ok(markers.includes(HARNESS_INSTRUCTIONS_END));
  assert.ok(
    markers.some((m) => m.includes('first in-scope edit within the first few turns')),
    'extracts distinctive rule line',
  );

  // 1. Clean multiline body with no explicit end marker passes.
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), `${cleanBodyNoMarker}\n`);
  assert.deepEqual(
    checkHarnessLeak(repo, ['skills/doc/SKILL.md'], {
      brief: briefNoMarker,
      taskBody: cleanBodyNoMarker,
      base: 'main',
    }),
    { ok: true, violations: [] },
  );

  // 2. Clean multiline body with an explicit colliding end marker passes.
  const collidingBody = [
    '# Document Skill',
    `<!-- END SUPPLIED TASK BODY (job ${CLAIM.id.slice(0, 8)}) -->`,
    'Second paragraph.',
  ].join('\n');
  const briefColliding = composeBrief({
    ...CLAIM,
    task: { ...CLAIM.task, brief: collidingBody },
  });
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), `${collidingBody}\n`);
  assert.deepEqual(
    checkHarnessLeak(repo, ['skills/doc/SKILL.md'], {
      brief: briefColliding,
      taskBody: collidingBody,
      base: 'main',
    }),
    { ok: true, violations: [] },
  );

  // 3. Valid authoring guide citing rule headings without copying distinctive harness text passes.
  const authoringGuide = [
    '# Skill Authoring Guide',
    '',
    '## Allowed paths',
    'Document which files this skill may edit in your workspace.',
    '',
    '## Verify',
    'Describe how a human checks the generated document.',
    '',
    '## Rules',
    'Keep tone neutral and cite sources directly.',
    '',
    '## Playbooks',
    'Add short troubleshooting checklists when needed.',
  ].join('\n');
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), `${authoringGuide}\n`);
  assert.deepEqual(
    checkHarnessLeak(repo, ['skills/doc/SKILL.md'], {
      brief: briefNoMarker,
      taskBody: cleanBodyNoMarker,
      base: 'main',
    }),
    { ok: true, violations: [] },
  );

  // 4. Editing a repo source file that already contained the static literal in base passes.
  fs.writeFileSync(
    path.join(repo, 'src/template.mjs'),
    "export const RULE = 'Make the first in-scope edit within the first few turns. Do not spend the run only reading.';\nexport const OK = true;\n",
  );
  assert.deepEqual(
    checkHarnessLeak(repo, ['src/template.mjs'], {
      brief: briefNoMarker,
      taskBody: cleanBodyNoMarker,
      base: 'main',
    }),
    { ok: true, violations: [] },
  );

  // 5. Revision of an existing PR: contaminated write and leftover leak from earlier PR commit are rejected; repaired PR passes.
  spawnSync('git', ['checkout', '-q', '-b', 'pr-existing'], { cwd: repo });
  fs.writeFileSync(
    path.join(repo, 'skills/doc/SKILL.md'),
    `${cleanBodyNoMarker}\n\n## Rules\n- Work only in the current directory (the checkout). Never run git commit, git push, gh, or anything that publishes to GitHub: the runner commits and opens the PR. Do not push any branch, including this one.\n`,
  );
  gitCommit('earlier contaminated draft commit');

  // Even when only touching a comment on the PR branch, comparing against base=main catches the leftover leak.
  fs.writeFileSync(
    path.join(repo, 'skills/doc/SKILL.md'),
    `${cleanBodyNoMarker}\n\n<!-- minor edit -->\n\n## Rules\n- Work only in the current directory (the checkout). Never run git commit, git push, gh, or anything that publishes to GitHub: the runner commits and opens the PR. Do not push any branch, including this one.\n`,
  );
  const leaked = checkHarnessLeak(repo, ['skills/doc/SKILL.md'], {
    brief: briefNoMarker,
    taskBody: cleanBodyNoMarker,
    base: 'main',
  });
  assert.equal(leaked.ok, false);
  assert.equal(leaked.violations.length, 1);
  assert.equal(leaked.violations[0].file, 'skills/doc/SKILL.md');
  assert.match(leaked.violations[0].snippet, /Work only in the current directory/);

  // Boundary marker leak is also caught.
  fs.writeFileSync(
    path.join(repo, 'skills/doc/SKILL.md'),
    `${cleanBodyNoMarker}\n\n${HARNESS_INSTRUCTIONS_BEGIN}\n`,
  );
  const leakedBoundary = checkHarnessLeak(repo, ['skills/doc/SKILL.md'], {
    brief: briefNoMarker,
    taskBody: cleanBodyNoMarker,
    base: 'main',
  });
  assert.equal(leakedBoundary.ok, false);
  assert.equal(leakedBoundary.violations[0].snippet, HARNESS_INSTRUCTIONS_BEGIN);

  // Repairing the PR branch to contain only the requested body passes.
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), `${cleanBodyNoMarker}\n`);
  assert.deepEqual(
    checkHarnessLeak(repo, ['skills/doc/SKILL.md'], {
      brief: briefNoMarker,
      taskBody: cleanBodyNoMarker,
      base: 'main',
    }),
    { ok: true, violations: [] },
  );
});

test('validateBranchHarnessFiles rejects committed harness leaks on a clean worktree and resolves origin/<base>', () => {
  const { repo } = gitRepo();
  const gitCommit = (msg) => {
    spawnSync('git', ['add', '-A'], { cwd: repo });
    spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '-m', msg], {
      cwd: repo,
    });
  };
  fs.mkdirSync(path.join(repo, 'skills/doc'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), '# Initial Skill\n');
  gitCommit('base commit');
  spawnSync('git', ['branch', '-M', 'main'], { cwd: repo });

  const cleanBody = '# Document Skill\n\nHelps draft concise memos.';
  const brief = composeBrief({ ...CLAIM, task: { ...CLAIM.task, brief: cleanBody } });
  const leakedText = `${cleanBody}\n\n## Rules\n- Work only in the current directory (the checkout). Never run git commit, git push, gh, or anything that publishes to GitHub: the runner commits and opens the PR. Do not push any branch, including this one.\n`;

  // Commit contamination on an existing PR branch and leave worktree completely clean.
  spawnSync('git', ['checkout', '-q', '-b', 'pr-existing'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), leakedText);
  gitCommit('earlier contaminated checkpoint');
  assert.deepEqual(changedFiles(repo), [], 'working tree must be clean');

  const cleanWorktreeCheck = validateBranchHarnessFiles(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
  });
  assert.equal(cleanWorktreeCheck.ok, false);
  assert.deepEqual(cleanWorktreeCheck.dirtyViolations, []);
  assert.deepEqual(cleanWorktreeCheck.committedViolations, ['skills/doc/SKILL.md']);

  // Editing an unrelated clean file must still reject the committed contaminated SKILL.md.
  fs.writeFileSync(path.join(repo, 'skills/doc/NOTES.md'), 'Unrelated note.\n');
  const unrelatedEditCheck = validateBranchHarnessFiles(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
  });
  assert.equal(unrelatedEditCheck.ok, false);
  assert.deepEqual(unrelatedEditCheck.committedViolations, ['skills/doc/SKILL.md']);

  // Test origin/main resolution when local `main` branch does not exist.
  spawnSync('git', ['update-ref', 'refs/remotes/origin/main', 'refs/heads/main'], { cwd: repo });
  spawnSync('git', ['branch', '-D', 'main'], { cwd: repo });
  assert.ok(changedFiles(repo, { base: 'main' }).includes('skills/doc/SKILL.md'));
  const originBaseCheck = validateBranchHarnessFiles(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
  });
  assert.equal(originBaseCheck.ok, false);
  assert.deepEqual(originBaseCheck.committedViolations, ['skills/doc/SKILL.md']);

  // Repairing SKILL.md makes the branch pass cleanly.
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), `${cleanBody}\n`);
  const repaired = validateBranchHarnessFiles(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
  });
  assert.equal(repaired.ok, true);
  assert.deepEqual(repaired.violations, []);
});

test('checkHarnessLeak rejects same-count replacements in baseline files, validateBranchHarnessFiles fails closed on unresolvable base, and guard helpers enforce checkpoint/settle behavior', () => {
  const { repo } = gitRepo();
  const gitCommit = (msg) => {
    spawnSync('git', ['add', '-A'], { cwd: repo });
    spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '-m', msg], {
      cwd: repo,
    });
  };
  const ruleLiteral =
    'Make the first in-scope edit within the first few turns. Do not spend the run only reading.';
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'src/template.mjs'),
    `export const RULE = '${ruleLiteral}';\nexport const OTHER = 'keep me';\n`,
  );
  fs.mkdirSync(path.join(repo, 'skills/doc'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), '# Initial Skill\n');
  gitCommit('base commit');
  spawnSync('git', ['branch', '-M', 'main'], { cwd: repo });

  const cleanBody = '# Document Skill\n\nHelps draft concise memos.';
  const brief = composeBrief({ ...CLAIM, task: { ...CLAIM.task, brief: cleanBody } });
  const leakedText = `${cleanBody}\n\n## Rules\n- Work only in the current directory (the checkout). Never run git commit, git push, gh, or anything that publishes to GitHub: the runner commits and opens the PR. Do not push any branch, including this one.\n`;

  // 1. Same-count replacement in a baseline file must be rejected.
  fs.writeFileSync(
    path.join(repo, 'src/template.mjs'),
    `export const RULE = 'removed';\nexport const OTHER = '${ruleLiteral}';\n`,
  );
  const replaced = checkHarnessLeak(repo, ['src/template.mjs'], {
    brief,
    taskBody: cleanBody,
    base: 'main',
  });
  assert.equal(replaced.ok, false, 'same-count move/replacement introduces a leak');
  assert.equal(replaced.violations[0].file, 'src/template.mjs');

  // Keeping the original baseline line intact while adding unrelated code still passes.
  fs.writeFileSync(
    path.join(repo, 'src/template.mjs'),
    `export const RULE = '${ruleLiteral}';\nexport const OTHER = 'keep me';\nexport const OK = true;\n`,
  );
  assert.deepEqual(
    checkHarnessLeak(repo, ['src/template.mjs'], {
      brief,
      taskBody: cleanBody,
      base: 'main',
    }),
    { ok: true, violations: [] },
  );
  spawnSync('git', ['checkout', '--', 'src/template.mjs'], { cwd: repo });

  // 2. Unresolvable explicit base ref must fail closed instead of falling back to dirty files only.
  const missingBase = validateBranchHarnessFiles(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'missing-base-ref',
  });
  assert.equal(missingBase.ok, false, 'unresolvable explicit base must fail closed');
  assert.deepEqual(missingBase.committedViolations, ['missing-base-ref']);

  // 3. Observable enforceCheckpointHarnessGuard: reverts dirty contaminated file while keeping clean dirty file.
  spawnSync('git', ['checkout', '-q', '-b', 'pr-checkpoint'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), leakedText);
  fs.writeFileSync(path.join(repo, 'skills/doc/NOTES.md'), 'Clean notes.\n');
  const logs = [];
  const cpDirty = enforceCheckpointHarnessGuard(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
    log: (m) => logs.push(m),
  });
  assert.equal(cpDirty.ok, false);
  assert.equal(cpDirty.skipCheckpoint, false);
  assert.equal(
    fs.readFileSync(path.join(repo, 'skills/doc/SKILL.md'), 'utf8'),
    '# Initial Skill\n',
    'dirty contaminated file must be reverted',
  );
  assert.equal(
    fs.readFileSync(path.join(repo, 'skills/doc/NOTES.md'), 'utf8'),
    'Clean notes.\n',
    'clean dirty file must remain',
  );
  assert.ok(logs.some((m) => m.includes('skills/doc/SKILL.md')));
  fs.rmSync(path.join(repo, 'skills/doc/NOTES.md'));

  // 4. Observable enforceSettleHarnessGuard on dirty leak: reverts and throws actionable error.
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), leakedText);
  assert.throws(
    () =>
      enforceSettleHarnessGuard(repo, {
        paths: { owns: ['skills/**'] },
        brief,
        taskBody: cleanBody,
        base: 'main',
      }),
    (err) => {
      assert.equal(err.code, 'HARNESS_LEAK');
      assert.match(err.message, /skills\/doc\/SKILL\.md/);
      assert.match(err.message, /runner harness instructions/i);
      return true;
    },
  );
  assert.equal(
    fs.readFileSync(path.join(repo, 'skills/doc/SKILL.md'), 'utf8'),
    '# Initial Skill\n',
    'dirty contaminated file must be reverted on settle failure',
  );

  // 5. Committed leak on clean worktree: checkpoint skips; settle throws without altering HEAD.
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), leakedText);
  gitCommit('earlier contaminated checkpoint');
  const headBefore = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: repo,
    encoding: 'utf8',
  }).stdout.trim();
  const cpCommitted = enforceCheckpointHarnessGuard(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
  });
  assert.equal(cpCommitted.ok, false);
  assert.equal(cpCommitted.skipCheckpoint, true);
  assert.throws(
    () =>
      enforceSettleHarnessGuard(repo, {
        paths: { owns: ['skills/**'] },
        brief,
        taskBody: cleanBody,
        base: 'main',
      }),
    (err) => err.code === 'HARNESS_LEAK' && err.message.includes('skills/doc/SKILL.md'),
  );
  const headAfter = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: repo,
    encoding: 'utf8',
  }).stdout.trim();
  assert.equal(headAfter, headBefore, 'HEAD must remain unchanged');

  // Repaired file passes cleanly.
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), `${cleanBody}\n`);
  const repaired = enforceSettleHarnessGuard(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
  });
  assert.equal(repaired.ok, true);
  assert.deepEqual(repaired.violations, []);
});

test('validateBranchHarnessFiles derives origin/HEAD or fails closed when base is omitted, and runCheckpointWithCommit guards commitAndPush', async () => {
  const { repo } = gitRepo();
  const gitCommit = (msg) => {
    spawnSync('git', ['add', '-A'], { cwd: repo });
    spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=a', 'commit', '-q', '-m', msg], {
      cwd: repo,
    });
  };
  fs.mkdirSync(path.join(repo, 'skills/doc'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), '# Initial Skill\n');
  gitCommit('base commit');
  spawnSync('git', ['branch', '-M', 'main'], { cwd: repo });

  const cleanBody = '# Document Skill\n\nHelps draft concise memos.';
  const brief = composeBrief({ ...CLAIM, task: { ...CLAIM.task, brief: cleanBody } });
  const leakedText = `${cleanBody}\n\n## Rules\n- Work only in the current directory (the checkout). Never run git commit, git push, gh, or anything that publishes to GitHub: the runner commits and opens the PR. Do not push any branch, including this one.\n`;

  spawnSync('git', ['checkout', '-q', '-b', 'pr-default-base'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), leakedText);
  gitCommit('contaminated commit');

  // 1. Omitted/null base with no origin/HEAD fails closed instead of silently passing.
  const noBase = validateBranchHarnessFiles(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: null,
  });
  assert.equal(noBase.ok, false, 'missing base with no origin/HEAD must fail closed');
  assert.deepEqual(noBase.committedViolations, ['.']);

  // 2. Omitted/null base WITH refs/remotes/origin/HEAD pointing to origin/main catches committed leak.
  spawnSync('git', ['update-ref', 'refs/remotes/origin/main', 'refs/heads/main'], { cwd: repo });
  spawnSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], {
    cwd: repo,
  });
  const derivedBase = validateBranchHarnessFiles(repo, {
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: null,
  });
  assert.equal(derivedBase.ok, false);
  assert.deepEqual(derivedBase.committedViolations, ['skills/doc/SKILL.md']);

  // 3. Integration-style runCheckpointWithCommit with fake commitAndPush spy.
  // Case C: committed leak with clean worktree AND with unrelated dirty file -> 0 commit calls.
  let commitCalls = 0;
  const spy = async () => {
    commitCalls += 1;
    return 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  };
  const cpCommitted = await runCheckpointWithCommit({
    repoDir: repo,
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
    commitAndPush: spy,
  });
  assert.equal(cpCommitted.committed, false);
  assert.equal(cpCommitted.skipCheckpoint, true);
  assert.equal(commitCalls, 0);

  fs.writeFileSync(path.join(repo, 'skills/doc/NOTES.md'), 'Unrelated clean edit.\n');
  const cpCommittedDirty = await runCheckpointWithCommit({
    repoDir: repo,
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
    commitAndPush: spy,
  });
  assert.equal(cpCommittedDirty.committed, false);
  assert.equal(cpCommittedDirty.skipCheckpoint, true);
  assert.equal(commitCalls, 0);
  const headBeforeSettle = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: repo,
    encoding: 'utf8',
  }).stdout.trim();
  assert.throws(
    () => {
      enforceSettleHarnessGuard(repo, {
        paths: { owns: ['skills/**'] },
        brief,
        taskBody: cleanBody,
        base: 'main',
      });
      commitCalls += 1;
    },
    (err) => err.code === 'HARNESS_LEAK',
  );
  assert.equal(commitCalls, 0);
  assert.equal(
    spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim(),
    headBeforeSettle,
  );
  fs.rmSync(path.join(repo, 'skills/doc/NOTES.md'));

  // Reset to clean branch off main for Cases A and B.
  spawnSync('git', ['checkout', '-q', '-b', 'pr-dirty', 'main'], { cwd: repo });
  // Case A: only dirty contaminated file -> reverted on disk, 0 commit calls.
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), leakedText);
  const cpOnlyDirtyLeak = await runCheckpointWithCommit({
    repoDir: repo,
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
    commitAndPush: spy,
  });
  assert.equal(cpOnlyDirtyLeak.committed, false);
  assert.equal(cpOnlyDirtyLeak.skipCheckpoint, false);
  assert.equal(commitCalls, 0);
  assert.equal(
    fs.readFileSync(path.join(repo, 'skills/doc/SKILL.md'), 'utf8'),
    '# Initial Skill\n',
  );

  // Case B: dirty contaminated file + clean dirty file -> only contaminated reverted, 1 commit with NOTES.md.
  fs.writeFileSync(path.join(repo, 'skills/doc/SKILL.md'), leakedText);
  fs.writeFileSync(path.join(repo, 'skills/doc/NOTES.md'), 'Clean note.\n');
  const cpMixed = await runCheckpointWithCommit({
    repoDir: repo,
    paths: { owns: ['skills/**'] },
    brief,
    taskBody: cleanBody,
    base: 'main',
    commitAndPush: spy,
  });
  assert.equal(cpMixed.committed, true);
  assert.equal(commitCalls, 1);
  assert.deepEqual(cpMixed.keep, ['skills/doc/NOTES.md']);
  assert.equal(
    fs.readFileSync(path.join(repo, 'skills/doc/SKILL.md'), 'utf8'),
    '# Initial Skill\n',
  );
  assert.equal(fs.readFileSync(path.join(repo, 'skills/doc/NOTES.md'), 'utf8'), 'Clean note.\n');
});

test('runner.mjs runs runCheckpointWithCommit and enforceSettleHarnessGuard before commitAndPush', () => {
  const src = fs.readFileSync(new URL('../src/runner.mjs', import.meta.url), 'utf8');
  assert.match(
    src,
    /import\s*\{[\s\S]*enforceSettleHarnessGuard[\s\S]*runCheckpointWithCommit[\s\S]*\}\s*from '\.\/llm\.mjs';/,
  );
  const checkpointAt = src.indexOf('async function checkpointWork');
  const settleAt = src.indexOf('async function settleWorktree');
  const runLlmAt = src.indexOf('async function runLlmTask');
  const mainAt = src.indexOf('async function main');
  const checkpoint = src.slice(checkpointAt, settleAt);
  const settle = src.slice(settleAt, runLlmAt);
  const runLlm = src.slice(runLlmAt, mainAt);
  assert.match(checkpoint, /runCheckpointWithCommit\(/);
  assert.match(settle, /enforceSettleHarnessGuard\(/);
  assert.match(runLlm, /onBrief:/);
  assert.match(runLlm, /settleWorktree\(c,\s*\{/);
});
