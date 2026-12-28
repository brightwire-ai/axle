// The harness default alignment check: the runner's resolved coder engine, the engine the Control
// API records, the runner image inventory and the audited coder version must agree.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkHarnessDefaultAlignment, commandBinary } from '../src/harness-default-align.mjs';
import { CLAUDE_CODER_COMMAND, OPENCLAW_CODER_COMMAND, resolveCoderEngine } from '../src/llm.mjs';

const OPENCLAW_VERSION = '2026.9.5';
const CLAUDE_VERSION = '2.1.278';

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function codes(result) {
  return result.findings.map((f) => f.code);
}

// An aligned OpenClaw deployment. Each test overrides the fields it is about.
function input(overrides = {}) {
  return {
    llmEnabled: true,
    engine: 'openclaw',
    command: null,
    controlApiEngine: null,
    renderedControlApiEngine: null,
    installedBinaries: ['openclaw'],
    auditedCoderVersion: OPENCLAW_VERSION,
    imageVersions: { openclaw: OPENCLAW_VERSION, claude: null },
    retainedCommand: null,
    mode: 'fresh',
    ...overrides,
  };
}

test('unset engine and command with LLM jobs enabled is a harness mismatch', () => {
  const result = checkHarnessDefaultAlignment(input({ engine: null }));
  assert.equal(result.runnerEngine, 'openclaw');
  assert.equal(result.runnerEngineSource, 'default');
  assert.equal(result.controlApiEngine, 'claude');
  assert.equal(result.runnerCommand, OPENCLAW_CODER_COMMAND);
  assert.deepEqual(codes(result), ['harness-mismatch']);
  assert.equal(result.findings[0].severity, 'error');
  assert.match(result.findings[0].message, /'openclaw'.*'claude'/);
  assert.equal(result.aligned, false);
});

test('the chart-rendered claude engine still mismatches the runner default', () => {
  const result = checkHarnessDefaultAlignment(
    input({ engine: null, renderedControlApiEngine: 'claude' }),
  );
  assert.equal(result.runnerEngine, 'openclaw');
  assert.equal(result.controlApiEngine, 'claude');
  assert.ok(codes(result).includes('harness-mismatch'));
  assert.equal(result.aligned, false);
});

test('a rendered engine equal to the runner default is aligned', () => {
  const result = checkHarnessDefaultAlignment(
    input({ engine: null, renderedControlApiEngine: ' OpenClaw ' }),
  );
  assert.equal(result.controlApiEngine, 'openclaw');
  assert.deepEqual(result.findings, []);
  assert.equal(result.aligned, true);
});

test('an explicit engine takes precedence over renderedControlApiEngine', () => {
  const result = checkHarnessDefaultAlignment(
    input({ engine: 'openclaw', renderedControlApiEngine: 'claude' }),
  );
  assert.equal(result.runnerEngine, 'openclaw');
  assert.equal(result.controlApiEngine, 'openclaw');
  assert.deepEqual(result.findings, []);
  assert.equal(result.aligned, true);
});

test('explicit openclaw on both sides with a matching image is aligned', () => {
  const result = checkHarnessDefaultAlignment(input({ controlApiEngine: 'openclaw' }));
  assert.deepEqual(result, {
    runnerEngine: 'openclaw',
    runnerEngineSource: 'engine',
    controlApiEngine: 'openclaw',
    runnerCommand: OPENCLAW_CODER_COMMAND,
    aligned: true,
    findings: [],
    expectedVersion: OPENCLAW_VERSION,
  });
});

test('engine names are compared trimmed and lowercased', () => {
  const result = checkHarnessDefaultAlignment(
    input({ engine: '  OpenClaw ', controlApiEngine: ' OPENCLAW' }),
  );
  assert.equal(result.runnerEngine, 'openclaw');
  assert.equal(result.controlApiEngine, 'openclaw');
  assert.equal(result.aligned, true);
});

