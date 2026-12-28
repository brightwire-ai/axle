// Pure check that the coder harness the runner spawns, the harness the Control API records, the
// binaries in the runner image and the audited coder version agree. It reads nothing and changes
// nothing: the caller passes every fact in, and the result says where they disagree.
//
// This Batch 1 contract seam is not yet wired for runtime enforcement (no callers yet) and changes
// no defaults. Follow-up integration is tracked in #2796 (Batch 2) to wire it into
// services/runner/src/llm.mjs, services/control-api/src/config.js, and charts/axle-hub
// upgrade/preflight checks.
//
// The runner side uses resolveCoderEngine, so this check follows the runner's real resolution.
// The Control API side repeats the `llm.harness` rule in services/control-api/src/config.js: an
// explicit engine wins, and with LLM jobs enabled and no command it records `claude`.

import { CODER_ENGINES, defaultCoderCommand, resolveCoderEngine } from './llm.mjs';

const UNKNOWN = 'unknown';
// Strict binary basename shape, always combined with known-engine or inventory membership.
const SAFE_BINARY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Strict numeric release version (e.g. 2026.9.5, 2.1.278, v2.1.278-rc.1). Rejects
// bare tokens or arbitrary alphanumeric suffixes that could carry credential material.
const SAFE_VERSION =
  /^v?\d{1,6}\.\d{1,6}(?:\.\d{1,6})?(?:-(?:alpha|beta|rc|dev|next|nightly|preview|\d{1,4})(?:\.?\d{1,4})?)?$/i;
