/**
 * A session pin is the first model. Configured fallbacks still run on 429 and 401.
 * Failover decisions log the call kind and reason.
 * Run: node --test services/gateway-image/patches/session-pin-fallback/pin-fallback.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const SCOPE_UPSTREAM = `function isSubagentSessionKey(sessionKey) {
\tconst raw = String(sessionKey ?? "").toLowerCase();
\treturn raw.startsWith("subagent:") || raw.includes(":subagent:");
}
function resolveSubagentSpawnModelFallbacksOverride(cfg, agentId) {
\treturn cfg.agents.list.find((agent) => agent.id === agentId)?.subagentFallbacks;
}
function resolveAgentModelFallbacksOverride(cfg, agentId) {
\tconst raw = cfg.agents.list.find((agent) => agent.id === agentId)?.model;
\tif (!raw || typeof raw === "string") return;
\tif (!Object.hasOwn(raw, "fallbacks")) return Object.hasOwn(raw, "primary") ? [] : void 0;
\treturn Array.isArray(raw.fallbacks) ? raw.fallbacks : void 0;
}
function resolveAgentModelFallbackValues(model) {
\tif (!model || typeof model === "string") return [];
\treturn Array.isArray(model.fallbacks) ? model.fallbacks : [];
}
function modelFallbackAvailabilityFromModels(models, source) {
\treturn models.length > 0 ? { kind: "active", models, source } : { kind: "none_configured", source };
}
function modelFallbackOverrideFromAvailability(availability) {
\tswitch (availability.kind) {
\t\tcase "active": return availability.source === "inherited" ? void 0 : availability.models;
\t\tcase "none_configured": return availability.source === "inherited" ? void 0 : [];
\t\tdefault: return [];
\t}
}
/**
* Resolves fallback availability once for the run scope. A pinned model override disables the
* configured ladder; splitting that fact from its models would report fallbacks that cannot run.
*/
function resolveModelFallbackAvailability(params) {
\tif (params.modelSelectionLocked) return { kind: "disabled_by_model_selection_lock" };
\tif (params.modelFallbacksOverride !== void 0) return modelFallbackAvailabilityFromModels(params.modelFallbacksOverride, "explicit");
\tconst canUseConfiguredFallbacks = params.modelOverrideSource === "auto" || params.modelOverrideSource === void 0 && params.hasAutoFallbackProvenance === true;
\tif (params.hasSessionModelOverride && !canUseConfiguredFallbacks) return { kind: "disabled_by_model_override" };
\tconst hiddenSubagent = isSubagentSessionKey(params.sessionKey);
\tconst fallbacksOverride = (params.hasSessionModelOverride ? hiddenSubagent || params.subagentSpawnLineage === true : !hiddenSubagent && params.subagentSpawnLineage === true && params.modelOverrideSource !== "user") ? resolveSubagentSpawnModelFallbacksOverride(params.cfg, params.agentId) : resolveAgentModelFallbacksOverride(params.cfg, params.agentId);
\tconst source = fallbacksOverride !== void 0 || params.hasSessionModelOverride ? "explicit" : "inherited";
\treturn modelFallbackAvailabilityFromModels(fallbacksOverride ?? resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.model), source);
}
function resolveEffectiveModelFallbacks(params) {
\treturn modelFallbackOverrideFromAvailability(resolveModelFallbackAvailability(params));
}
export { resolveModelFallbackAvailability, resolveEffectiveModelFallbacks };
`;

const EMBEDDED_UPSTREAM = `function projectAgentRunAttemptTerminal(terminal) {
\treturn {
\t\taborted: false,
\t\texternalAbort: false,
\t\tidleTimedOut: false,
\t\tpromptError: null,
\t\tpromptErrorSource: terminal?.promptErrorSource ?? null,
\t\ttimedOut: false
\t};
}
function createFailoverDecisionLogger(base) {
\tconst normalizedBase = base;
\tconst safeRunId = normalizedBase.runId ?? "-";
\tconst safeProvider = normalizedBase.provider ?? "-";
\tconst safeModel = normalizedBase.model ?? "-";
\tconst safeSourceProvider = normalizedBase.sourceProvider ?? safeProvider;
\tconst safeSourceModel = normalizedBase.sourceModel ?? safeModel;
\tconst profileText = "-";
\tconst reasonText = normalizedBase.failoverReason ?? "none";
\tconst sourceChanged = safeSourceProvider !== safeProvider || safeSourceModel !== safeModel;
\tconst messages = [];
\tconst log$3 = {
\t\tisEnabled() { return true; },
\t\tdebug(_message, fields) { messages.push({ level: "debug", fields }); },
\t\twarn(_message, fields) { messages.push({ level: "warn", fields }); }
\t};
\treturn (decision, extra) => {
\t\tconst level = decision === "continue_normal" ? "debug" : "warn";
\t\tif (level === "debug" && !log$3.isEnabled(level)) return messages;
\t\tconst retryCount = extra?.retryCount ?? normalizedBase.retryCount;
\t\tconst profileRotationCount = extra?.profileRotationCount ?? normalizedBase.profileRotationCount;
\t\tconst rawErrorConsoleSuffix = "";
\t\tlog$3[level]("embedded run failover decision", {
\t\t\tevent: "embedded_run_failover_decision",
\t\t\tstage: normalizedBase.stage,
\t\t\tdecision,
\t\t\tfailoverReason: normalizedBase.failoverReason,
\t\t\tconsoleMessage: \`embedded run failover decision: runId=\${safeRunId} stage=\${normalizedBase.stage} decision=\${decision} reason=\${reasonText} attempt=\${normalizedBase.attemptCount ?? "-"} retry=\${retryCount ?? "-"} rotations=\${profileRotationCount ?? "-"} from=\${safeSourceProvider}/\${safeSourceModel}\${sourceChanged ? \` to=\${safeProvider}/\${safeModel}\` : ""} profile=\${profileText}\${rawErrorConsoleSuffix}\`
\t\t});
\t\treturn messages;
\t};
}
function logAssistant(runInput, attempt, activeErrorContext, provider, modelId, runtime, input, effectiveFailoverReason, assistantProfileFailureReason, failedAssistant) {
\tconst { aborted, externalAbort: projectedExternalAbort, idleTimedOut, promptError, timedOut } = projectAgentRunAttemptTerminal(attempt.terminal);
\treturn createFailoverDecisionLogger({
\t\tstage: "assistant",
\t\trunId: runInput.runParams.runId,
\t\trawError: failedAssistant?.errorMessage?.trim(),
\t\tfailoverReason: effectiveFailoverReason,
\t\tprofileFailureReason: assistantProfileFailureReason,
\t\tprovider: activeErrorContext.provider,
\t\tmodel: activeErrorContext.model,
\t\tsourceProvider: failedAssistant?.provider ?? provider,
\t\tsourceModel: failedAssistant?.model ?? modelId,
\t\tprofileId: runtime.lastProfileId,
\t\tfallbackConfigured: runInput.fallbackConfigured,
\t\ttimedOut,
\t\taborted,
\t\tretryCount: input.failover.transientRetryCount,
\t\tprofileRotationCount: input.overloadProfileRotations,
\t\tattemptCount: input.traceAttempts.length + 1
\t});
}
function logPrompt(runInput, preparedRuntime, terminal, input, errorText, promptFailoverReason, promptProfileFailureReason, failedProfileId) {
\treturn createFailoverDecisionLogger({
\t\tstage: "prompt",
\t\trunId: runInput.runParams.runId,
\t\trawError: errorText,
\t\tfailoverReason: promptFailoverReason,
\t\tprofileFailureReason: promptProfileFailureReason,
\t\tprovider: preparedRuntime.provider,
\t\tmodel: preparedRuntime.modelId,
\t\tsourceProvider: preparedRuntime.provider,
\t\tsourceModel: preparedRuntime.modelId,
\t\tprofileId: failedProfileId,
\t\tfallbackConfigured: runInput.fallbackConfigured,
\t\taborted: terminal.aborted,
\t\tretryCount: input.failover.transientRetryCount,
\t\tattemptCount: input.traceAttempts.length + 1
\t});
}
export { logAssistant, logPrompt, classifyEmbeddedFailoverCallKind };
`;

const RUNNER_UPSTREAM = `function runWithModelFallbackInternal() {}
export function buildRunObs(params, hasFallbackCandidates) {
\tconst runAttribution = {
\t\trunId: params.runId,
\t\tsessionId: params.sessionId,
\t\tlane: params.lane
\t};
\tconst runObs = {
\t\t...runAttribution,
\t\trequestedProvider: params.provider,
\t\trequestedModel: params.model,
\t\tfallbackConfigured: hasFallbackCandidates
\t};
\treturn runObs;
}
`;

const ATTEMPT_UPSTREAM = `function logModelFallbackDecision() {}
function sanitizeForLog(value) {
\treturn String(value ?? "");
}
export function formatModelFallbackDecision(params) {
\tconst nextText = params.nextCandidate ? \`\${sanitizeForLog(params.nextCandidate.provider)}/\${sanitizeForLog(params.nextCandidate.model)}\` : "none";
\tconst reasonText = params.reason ?? "unknown";
\tconst providerErrorTypeSuffix = "";
\tconst detailSuffix = "";
\tconst suppressedSuffix = "";
\treturn {
\t\treason: params.reason,
\t\tstatus: params.status,
\t\tcode: params.code,
\t\tconsoleMessage: \`model fallback decision: decision=\${params.decision} requested=\${sanitizeForLog(params.requestedProvider)}/\${sanitizeForLog(params.requestedModel)} candidate=\${sanitizeForLog(params.candidate.provider)}/\${sanitizeForLog(params.candidate.model)} reason=\${reasonText}\${providerErrorTypeSuffix} next=\${nextText}\${detailSuffix}\${suppressedSuffix}\`
\t};
}
`;

const COMPACT_UPSTREAM = `export const compactionSource = true;
sessionKey: fallbackSessionKey,
\t\t\t\t\tuserLockedAuthProfileId: params.authProfileIdSource === "user" ? params.authProfileId : void 0,
`;

const HUB_AGENT = {
  id: 'lead',
  model: {
    primary: 'xai/grok-4.7',
    fallbacks: ['openai/gpt-5.6-sol', 'litellm/default'],
  },
  subagentFallbacks: ['openai/gpt-5.6-sol'],
};

const HUB_CFG = {
  agents: {
    defaults: {
      model: {
        primary: 'xai/grok-4.7',
        fallbacks: ['openai/gpt-5.6-sol', 'litellm/default'],
      },
    },
    list: [HUB_AGENT],
  },
};

const FAILOVER_STATUS = new Set([429, 401]);

function candidateChain(pin, fallbacksOverride, configured) {
  const seen = new Set();
  const chain = [];
  const add = (model) => {
    if (!model || seen.has(model)) return;
    seen.add(model);
    chain.push(model);
  };
  add(pin);
  const list = fallbacksOverride !== undefined ? fallbacksOverride : configured.fallbacks;
  for (const model of list) add(model);
  if (fallbacksOverride === undefined) add(configured.primary);
  return chain;
}

function runFailover(chain, failFirstWith) {
  const tried = [];
  for (const model of chain) {
    const status = tried.length === 0 ? failFirstWith : 200;
    tried.push({ model, status });
    if (status === 200) return { model, tried };
    if (!FAILOVER_STATUS.has(status)) return { model: null, tried };
  }
  return { model: null, tried };
}

function applyPatch(dist) {
  const script = path.resolve(import.meta.dirname, 'patch.py');
  const run = spawnSync('python3', [script, '--dist', dist, '--root', dist, '--mode', 'apply'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return run.stdout;
}

async function writeDist() {
  const dist = await mkdtemp(path.join(tmpdir(), 'session-pin-'));
  await writeFile(path.join(dist, 'agent-scope-fixture.mjs'), SCOPE_UPSTREAM);
  await writeFile(path.join(dist, 'embedded-agent-fixture.mjs'), EMBEDDED_UPSTREAM);
  await writeFile(path.join(dist, 'model-fallback-runner-fixture.mjs'), RUNNER_UPSTREAM);
  await writeFile(path.join(dist, 'model-fallback-attempt-fixture.mjs'), ATTEMPT_UPSTREAM);
  await writeFile(path.join(dist, 'compact-fixture.mjs'), COMPACT_UPSTREAM);
  return dist;
}

test('upstream user pin disables the configured ladder', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'session-pin-before-'));
  try {
    const file = path.join(dir, 'agent-scope-fixture.mjs');
    await writeFile(file, SCOPE_UPSTREAM);
    const { resolveModelFallbackAvailability, resolveEffectiveModelFallbacks } = await import(
      pathToFileURL(file).href
    );
    const params = {
      cfg: HUB_CFG,
      agentId: 'lead',
      sessionKey: 'agent:lead:main',
      hasSessionModelOverride: true,
      modelOverrideSource: 'user',
    };
    assert.equal(resolveModelFallbackAvailability(params).kind, 'disabled_by_model_override');
    assert.deepEqual(resolveEffectiveModelFallbacks(params), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pinned hub session falls through configured fallbacks on 429 and 401', async () => {
  const dist = await writeDist();
  try {
    applyPatch(dist);
    const { resolveModelFallbackAvailability, resolveEffectiveModelFallbacks } = await import(
      pathToFileURL(path.join(dist, 'agent-scope-fixture.mjs')).href
    );
    const pin = {
      cfg: HUB_CFG,
      agentId: 'lead',
      sessionKey: 'agent:lead:main',
      hasSessionModelOverride: true,
      modelOverrideSource: 'user',
    };
    const availability = resolveModelFallbackAvailability(pin);
    assert.equal(availability.kind, 'active');
    assert.equal(availability.source, 'explicit');
    assert.deepEqual(availability.models, ['openai/gpt-5.6-sol', 'litellm/default']);
    const override = resolveEffectiveModelFallbacks(pin);
    const chain = candidateChain('openai/gpt-5.6-sol', override, HUB_AGENT.model);
    assert.deepEqual(chain, ['openai/gpt-5.6-sol', 'litellm/default']);

    for (const status of [429, 401]) {
      const result = runFailover(chain, status);
      assert.equal(
        result.model,
        'litellm/default',
        `status ${status} reaches the next configured model`,
      );
      assert.deepEqual(
        result.tried.map((attempt) => attempt.model),
        ['openai/gpt-5.6-sol', 'litellm/default'],
      );
    }
    const stopped = runFailover(chain, 400);
    assert.equal(stopped.model, null);
    assert.deepEqual(stopped.tried, [{ model: 'openai/gpt-5.6-sol', status: 400 }]);

    const legacy = resolveEffectiveModelFallbacks({
      ...pin,
      modelOverrideSource: undefined,
      hasAutoFallbackProvenance: false,
    });
    assert.deepEqual(candidateChain('openai/gpt-5.6-sol', legacy, HUB_AGENT.model), [
      'openai/gpt-5.6-sol',
      'litellm/default',
    ]);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('a pin does not force an explicit list when the agent inherits defaults', async () => {
  const dist = await writeDist();
  try {
    applyPatch(dist);
    const { resolveEffectiveModelFallbacks, resolveModelFallbackAvailability } = await import(
      pathToFileURL(path.join(dist, 'agent-scope-fixture.mjs')).href
    );
    const cfg = {
      agents: {
        defaults: HUB_CFG.agents.defaults,
        list: [{ id: 'lead', subagentFallbacks: ['openai/gpt-5.6-sol'] }],
      },
    };
    const params = {
      cfg,
      agentId: 'lead',
      sessionKey: 'agent:lead:main',
      hasSessionModelOverride: true,
      modelOverrideSource: 'user',
    };
    assert.equal(resolveModelFallbackAvailability(params).source, 'inherited');
    assert.equal(resolveEffectiveModelFallbacks(params), undefined);
    assert.deepEqual(candidateChain('openai/gpt-5.6-sol', undefined, cfg.agents.defaults.model), [
      'openai/gpt-5.6-sol',
      'litellm/default',
      'xai/grok-4.7',
    ]);
    const pinnedSubagent = resolveEffectiveModelFallbacks({
      ...params,
      sessionKey: 'agent:lead:subagent:task',
      subagentSpawnLineage: true,
    });
    assert.equal(pinnedSubagent, undefined);
    const locked = resolveModelFallbackAvailability({ ...params, modelSelectionLocked: true });
    assert.equal(locked.kind, 'disabled_by_model_selection_lock');
    assert.deepEqual(resolveEffectiveModelFallbacks({ ...params, modelFallbacksOverride: [] }), []);
    const primaryOnly = resolveEffectiveModelFallbacks({
      ...params,
      cfg: {
        agents: {
          defaults: HUB_CFG.agents.defaults,
          list: [{ id: 'lead', model: { primary: 'xai/grok-4.7' } }],
        },
      },
    });
    assert.deepEqual(primaryOnly, []);
    const auto = resolveEffectiveModelFallbacks({
      ...params,
      modelOverrideSource: 'auto',
      sessionKey: 'agent:lead:subagent:task',
      subagentSpawnLineage: true,
    });
    assert.deepEqual(auto, ['openai/gpt-5.6-sol']);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('failover decisions log call kind and reason', async () => {
  const dist = await writeDist();
  try {
    applyPatch(dist);
    const embedded = await import(
      pathToFileURL(path.join(dist, 'embedded-agent-fixture.mjs')).href
    );
    const { buildRunObs } = await import(
      pathToFileURL(path.join(dist, 'model-fallback-runner-fixture.mjs')).href
    );
    const { formatModelFallbackDecision } = await import(
      pathToFileURL(path.join(dist, 'model-fallback-attempt-fixture.mjs')).href
    );
    const runInput = {
      runParams: { runId: 'run-1', sessionKey: 'agent:lead:main' },
      fallbackConfigured: false,
    };
    const attempt = { terminal: { promptErrorSource: null } };
    const activeErrorContext = { provider: 'openai', model: 'gpt-5.6-sol' };
    const runtime = { lastProfileId: 'profile' };
    const input = {
      failover: { transientRetryCount: 0 },
      overloadProfileRotations: 0,
      traceAttempts: [],
    };
    const failed = { errorMessage: '429 rate limit', provider: 'openai', model: 'gpt-5.6-sol' };
    const surfaced = embedded.logAssistant(
      runInput,
      attempt,
      activeErrorContext,
      'openai',
      'gpt-5.6-sol',
      runtime,
      input,
      'rate_limit',
      'rate_limit',
      failed,
    )('surface_error');
    assert.equal(surfaced.at(-1).level, 'warn');
    assert.match(surfaced.at(-1).fields.consoleMessage, /reason=rate_limit/);
    assert.match(surfaced.at(-1).fields.consoleMessage, /callKind=turn/);
    assert.match(surfaced.at(-1).fields.consoleMessage, /fallbackConfigured=false/);
    assert.equal(surfaced.at(-1).fields.callKind, 'turn');

    const continued = embedded.logAssistant(
      runInput,
      attempt,
      activeErrorContext,
      'openai',
      'gpt-5.6-sol',
      runtime,
      input,
      'rate_limit',
      'rate_limit',
      failed,
    )('continue_normal');
    assert.equal(continued.at(-1).level, 'warn');
    const quiet = embedded.logAssistant(
      runInput,
      attempt,
      activeErrorContext,
      'openai',
      'gpt-5.6-sol',
      runtime,
      input,
      null,
      null,
      failed,
    )('continue_normal');
    assert.equal(quiet.at(-1).level, 'debug');

    const compaction = embedded.logAssistant(
      runInput,
      { terminal: { promptErrorSource: 'compaction' } },
      activeErrorContext,
      'openai',
      'gpt-5.6-sol',
      runtime,
      input,
      'rate_limit',
      'rate_limit',
      failed,
    )('surface_error');
    assert.match(compaction.at(-1).fields.consoleMessage, /callKind=compaction/);

    const subagent = embedded.logPrompt(
      {
        runParams: { runId: 'run-2', sessionKey: 'agent:lead:subagent:task' },
        fallbackConfigured: true,
      },
      { provider: 'xai', modelId: 'grok-4.7' },
      { aborted: false, promptErrorSource: 'prompt' },
      { failover: { transientRetryCount: 1 }, traceAttempts: [] },
      'quota',
      'rate_limit',
      'rate_limit',
      'profile',
    )('fallback_model');
    assert.match(subagent.at(-1).fields.consoleMessage, /callKind=subagent/);
    assert.match(subagent.at(-1).fields.consoleMessage, /reason=rate_limit/);
    assert.equal(
      embedded.classifyEmbeddedFailoverCallKind('agent:lead:cron:job:run:1', 'prompt'),
      'cron',
    );

    assert.equal(
      buildRunObs({ sessionKey: 'agent:lead:main', provider: 'xai', model: 'grok-4.7' }, true)
        .callKind,
      'turn',
    );
    assert.equal(
      buildRunObs(
        { sessionKey: 'agent:lead:subagent:task', provider: 'xai', model: 'grok-4.7' },
        true,
      ).callKind,
      'subagent',
    );
    assert.equal(
      buildRunObs(
        {
          sessionKey: 'agent:lead:main',
          callKind: 'compaction',
          provider: 'xai',
          model: 'grok-4.7',
        },
        false,
      ).callKind,
      'compaction',
    );
    const decision = formatModelFallbackDecision({
      decision: 'candidate_failed',
      requestedProvider: 'openai',
      requestedModel: 'gpt-5.6-sol',
      candidate: { provider: 'openai', model: 'gpt-5.6-sol' },
      reason: 'rate_limit',
      status: 429,
      callKind: 'turn',
    });
    assert.match(decision.consoleMessage, /reason=rate_limit/);
    assert.match(decision.consoleMessage, /callKind=turn/);
    assert.equal(decision.callKind, 'turn');
    const compact = await readFile(path.join(dist, 'compact-fixture.mjs'), 'utf8');
    assert.match(compact, /callKind: "compaction"/);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('anchors apply to the extracted openclaw@2026.10.35 dist when it is present', async (t) => {
  const live = '/tmp/oc/package/dist';
  if (!existsSync(live)) {
    t.skip('extracted openclaw dist is not on this machine');
    return;
  }
  const dist = await mkdtemp(path.join(tmpdir(), 'session-pin-live-'));
  try {
    for (const name of await import('node:fs/promises').then((fs) => fs.readdir(live))) {
      if (!name.endsWith('.mjs') && !name.endsWith('.js')) continue;
      if (
        name.startsWith('agent-scope-') ||
        name.startsWith('embedded-agent-') ||
        name.startsWith('model-fallback-runner-') ||
        name.startsWith('model-fallback-attempt-') ||
        name.startsWith('compact-')
      ) {
        await cp(path.join(live, name), path.join(dist, name));
      }
    }
    const script = path.resolve(import.meta.dirname, 'patch.py');
    const check = spawnSync(
      'python3',
      [script, '--dist', dist, '--root', dist, '--mode', 'check'],
      {
        encoding: 'utf8',
      },
    );
    assert.equal(check.status, 0, check.stderr || check.stdout);
    applyPatch(dist);
    const again = spawnSync(
      'python3',
      [script, '--dist', dist, '--root', dist, '--mode', 'apply'],
      {
        encoding: 'utf8',
      },
    );
    assert.equal(again.status, 0, again.stderr || again.stdout);
    for (const name of [
      'agent-scope-',
      'embedded-agent-',
      'model-fallback-runner-',
      'model-fallback-attempt-',
      'compact-',
    ]) {
      const files = (await import('node:fs/promises').then((fs) => fs.readdir(dist))).filter(
        (file) => file.startsWith(name),
      );
      for (const file of files) {
        const syntax = spawnSync(process.execPath, ['--check', path.join(dist, file)], {
          encoding: 'utf8',
        });
        assert.equal(syntax.status, 0, `${file}: ${syntax.stderr}`);
      }
    }
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});