test('explicit claude on an image with only openclaw is binary-missing', () => {
  const result = checkHarnessDefaultAlignment(
    input({
      engine: 'claude',
      auditedCoderVersion: CLAUDE_VERSION,
      imageVersions: { openclaw: OPENCLAW_VERSION, claude: CLAUDE_VERSION },
    }),
  );
  assert.equal(result.runnerEngine, 'claude');
  assert.equal(result.controlApiEngine, 'claude');
  assert.equal(result.runnerCommand, CLAUDE_CODER_COMMAND);
  assert.deepEqual(codes(result), ['binary-missing']);
  assert.match(result.findings[0].message, /'claude'/);
  assert.equal(result.aligned, false);
});

test('explicit claude on an image that installs claude is aligned', () => {
  const result = checkHarnessDefaultAlignment(
    input({
      engine: 'claude',
      installedBinaries: ['openclaw', '/usr/local/bin/claude.exe'],
      auditedCoderVersion: CLAUDE_VERSION,
      imageVersions: { openclaw: OPENCLAW_VERSION, claude: CLAUDE_VERSION },
    }),
  );
  assert.deepEqual(result.findings, []);
  assert.equal(result.expectedVersion, CLAUDE_VERSION);
  assert.equal(result.aligned, true);
});

test('an upgrade that retains a claude command on an openclaw-only image is incompatible', () => {
  const result = checkHarnessDefaultAlignment(
    input({ mode: 'upgrade', retainedCommand: 'claude -p --max-turns 120 {brief}' }),
  );
  assert.deepEqual(codes(result), ['retained-command-incompatible']);
  assert.equal(result.findings[0].severity, 'error');
  assert.equal(result.aligned, false);
});

test('a retained command is ignored on a fresh install', () => {
  const result = checkHarnessDefaultAlignment(
    input({ mode: 'fresh', retainedCommand: 'claude -p {brief}' }),
  );
  assert.deepEqual(result.findings, []);
});

test('an upgrade keeps a retained private command whose binary is installed', () => {
  const command = '/opt/tools/private-coder run --brief {brief-file}';
  const result = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      command,
      retainedCommand: command,
      controlApiEngine: 'openclaw',
      installedBinaries: ['openclaw', 'private-coder'],
    }),
  );
  assert.equal(result.runnerCommand, 'private-coder [redacted]');
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('--brief'));
  assert.ok(!serialized.includes('{brief-file}'));
  assert.deepEqual(
    result.findings.filter((f) => f.severity === 'error'),
    [],
  );
  assert.equal(result.aligned, true);
});

test('an upgrade with unset command resolves retainedCommand as the effective command', () => {
  const mismatch = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      engine: null,
      command: null,
      retainedCommand: 'claude -p --max-turns 120 {brief}',
      renderedControlApiEngine: 'openclaw',
      installedBinaries: ['openclaw', 'claude'],
      imageVersions: { openclaw: OPENCLAW_VERSION, claude: CLAUDE_VERSION },
      auditedCoderVersion: OPENCLAW_VERSION,
    }),
  );
  assert.equal(mismatch.runnerEngine, 'claude');
  assert.equal(mismatch.runnerEngineSource, 'command');
  assert.equal(mismatch.controlApiEngine, 'openclaw');
  assert.equal(mismatch.runnerCommand, 'claude [redacted]');
  assert.equal(mismatch.expectedVersion, CLAUDE_VERSION);
  assert.deepEqual(codes(mismatch), ['harness-mismatch', 'audited-version-mismatch']);
  assert.equal(mismatch.aligned, false);

  const unverifiable = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      engine: null,
      command: null,
      retainedCommand: 'claude -p --max-turns 120 {brief}',
      installedBinaries: ['openclaw', 'claude'],
      imageVersions: { openclaw: OPENCLAW_VERSION, claude: null },
      auditedCoderVersion: OPENCLAW_VERSION,
    }),
  );
  assert.equal(unverifiable.runnerEngine, 'claude');
  assert.equal(unverifiable.expectedVersion, null);
  assert.deepEqual(codes(unverifiable), ['audited-version-unverifiable']);
  assert.equal(unverifiable.aligned, false);

  const aligned = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      engine: null,
      command: null,
      retainedCommand: 'claude -p --max-turns 120 {brief}',
      controlApiEngine: 'claude',
      installedBinaries: ['openclaw', 'claude'],
      imageVersions: { openclaw: OPENCLAW_VERSION, claude: CLAUDE_VERSION },
      auditedCoderVersion: CLAUDE_VERSION,
    }),
  );
  assert.equal(aligned.runnerEngine, 'claude');
  assert.equal(aligned.runnerEngineSource, 'command');
  assert.equal(aligned.runnerCommand, 'claude [redacted]');
  assert.equal(aligned.expectedVersion, CLAUDE_VERSION);
  assert.deepEqual(aligned.findings, []);
  assert.equal(aligned.aligned, true);
});