// A command's first token must not carry an assignment or shell quote, or splitting on `/`
// could expose the trailing segment of a secret env value or quoted string.
const UNSAFE_TOKEN = /[="'`]/;

function text(value) {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function engineName(value) {
  return text(value).toLowerCase();
}

function safeVersion(value) {
  const v = text(value);
  return SAFE_VERSION.test(v) ? v : '';
}

function printable(value, fallback) {
  return value ? `'${value}'` : fallback;
}

function firstToken(command) {
  return /^[^\s]+/.exec(String(command || '').trim())?.[0] || '';
}

/** First shell token of `command`, reduced to its basename. '' when the command is empty. */
export function commandBinary(command) {
  const token = firstToken(command);
  return token.split('/').pop() || '';
}

function safeCommandBinary(command, inventory) {
  const token = firstToken(command);
  if (!token || UNSAFE_TOKEN.test(token)) return '';
  const binary = token.split('/').pop() || '';
  if (!SAFE_BINARY.test(binary)) return '';
  const key = binaryKey(binary);
  if (!CODER_ENGINES.includes(key) && !inventory?.has(key)) return '';
  return binary;
}

function redactCommand(command, inventory) {
  const binary = safeCommandBinary(command, inventory);
  if (!binary) return '[redacted]';
  return /\s/.test(command) ? `${binary} [redacted]` : binary;
}

// `claude.exe` and `claude` are the same binary for the inventory comparison.
function binaryKey(name) {
  const base = text(name).split('/').pop() || '';
  return base.endsWith('.exe') ? base.slice(0, -'.exe'.length) : base;
}

function resolveRunner(engine, command) {
  let runnerEngine;
  try {
    runnerEngine = resolveCoderEngine({ engine, command });
  } catch {
    runnerEngine = UNKNOWN;
  }
  let runnerEngineSource = 'default';
  if (engine) runnerEngineSource = 'engine';
  else if (['openclaw', 'claude', 'claude.exe'].includes(commandBinary(command)))
    runnerEngineSource = 'command';
  return { runnerEngine, runnerEngineSource };
}

function resolveControlApi({ given, engine, rendered, command, llmEnabled }) {
  let value = given;
  if (!value) {
    value = engine || rendered;
    if (!value && llmEnabled && !command) value = 'claude';
  }
  if (!value) return '';
  return CODER_ENGINES.includes(value) ? value : UNKNOWN;
}

/**
 * Report whether the runner harness, the Control API harness, the image inventory and the audited
 * coder version agree. On `upgrade`, an unset `command` falls back to `retainedCommand`; an
 * explicit `command` supersedes `retainedCommand` for engine, Control API, binary, and version
 * checks. Caller-supplied commands are redacted in `runnerCommand` so serialized results never
 * expose command arguments, paths, env prefixes, or unknown/uninstalled command binaries. Unknown
 * engines are redacted opaquely, and `expectedVersion` and `auditedCoderVersion` are strictly
 * validated as release versions (failing closed when invalid). Never throws on an unknown engine;
 * that is a finding. `aligned` is true only when every check ran and none failed, so a missing
 * fact cannot pass as agreement.
 */
export function checkHarnessDefaultAlignment(input) {
  const src = input && typeof input === 'object' ? input : {};
  const llmEnabled = src.llmEnabled === true || src.llmEnabled === 'true';
  const engine = engineName(src.engine);
  const command = text(src.command);
  const retainedCommand = text(src.retainedCommand);
  const isUpgrade = src.mode === 'upgrade';
  const effectiveCommand = command || (isUpgrade ? retainedCommand : '');
  const usingRetained = !command && isUpgrade && Boolean(retainedCommand);
  const inventory = Array.isArray(src.installedBinaries)
    ? new Set(src.installedBinaries.map(binaryKey).filter(Boolean))
    : null;
  const findings = [];
  const add = (code, severity, message) => findings.push({ code, severity, message });

  const { runnerEngine, runnerEngineSource } = resolveRunner(engine, effectiveCommand);
  const runnerKnown = runnerEngine !== UNKNOWN;
  if (!runnerKnown)
    add(
      'unknown-engine',
      'error',
      `The runner coder engine is not one of ${CODER_ENGINES.join(', ')}.`,
    );

  const controlApiEngine = resolveControlApi({
    given: engineName(src.controlApiEngine),
    engine,
    rendered: engineName(src.renderedControlApiEngine),
    command: effectiveCommand,
    llmEnabled,
  });
  // The runner finding above already covers an unknown engine both sides share.
  if (controlApiEngine === UNKNOWN && runnerKnown)
    add(
      'unknown-engine',
      'error',
      `The Control API records a coder engine that is not one of ${CODER_ENGINES.join(', ')}.`,
    );

  if (llmEnabled && runnerKnown && CODER_ENGINES.includes(controlApiEngine)) {
    if (runnerEngine !== controlApiEngine)
      add(
        'harness-mismatch',
        'error',
        `The runner spawns '${runnerEngine}' (from ${runnerEngineSource}) but the Control API records '${controlApiEngine}'.`,
      );
  }

  const rawRunnerCommand =
    effectiveCommand || (runnerKnown ? defaultCoderCommand(runnerEngine) : '');
  const runnerCommand = effectiveCommand
    ? redactCommand(effectiveCommand, inventory)
    : runnerKnown
      ? defaultCoderCommand(runnerEngine)
      : '';

  if (!inventory) {
    add(
      'inventory-unknown',
      'warning',
      'The runner image inventory is unknown, so the binary checks were skipped and the result is not proven compatible.',
    );
  } else if (usingRetained) {
    const retained = commandBinary(retainedCommand);
    if (!retained)
      add(
        'retained-command-incompatible',
        'error',
        'The command retained from the previous release has no executable binary name, so it cannot be matched against the runner image.',
      );
    else if (!inventory.has(binaryKey(retained)))
      add(
        'retained-command-incompatible',
        'error',
        `The command retained from the previous release needs the binary ${printable(safeCommandBinary(retainedCommand, inventory), '(not printable)')}, which the runner image does not install.`,
      );
  } else if (rawRunnerCommand) {
    const binary = commandBinary(rawRunnerCommand);
    if (!binary)
      add(
        'binary-missing',
        'error',
        'The runner command has no executable binary name, so it cannot be matched against the runner image.',
      );
    else if (!inventory.has(binaryKey(binary)))
      add(
        'binary-missing',
        'error',
        `The runner command needs the binary ${printable(safeCommandBinary(rawRunnerCommand, inventory), '(not printable)')}, which the runner image does not install.`,
      );
  }

  const rawAudited = text(src.auditedCoderVersion);
  const auditedVersion = safeVersion(rawAudited);
  const versions =
    src.imageVersions && typeof src.imageVersions === 'object' ? src.imageVersions : {};
  const rawExpectedVersion = runnerKnown ? text(versions[runnerEngine]) : '';
  const expectedVersion = safeVersion(rawExpectedVersion) || null;
  if (runnerKnown) {
    if (!rawExpectedVersion)
      add(
        'audited-version-unverifiable',
        'warning',
        `The image inventory has no version for '${runnerEngine}', so the audited coder version cannot be verified.`,
      );
    else if (!expectedVersion)
      add(
        'audited-version-unverifiable',
        'warning',
        `The image inventory version for '${runnerEngine}' is not a valid version string, so the audited coder version cannot be verified.`,
      );
    else if (!rawAudited)
      add(
        'audited-version-unverifiable',
        'warning',
        `No audited coder version was supplied to compare with the image's '${runnerEngine}' version.`,
      );
    else if (!auditedVersion)
      add(
        'audited-version-unverifiable',
        'warning',
        `The audited coder version is not a valid version string, so it cannot be verified against the image's '${runnerEngine}' version.`,
      );
    else if (auditedVersion !== expectedVersion)
      add(
        'audited-version-mismatch',
        'warning',
        `The audited coder version '${auditedVersion}' differs from the image's '${runnerEngine}' version '${expectedVersion}'.`,
      );
  }

  const blocking = new Set(['inventory-unknown', 'audited-version-unverifiable']);
  const aligned = !findings.some((f) => f.severity === 'error' || blocking.has(f.code));

  return {
    runnerEngine,
    runnerEngineSource,
    controlApiEngine,
    runnerCommand,
    aligned,
    findings,
    expectedVersion,
  };
}