test('an upgrade with an explicit command supersedes retainedCommand', () => {
  const overridden = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      engine: null,
      command: 'openclaw',
      retainedCommand: 'claude -p --max-turns 120 {brief}',
      renderedControlApiEngine: 'openclaw',
      installedBinaries: ['openclaw'],
      imageVersions: { openclaw: OPENCLAW_VERSION, claude: null },
      auditedCoderVersion: OPENCLAW_VERSION,
    }),
  );
  assert.equal(overridden.runnerEngine, 'openclaw');
  assert.equal(overridden.runnerEngineSource, 'command');
  assert.equal(overridden.controlApiEngine, 'openclaw');
  assert.equal(overridden.runnerCommand, 'openclaw');
  assert.deepEqual(overridden.findings, []);
  assert.equal(overridden.aligned, true);

  const malformedRetained = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      engine: 'openclaw',
      command: 'openclaw agent exec --json',
      retainedCommand: '/opt/tools/',
      installedBinaries: ['openclaw'],
    }),
  );
  assert.equal(malformedRetained.runnerCommand, 'openclaw [redacted]');
  assert.deepEqual(malformedRetained.findings, []);
  assert.equal(malformedRetained.aligned, true);

  const whitespaceCommand = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      command: '   ',
      retainedCommand: 'claude -p --max-turns 120 {brief}',
      installedBinaries: ['openclaw'],
    }),
  );
  assert.deepEqual(codes(whitespaceCommand), ['retained-command-incompatible']);
  assert.equal(whitespaceCommand.aligned, false);
});

test('a claude.exe command resolves to claude from the command', () => {
  const result = checkHarnessDefaultAlignment(
    input({
      engine: null,
      command: 'claude.exe -p {brief}',
      installedBinaries: ['claude'],
      auditedCoderVersion: CLAUDE_VERSION,
      imageVersions: { claude: CLAUDE_VERSION },
    }),
  );
  assert.equal(result.runnerEngine, 'claude');
  assert.equal(result.runnerEngineSource, 'command');
  // The Control API has a command and no engine, so it records no harness.
  assert.equal(result.controlApiEngine, '');
  assert.deepEqual(result.findings, []);
  assert.equal(result.aligned, true);
});

test('a command harness that differs from the recorded harness is a mismatch', () => {
  const result = checkHarnessDefaultAlignment(
    input({
      engine: null,
      command: '/usr/local/bin/claude -p {brief}',
      controlApiEngine: 'openclaw',
      installedBinaries: ['claude'],
      auditedCoderVersion: CLAUDE_VERSION,
      imageVersions: { claude: CLAUDE_VERSION },
    }),
  );
  assert.deepEqual(codes(result), ['harness-mismatch']);
});

test('the runner side follows resolveCoderEngine', () => {
  const cases = [
    { engine: null, command: null },
    { engine: '', command: 'openclaw agent exec' },
    { engine: null, command: 'claude -p' },
    { engine: null, command: '/bin/claude.exe -p' },
    { engine: null, command: 'private-coder run' },
    { engine: ' CLAUDE ', command: 'openclaw agent exec' },
  ];
  for (const { engine, command } of cases) {
    const result = checkHarnessDefaultAlignment(input({ engine, command }));
    assert.equal(result.runnerEngine, resolveCoderEngine({ engine, command }));
  }
});

test('an unknown explicit engine is reported and does not throw', () => {
  let result;
  assert.doesNotThrow(() => {
    result = checkHarnessDefaultAlignment(input({ engine: 'codex' }));
  });
  assert.equal(result.runnerEngine, 'unknown');
  assert.equal(result.runnerEngineSource, 'engine');
  assert.equal(result.controlApiEngine, 'unknown');
  assert.equal(result.runnerCommand, '');
  assert.equal(result.expectedVersion, null);
  assert.deepEqual(codes(result), ['unknown-engine']);
  assert.equal(result.findings[0].severity, 'error');
  assert.match(result.findings[0].message, /claude, openclaw/);
  assert.ok(!result.findings[0].message.includes('codex'));
  assert.equal(result.aligned, false);
});

test('an unknown Control API engine is reported and never aligned', () => {
  const result = checkHarnessDefaultAlignment(input({ controlApiEngine: 'codex' }));
  assert.equal(result.runnerEngine, 'openclaw');
  assert.equal(result.controlApiEngine, 'unknown');
  assert.deepEqual(codes(result), ['unknown-engine']);
  assert.equal(result.aligned, false);
});

test('an audited version that differs from the image version is a warning', () => {
  const result = checkHarnessDefaultAlignment(input({ auditedCoderVersion: CLAUDE_VERSION }));
  assert.equal(result.expectedVersion, OPENCLAW_VERSION);
  assert.deepEqual(codes(result), ['audited-version-mismatch']);
  assert.equal(result.findings[0].severity, 'warning');
  assert.match(result.findings[0].message, /'2\.1\.278'.*'2026\.9\.5'/);
  assert.equal(result.aligned, true);
});

test('a version warning does not clear an error', () => {
  const result = checkHarnessDefaultAlignment(
    input({ engine: null, auditedCoderVersion: CLAUDE_VERSION }),
  );
  assert.deepEqual(codes(result), ['harness-mismatch', 'audited-version-mismatch']);
  assert.equal(result.aligned, false);
});

test('a version that cannot be verified is never aligned', () => {
  for (const overrides of [
    { imageVersions: null },
    { imageVersions: { claude: CLAUDE_VERSION } },
    { imageVersions: { openclaw: '  ' } },
    { auditedCoderVersion: null },
  ]) {
    const result = checkHarnessDefaultAlignment(input(overrides));
    assert.deepEqual(codes(result), ['audited-version-unverifiable']);
    assert.equal(result.findings[0].severity, 'warning');
    assert.equal(result.aligned, false);
  }
});

test('an unknown inventory skips the binary checks and is never aligned', () => {
  for (const installedBinaries of [null, undefined, 'openclaw']) {
    const result = checkHarnessDefaultAlignment(
      input({
        installedBinaries,
        mode: 'upgrade',
        retainedCommand: 'claude -p {brief}',
      }),
    );
    assert.deepEqual(codes(result), ['inventory-unknown']);
    assert.equal(result.findings[0].severity, 'warning');
    assert.equal(result.aligned, false);
  }
});

test('an empty inventory is known and reports the missing binary', () => {
  const result = checkHarnessDefaultAlignment(input({ installedBinaries: [] }));
  assert.deepEqual(codes(result), ['binary-missing']);
});

test('non-empty commands with an empty basename fail closed', () => {
  const cmdResult = checkHarnessDefaultAlignment(
    input({
      command: '/opt/tools/',
      installedBinaries: ['openclaw'],
    }),
  );
  assert.deepEqual(codes(cmdResult), ['binary-missing']);
  assert.equal(cmdResult.runnerCommand, '[redacted]');
  assert.equal(cmdResult.aligned, false);

  const retainedResult = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      command: null,
      retainedCommand: '/opt/tools/',
      installedBinaries: ['openclaw'],
    }),
  );
  assert.deepEqual(codes(retainedResult), ['retained-command-incompatible']);
  assert.equal(retainedResult.runnerCommand, '[redacted]');
  assert.equal(retainedResult.aligned, false);
});

test('LLM jobs disabled gives no harness mismatch from the unset default', () => {
  for (const llmEnabled of [false, null, undefined, 'false']) {
    const result = checkHarnessDefaultAlignment(input({ llmEnabled, engine: null }));
    assert.equal(result.runnerEngine, 'openclaw');
    assert.equal(result.controlApiEngine, '');
    assert.ok(!codes(result).includes('harness-mismatch'));
  }
});

test('a missing input or missing fields fail closed without throwing', () => {
  for (const value of [undefined, null, {}, 'text', 7]) {
    const result = checkHarnessDefaultAlignment(value);
    assert.equal(result.runnerEngine, 'openclaw');
    assert.equal(result.runnerEngineSource, 'default');
    assert.equal(result.controlApiEngine, '');
    assert.equal(result.expectedVersion, null);
    assert.deepEqual(codes(result), ['inventory-unknown', 'audited-version-unverifiable']);
    assert.equal(result.aligned, false);
  }
});

test('inputs are not mutated', () => {
  const build = () =>
    input({
      engine: null,
      command: 'claude -p {brief}',
      mode: 'upgrade',
      retainedCommand: 'claude -p {brief}',
      installedBinaries: ['openclaw', 'claude.exe'],
      imageVersions: { openclaw: OPENCLAW_VERSION, claude: CLAUDE_VERSION },
    });
  const frozen = deepFreeze(build());
  const result = checkHarnessDefaultAlignment(frozen);
  assert.deepEqual(frozen, build());
  assert.equal(result.runnerEngine, 'claude');
});

test('valid release versions with optional v prefix and prerelease tag align', () => {
  const version = 'v2.1.278-rc.1';
  const result = checkHarnessDefaultAlignment(
    input({
      auditedCoderVersion: version,
      imageVersions: { openclaw: version, claude: null },
    }),
  );
  assert.equal(result.expectedVersion, version);
  assert.deepEqual(result.findings, []);
  assert.equal(result.aligned, true);
});

test('messages carry binary names only, never command arguments', () => {
  const fakeKey = ['sk', 'live', '01234567', '89abcdef'].join('-');
  const envVar = ['API', 'KEY'].join('_');
  const cases = [
    { command: `claude -p --api-key ${fakeKey} {brief}` },
    { mode: 'upgrade', retainedCommand: `claude --token=${fakeKey} -p {brief}` },
    // An environment prefix is parsed as the first token; it must not be printed either.
    { command: `${envVar}=${fakeKey} claude -p {brief}` },
    { mode: 'upgrade', retainedCommand: `${envVar}=${fakeKey} claude -p {brief}` },
    { engine: `claude --api-key ${fakeKey}` },
    { engine: `token=${fakeKey}` },
    { controlApiEngine: `token=${fakeKey}` },
    { auditedCoderVersion: `1.0 ${fakeKey}` },
  ];
  for (const overrides of cases) {
    const result = checkHarnessDefaultAlignment(input({ engine: null, ...overrides }));
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(fakeKey));
    assert.ok(!serialized.includes('--api-key'));
    assert.ok(!serialized.includes('--token'));
    assert.ok(!serialized.includes('{brief}'));
    assert.ok(result.findings.length > 0);
    for (const finding of result.findings) {
      assert.ok(!finding.message.includes(fakeKey), finding.code);
      assert.ok(!finding.message.includes('--api-key'), finding.code);
      assert.ok(!finding.message.includes('{brief}'), finding.code);
    }
  }
});

test('bare secret-shaped values are redacted in all diagnostic fields and findings', () => {
  const fakePat = ['gh', 'p_', '01234567', '89abcdef'].join('');
  const fakeLive = ['sk', 'live', '01234567', '89abcdef'].join('-');
  const fakeAws = ['AK', 'IA', '01234567', '89ABCDEF'].join('');

  for (const value of [fakePat, fakeLive, fakeAws]) {
    const badEngine = checkHarnessDefaultAlignment(input({ engine: value }));
    assert.equal(badEngine.runnerEngine, 'unknown');
    assert.ok(codes(badEngine).includes('unknown-engine'));
    assert.equal(badEngine.aligned, false);
    assert.ok(!JSON.stringify(badEngine).includes(value));

    const badControlApi = checkHarnessDefaultAlignment(input({ controlApiEngine: value }));
    assert.equal(badControlApi.controlApiEngine, 'unknown');
    assert.ok(codes(badControlApi).includes('unknown-engine'));
    assert.equal(badControlApi.aligned, false);
    assert.ok(!JSON.stringify(badControlApi).includes(value));

    const badRendered = checkHarnessDefaultAlignment(
      input({ engine: null, renderedControlApiEngine: value }),
    );
    assert.equal(badRendered.controlApiEngine, 'unknown');
    assert.ok(codes(badRendered).includes('unknown-engine'));
    assert.equal(badRendered.aligned, false);
    assert.ok(!JSON.stringify(badRendered).includes(value));

    const badAudited = checkHarnessDefaultAlignment(input({ auditedCoderVersion: value }));
    assert.deepEqual(codes(badAudited), ['audited-version-unverifiable']);
    assert.equal(badAudited.aligned, false);
    assert.ok(!JSON.stringify(badAudited).includes(value));

    const badAuditedSuffix = checkHarnessDefaultAlignment(
      input({ auditedCoderVersion: `1.0.0-${value}` }),
    );
    assert.deepEqual(codes(badAuditedSuffix), ['audited-version-unverifiable']);
    assert.equal(badAuditedSuffix.aligned, false);
    assert.ok(!JSON.stringify(badAuditedSuffix).includes(value));

    const badImageVer = checkHarnessDefaultAlignment(input({ imageVersions: { openclaw: value } }));
    assert.equal(badImageVer.expectedVersion, null);
    assert.deepEqual(codes(badImageVer), ['audited-version-unverifiable']);
    assert.equal(badImageVer.aligned, false);
    assert.ok(!JSON.stringify(badImageVer).includes(value));

    const matchingBadVersions = checkHarnessDefaultAlignment(
      input({
        auditedCoderVersion: value,
        imageVersions: { openclaw: value },
      }),
    );
    assert.equal(matchingBadVersions.expectedVersion, null);
    assert.deepEqual(codes(matchingBadVersions), ['audited-version-unverifiable']);
    assert.equal(matchingBadVersions.aligned, false);
    assert.ok(!JSON.stringify(matchingBadVersions).includes(value));
  }

  for (const command of [fakePat, `/usr/local/bin/${fakeLive}`]) {
    const token = command.includes(fakePat) ? fakePat : fakeLive;
    const cmdMissing = checkHarnessDefaultAlignment(
      input({
        engine: 'openclaw',
        command,
        installedBinaries: ['openclaw'],
      }),
    );
    assert.equal(cmdMissing.runnerCommand, '[redacted]');
    assert.ok(codes(cmdMissing).includes('binary-missing'));
    const finding = cmdMissing.findings.find((f) => f.code === 'binary-missing');
    assert.ok(finding.message.includes('(not printable)'));
    assert.equal(cmdMissing.aligned, false);
    assert.ok(!JSON.stringify(cmdMissing).includes(token));
  }

  const retainedMissing = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      engine: 'openclaw',
      command: null,
      retainedCommand: fakePat,
      installedBinaries: ['openclaw'],
    }),
  );
  assert.equal(retainedMissing.runnerCommand, '[redacted]');
  assert.ok(codes(retainedMissing).includes('retained-command-incompatible'));
  const retainedFinding = retainedMissing.findings.find(
    (f) => f.code === 'retained-command-incompatible',
  );
  assert.ok(retainedFinding.message.includes('(not printable)'));
  assert.equal(retainedMissing.aligned, false);
  assert.ok(!JSON.stringify(retainedMissing).includes(fakePat));
});

test('serialized results redact command arguments, paths, and env prefixes even when aligned', () => {
  const fakeKey = ['sk', 'live', '01234567', '89abcdef'].join('-');
  const envVar = ['API', 'KEY'].join('_');

  const withCmdArgs = checkHarnessDefaultAlignment(
    input({
      engine: null,
      command: `claude --api-key ${fakeKey}`,
      installedBinaries: ['openclaw', 'claude'],
      imageVersions: { claude: CLAUDE_VERSION },
      auditedCoderVersion: CLAUDE_VERSION,
    }),
  );
  assert.equal(withCmdArgs.runnerCommand, 'claude [redacted]');
  assert.equal(withCmdArgs.aligned, true);
  assert.ok(!JSON.stringify(withCmdArgs).includes(fakeKey));
  assert.ok(!JSON.stringify(withCmdArgs).includes('--api-key'));

  const withRetainedArgs = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      engine: null,
      command: null,
      retainedCommand: `claude --token=${fakeKey} -p {brief}`,
      installedBinaries: ['openclaw', 'claude'],
      imageVersions: { claude: CLAUDE_VERSION },
      auditedCoderVersion: CLAUDE_VERSION,
    }),
  );
  assert.equal(withRetainedArgs.runnerCommand, 'claude [redacted]');
  assert.equal(withRetainedArgs.aligned, true);
  assert.ok(!JSON.stringify(withRetainedArgs).includes(fakeKey));
  assert.ok(!JSON.stringify(withRetainedArgs).includes('--token'));
  assert.ok(!JSON.stringify(withRetainedArgs).includes('{brief}'));

  const withEnvPrefix = checkHarnessDefaultAlignment(
    input({
      engine: null,
      command: `${envVar}=${fakeKey} claude -p {brief}`,
      installedBinaries: ['openclaw', 'claude'],
      imageVersions: { openclaw: OPENCLAW_VERSION, claude: CLAUDE_VERSION },
      auditedCoderVersion: OPENCLAW_VERSION,
    }),
  );
  assert.equal(withEnvPrefix.runnerCommand, '[redacted]');
  assert.ok(!JSON.stringify(withEnvPrefix).includes(fakeKey));
  assert.ok(!JSON.stringify(withEnvPrefix).includes(envVar));

  const withSecretPath = checkHarnessDefaultAlignment(
    input({
      engine: null,
      command: `/srv/secret-${fakeKey}/bin/claude`,
      installedBinaries: ['openclaw', 'claude'],
      imageVersions: { claude: CLAUDE_VERSION },
      auditedCoderVersion: CLAUDE_VERSION,
    }),
  );
  assert.equal(withSecretPath.runnerCommand, 'claude');
  assert.equal(withSecretPath.aligned, true);
  assert.ok(!JSON.stringify(withSecretPath).includes(fakeKey));
  assert.ok(!JSON.stringify(withSecretPath).includes('/srv/'));
});

test('env prefixes and quoted first tokens containing slashes never leak their tail', () => {
  const envVar = ['API', 'KEY'].join('_');
  const slashHead = ['c2Vj', 'cmV0'].join('');
  const slashTail = ['TAIL', 'MARK', '9'].join('');
  const fakePass = ['pa', 'ss'].join('');
  const slashEnv = `${envVar}=${slashHead}/${slashTail} claude -p {brief}`;
  const cmdResult = checkHarnessDefaultAlignment(
    input({
      engine: null,
      command: slashEnv,
      installedBinaries: ['openclaw', 'claude'],
    }),
  );
  assert.equal(cmdResult.runnerCommand, '[redacted]');
  assert.ok(codes(cmdResult).includes('binary-missing'));
  const cmdMissing = cmdResult.findings.find((f) => f.code === 'binary-missing');
  assert.ok(cmdMissing.message.includes('(not printable)'));
  const cmdSerialized = JSON.stringify(cmdResult);
  assert.ok(!cmdSerialized.includes(slashTail));
  assert.ok(!cmdSerialized.includes(slashHead));
  assert.ok(!cmdSerialized.includes(envVar));

  const retainedResult = checkHarnessDefaultAlignment(
    input({
      mode: 'upgrade',
      engine: null,
      command: null,
      retainedCommand: slashEnv,
      installedBinaries: ['openclaw', 'claude'],
    }),
  );
  assert.equal(retainedResult.runnerCommand, '[redacted]');
  assert.ok(codes(retainedResult).includes('retained-command-incompatible'));
  const retainedMissing = retainedResult.findings.find(
    (f) => f.code === 'retained-command-incompatible',
  );
  assert.ok(retainedMissing.message.includes('(not printable)'));
  const retainedSerialized = JSON.stringify(retainedResult);
  assert.ok(!retainedSerialized.includes(slashTail));
  assert.ok(!retainedSerialized.includes(slashHead));
  assert.ok(!retainedSerialized.includes(envVar));

  const urlEnv = `${envVar}=https://user:${fakePass}@example.com/${slashTail} claude -p {brief}`;
  const urlEnvResult = checkHarnessDefaultAlignment(
    input({
      engine: null,
      command: urlEnv,
      installedBinaries: ['openclaw', 'claude'],
    }),
  );
  assert.equal(urlEnvResult.runnerCommand, '[redacted]');
  const urlSerialized = JSON.stringify(urlEnvResult);
  assert.ok(!urlSerialized.includes(slashTail));
  assert.ok(!urlSerialized.includes(fakePass));
  assert.ok(!urlSerialized.includes('example.com'));

  for (const quoted of [
    `"/srv/secret/${slashTail} arg" -p {brief}`,
    `'/srv/secret/${slashTail} arg' -p {brief}`,
  ]) {
    const quotedResult = checkHarnessDefaultAlignment(
      input({
        engine: null,
        command: quoted,
        installedBinaries: ['openclaw', 'claude'],
      }),
    );
    assert.equal(quotedResult.runnerCommand, '[redacted]');
    assert.ok(codes(quotedResult).includes('binary-missing'));
    const quotedMissing = quotedResult.findings.find((f) => f.code === 'binary-missing');
    assert.ok(quotedMissing.message.includes('(not printable)'));
    const quotedSerialized = JSON.stringify(quotedResult);
    assert.ok(!quotedSerialized.includes(slashTail));
    assert.ok(!quotedSerialized.includes('/srv/secret'));
  }

  const parityCommand = `${envVar}=${slashHead}/claude claude -p {brief}`;
  const parityResult = checkHarnessDefaultAlignment(
    input({
      engine: null,
      command: parityCommand,
      installedBinaries: ['openclaw', 'claude'],
    }),
  );
  assert.equal(
    parityResult.runnerEngine,
    resolveCoderEngine({ engine: null, command: parityCommand }),
  );
  assert.equal(parityResult.runnerEngine, 'claude');
  assert.equal(parityResult.runnerCommand, '[redacted]');
  const paritySerialized = JSON.stringify(parityResult);
  assert.ok(!paritySerialized.includes(slashHead));
  assert.ok(!paritySerialized.includes(envVar));
});

test('the same input gives the same result', () => {
  const value = input({
    engine: null,
    command: 'openclaw agent exec',
    controlApiEngine: 'claude',
    installedBinaries: [],
    mode: 'upgrade',
    retainedCommand: 'claude -p {brief}',
    auditedCoderVersion: CLAUDE_VERSION,
  });
  const first = checkHarnessDefaultAlignment(value);
  const second = checkHarnessDefaultAlignment(value);
  assert.deepEqual(first, second);
  assert.notEqual(first.findings, second.findings);
  assert.deepEqual(codes(first), [
    'harness-mismatch',
    'binary-missing',
    'audited-version-mismatch',
  ]);

  const retainedValue = input({
    engine: null,
    command: null,
    controlApiEngine: 'openclaw',
    installedBinaries: [],
    mode: 'upgrade',
    retainedCommand: 'claude -p {brief}',
    imageVersions: { openclaw: OPENCLAW_VERSION, claude: CLAUDE_VERSION },
    auditedCoderVersion: OPENCLAW_VERSION,
  });
  const retainedFirst = checkHarnessDefaultAlignment(retainedValue);
  const retainedSecond = checkHarnessDefaultAlignment(retainedValue);
  assert.deepEqual(retainedFirst, retainedSecond);
  assert.notEqual(retainedFirst.findings, retainedSecond.findings);
  assert.deepEqual(codes(retainedFirst), [
    'harness-mismatch',
    'retained-command-incompatible',
    'audited-version-mismatch',
  ]);
});

test('commandBinary returns the basename of the first token', () => {
  assert.equal(commandBinary('openclaw agent exec --json'), 'openclaw');
  assert.equal(commandBinary('/usr/local/bin/claude -p {brief}'), 'claude');
  assert.equal(commandBinary('  ./bin/claude.exe\t-p'), 'claude.exe');
  assert.equal(commandBinary('claude.exe'), 'claude.exe');
  assert.equal(commandBinary('/opt/tools/'), '');
  assert.equal(commandBinary(''), '');
  assert.equal(commandBinary('   '), '');
  assert.equal(commandBinary(null), '');
  assert.equal(commandBinary(undefined), '');
});
