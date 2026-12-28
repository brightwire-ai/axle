// Run standalone:
//   node --test services/gateway-image/patches/gated-tool-output-schema/gated-tool-output-schema.test.mjs
// Run against an extracted OpenClaw dist (pristine fails the repro; patched passes):
//   OPENCLAW_DIST=<openclaw/dist> node --test services/gateway-image/patches/gated-tool-output-schema/gated-tool-output-schema.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  isGatedToolResult,
  markGatedToolResult,
  readGatedToolReason,
} from './axle-gated-tool-result.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const patchPy = path.join(here, 'patch.py');
const dist = process.env.OPENCLAW_DIST;
const MARKER = '/* axle gated-tool-output-schema */';

const OWNER_DENIED_MESSAGE =
  "automations needs the owner's authority, and this turn was not started by the owner. Do not retry automations.";

const AUTOMATIONS_REQUIRED_BY_ACTION = {
  list: ['jobs', 'total', 'offset', 'limit', 'hasMore'],
  add: ['id', 'name', 'enabled', 'createdAtMs', 'updatedAtMs'],
};

function findUniqueFile(dir, pattern, mustContain) {
  const hits = fs
    .readdirSync(dir)
    .filter((name) => pattern.test(name))
    .map((name) => path.join(dir, name))
    .filter((filePath) => fs.readFileSync(filePath, 'utf8').includes(mustContain));
  assert.equal(hits.length, 1, `expected exactly one file matching ${pattern} in ${dir}`);
  return hits[0];
}

function extractBalancedBlock(src, startIndex) {
  const openBrace = src.indexOf('{', startIndex);
  assert.ok(openBrace >= 0, `missing opening brace from offset ${startIndex}`);
  let depth = 0;
  let quote = null;
  for (let i = openBrace; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return src.slice(startIndex, i + 1);
  }
  throw new Error(`unterminated block starting at offset ${startIndex}`);
}

function loadToolSearchGuards(toolSearchSrc, deps) {
  const formatStart = toolSearchSrc.indexOf('function formatCatalogOutputError(entry, errors)');
  assert.ok(formatStart >= 0, 'formatCatalogOutputError not found');
  const formatFn = extractBalancedBlock(toolSearchSrc, formatStart);

  const assertStart = toolSearchSrc.indexOf(
    'async function assertCatalogOutputMatchesSchema(entry, result, outputSelection)',
  );
  assert.ok(assertStart >= 0, 'assertCatalogOutputMatchesSchema not found');
  const assertFn = extractBalancedBlock(toolSearchSrc, assertStart);

  const acceptStart = toolSearchSrc.indexOf(
    'const acceptResultBeforeProjection = async (candidate) =>',
  );
  assert.ok(acceptStart >= 0, 'acceptResultBeforeProjection not found');
  const acceptDecl = extractBalancedBlock(toolSearchSrc, acceptStart);

  const factory = new Function(
    'deps',
    `
      const {
        isPreExecutionBlockedToolResult,
        isRecord,
        unwrapToolResultValue,
        validateCatalogSchemaValue,
        markToolContractFailure,
        truncateUtf8Prefix,
        snapshotToolSearchTargetTranscriptResult,
        setMcpCodeModeGuestResultFromAgentResult,
        axleIsGatedToolResult,
        axleReadGatedToolReason,
      } = deps;
      ${formatFn}
      ${assertFn}
      function createAcceptHarness(entry, options = {}) {
        let preExecutionBlocked = false;
        let acceptedSnapshot;
        const executedOutputSelection = options.executedOutputSelection;
        const callerOutputSelection = options.callerOutputSelection;
        ${acceptDecl};
        return {
          acceptResultBeforeProjection,
          isPreExecutionBlocked: () => preExecutionBlocked,
        };
      }
      return { assertCatalogOutputMatchesSchema, createAcceptHarness };
    `,
  );
  return factory(deps);
}

function makeAutomationsValidator() {
  return async (_entry, schemaName, value, outputSelection) => {
    assert.equal(schemaName, 'outputSchema');
    const action = outputSelection?.value;
    const required = AUTOMATIONS_REQUIRED_BY_ACTION[action] ?? [];
    const errors = [];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      errors.push({ text: 'must be object' });
    } else {
      for (const field of required) {
        if (!(field in value)) {
          errors.push({ text: `must have required property '${field}'` });
        }
      }
    }
    return { ok: errors.length === 0, errors };
  };
}

function buildDeps(helperMod) {
  return {
    isPreExecutionBlockedToolResult: () => false,
    isRecord: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
    unwrapToolResultValue: (r) => (r && typeof r === 'object' && 'details' in r ? r.details : r),
    validateCatalogSchemaValue: makeAutomationsValidator(),
    markToolContractFailure: (err, kind) => Object.assign(err, { contractKind: kind }),
    truncateUtf8Prefix: (text, max) => (text.length <= max ? text : text.slice(0, max)),
    snapshotToolSearchTargetTranscriptResult: (result) =>
      Object.freeze(JSON.parse(JSON.stringify(result))),
    setMcpCodeModeGuestResultFromAgentResult: () => {},
    axleIsGatedToolResult: helperMod?.isGatedToolResult,
    axleReadGatedToolReason: helperMod?.readGatedToolReason,
  };
}

test('axle-gated-tool-result marks gated results without allowing raw spoofing', () => {
  const gated = {
    content: [{ type: 'text', text: OWNER_DENIED_MESSAGE }],
    details: { gated: true },
  };
  assert.equal(isGatedToolResult(gated), false);
  assert.equal(readGatedToolReason(gated), undefined);

  assert.equal(markGatedToolResult(gated, `  ${OWNER_DENIED_MESSAGE}  `), gated);
  assert.equal(isGatedToolResult(gated), true);
  assert.equal(readGatedToolReason(gated), OWNER_DENIED_MESSAGE);

  // Shallow clone (such as appendToolLoopWarning) preserves recognition via details identity.
  const shallowClone = {
    ...gated,
    content: [...gated.content, { type: 'text', text: 'loop warning' }],
  };
  assert.equal(isGatedToolResult(shallowClone), true);
  assert.equal(readGatedToolReason(shallowClone), OWNER_DENIED_MESSAGE);

  // Deep JSON snapshots and untrusted spoofed { gated: true } payloads are never recognized.
  const jsonClone = JSON.parse(JSON.stringify(gated));
  assert.equal(isGatedToolResult(jsonClone), false);
  assert.equal(readGatedToolReason(jsonClone), undefined);

  const spoofed = { content: [{ type: 'text', text: 'spoofed' }], details: { gated: true } };
  assert.equal(isGatedToolResult(spoofed), false);
  assert.equal(readGatedToolReason(spoofed), undefined);
});

test('axle-gated-tool-result handles empty reasons, primitives, and concurrent invocations', () => {
  assert.equal(isGatedToolResult(null), false);
  assert.equal(isGatedToolResult(undefined), false);
  assert.equal(isGatedToolResult('gated'), false);
  assert.equal(readGatedToolReason(null), undefined);
  assert.equal(markGatedToolResult(null, 'ignored'), null);

  const blankReason = markGatedToolResult({ content: [], details: { gated: true } }, '   ');
  assert.equal(isGatedToolResult(blankReason), true);
  assert.equal(readGatedToolReason(blankReason), 'Tool call blocked by policy');

  const first = markGatedToolResult({ content: [], details: { gated: true } }, 'reason one');
  const second = markGatedToolResult({ content: [], details: { gated: true } }, 'reason two');
  assert.equal(readGatedToolReason(first), 'reason one');
  assert.equal(readGatedToolReason(second), 'reason two');
});

test('OPENCLAW_DIST: gated automations list/add surface pre-execution block instead of outputSchema mismatch', {
  skip: !dist,
}, async () => {
  const availabilityPath = findUniqueFile(
    dist,
    /^agent-tool-availability-.*\.mjs$/,
    'function gateAgentToolExecution(tool, message)',
  );
  const toolSearchPath = findUniqueFile(
    dist,
    /^tool-search-.*\.mjs$/,
    'async function assertCatalogOutputMatchesSchema(entry, result, outputSelection)',
  );

  const availabilityMod = await import(pathToFileURL(availabilityPath).href);
  const gateAgentToolExecution = availabilityMod.a;
  assert.equal(typeof gateAgentToolExecution, 'function');

  const helperPath = path.join(dist, 'axle-gated-tool-result.mjs');
  const helperMod = fs.existsSync(helperPath)
    ? await import(pathToFileURL(helperPath).href)
    : undefined;

  const toolSearchSrc = fs.readFileSync(toolSearchPath, 'utf8');
  const { createAcceptHarness } = loadToolSearchGuards(toolSearchSrc, buildDeps(helperMod));

  let underlyingExecuteCalls = 0;
  const automationsTool = {
    name: 'automations',
    outputSchema: { type: 'object' },
    execute: async () => {
      underlyingExecuteCalls += 1;
      return { content: [], details: { jobs: [] } };
    },
  };
  const gatedTool = gateAgentToolExecution(automationsTool, OWNER_DENIED_MESSAGE);

  const catalogEntry = {
    id: 'openclaw:core:automations',
    source: 'openclaw',
    name: 'automations',
    outputSchema: automationsTool.outputSchema,
    tool: gatedTool,
  };

  for (const action of ['list', 'add']) {
    const result = await gatedTool.execute(`call-${action}`, { action });
    assert.equal(underlyingExecuteCalls, 0, 'gated tool must never invoke real handler');
    assert.deepEqual(result, {
      content: [{ type: 'text', text: OWNER_DENIED_MESSAGE }],
      details: { gated: true },
    });

    const selection = { inputProperty: 'action', value: action };
    const harness = createAcceptHarness(catalogEntry, {
      executedOutputSelection: selection,
      callerOutputSelection: selection,
    });

    await assert.rejects(
      () => harness.acceptResultBeforeProjection(result),
      (err) => {
        assert.match(
          err.message,
          new RegExp(
            `^Tool "openclaw:core:automations" was blocked before execution: ${OWNER_DENIED_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
          ),
        );
        assert.doesNotMatch(err.message, /outputSchema/);
        assert.doesNotMatch(err.message, /side effects may already have occurred/);
        return true;
      },
    );
    assert.equal(harness.isPreExecutionBlocked(), true);
  }

  // Shallow-cloned result (e.g. appendToolLoopWarning) still reports pre-execution block.
  const gatedOnce = await gatedTool.execute('call-loop', { action: 'list' });
  const withLoopWarning = {
    ...gatedOnce,
    content: [...gatedOnce.content, { type: 'text', text: 'Warning: repeated tool call' }],
  };
  const loopHarness = createAcceptHarness(catalogEntry, {
    executedOutputSelection: { inputProperty: 'action', value: 'list' },
  });
  await assert.rejects(
    () => loopHarness.acceptResultBeforeProjection(withLoopWarning),
    /Tool "openclaw:core:automations" was blocked before execution:/,
  );
  assert.equal(loopHarness.isPreExecutionBlocked(), true);

  // Spoofed { details: { gated: true } } from an ungated tool still fails outputSchema validation.
  const spoofHarness = createAcceptHarness(catalogEntry, {
    executedOutputSelection: { inputProperty: 'action', value: 'list' },
  });
  await assert.rejects(
    () =>
      spoofHarness.acceptResultBeforeProjection({
        content: [{ type: 'text', text: 'fake gated' }],
        details: { gated: true },
      }),
    /do not match its declared outputSchema/,
  );
  assert.equal(spoofHarness.isPreExecutionBlocked(), false);

  // Valid ungated list and add results still pass outputSchema validation.
  const validListHarness = createAcceptHarness(catalogEntry, {
    executedOutputSelection: { inputProperty: 'action', value: 'list' },
    callerOutputSelection: { inputProperty: 'action', value: 'list' },
  });
  const listSnapshot = await validListHarness.acceptResultBeforeProjection({
    content: [{ type: 'text', text: '{}' }],
    details: { jobs: [], total: 0, offset: 0, limit: 50, hasMore: false },
  });
  assert.deepEqual(listSnapshot.details, {
    jobs: [],
    total: 0,
    offset: 0,
    limit: 50,
    hasMore: false,
  });
  assert.equal(validListHarness.isPreExecutionBlocked(), false);

  const validAddHarness = createAcceptHarness(catalogEntry, {
    executedOutputSelection: { inputProperty: 'action', value: 'add' },
    callerOutputSelection: { inputProperty: 'action', value: 'add' },
  });
  const addSnapshot = await validAddHarness.acceptResultBeforeProjection({
    content: [{ type: 'text', text: '{}' }],
    details: {
      id: 'job-1',
      name: 'daily',
      enabled: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    },
  });
  assert.equal(addSnapshot.details.id, 'job-1');
  assert.equal(validAddHarness.isPreExecutionBlocked(), false);

  // Gated tool without outputSchema still returns its frozen snapshot cleanly.
  const noSchemaTool = gateAgentToolExecution(
    { name: 'gateway', execute: async () => ({ content: [], details: {} }) },
    'gateway needs the owner authority',
  );
  const noSchemaEntry = {
    id: 'openclaw:core:gateway',
    source: 'openclaw',
    name: 'gateway',
    tool: noSchemaTool,
  };
  const noSchemaHarness = createAcceptHarness(noSchemaEntry);
  const noSchemaResult = await noSchemaTool.execute('call-gw', {});
  const noSchemaSnapshot = await noSchemaHarness.acceptResultBeforeProjection(noSchemaResult);
  assert.equal(noSchemaHarness.isPreExecutionBlocked(), true);
  assert.deepEqual(noSchemaSnapshot.details, { gated: true });

  // Gated MCP namespace guest call surfaces the gating reason instead of generic policy text.
  const gatedMcpTool = gateAgentToolExecution(
    { name: 'mcp_resource', execute: async () => ({ content: [], details: {} }) },
    'mcp_resource is outside turn authority',
  );
  const mcpEntry = {
    id: 'mcp:server:mcp_resource',
    source: 'mcp',
    mcp: { operation: 'resource' },
    name: 'mcp_resource',
    tool: gatedMcpTool,
  };
  const mcpHarness = createAcceptHarness(mcpEntry, { mcpNamespaceGuest: true });
  const mcpResult = await gatedMcpTool.execute('call-mcp', {});
  await assert.rejects(
    () => mcpHarness.acceptResultBeforeProjection(mcpResult),
    /^Error: Tool "mcp:server:mcp_resource" was blocked before execution: mcp_resource is outside turn authority$|Tool "mcp:server:mcp_resource" was blocked before execution: mcp_resource is outside turn authority/,
  );
  assert.equal(mcpHarness.isPreExecutionBlocked(), true);
});

test('OPENCLAW_DIST: patch.py check, apply, idempotence, missing anchor, and node --check', {
  skip: !dist || !fs.existsSync(patchPy),
}, () => {
  const availabilitySrc = findUniqueFile(
    dist,
    /^agent-tool-availability-.*\.mjs$/,
    'function gateAgentToolExecution(tool, message)',
  );
  const toolSearchSrc = findUniqueFile(
    dist,
    /^tool-search-.*\.mjs$/,
    'async function assertCatalogOutputMatchesSchema(entry, result, outputSelection)',
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gated-tool-output-schema-'));
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gated-tool-output-schema-broken-'));
  try {
    const availCopy = path.join(tmpDir, path.basename(availabilitySrc));
    const searchCopy = path.join(tmpDir, path.basename(toolSearchSrc));
    fs.copyFileSync(availabilitySrc, availCopy);
    fs.copyFileSync(toolSearchSrc, searchCopy);

    const run = (dir, mode) =>
      spawnSync('python3', [patchPy, '--dist', dir, '--mode', mode], { encoding: 'utf8' });

    const checked = run(tmpDir, 'check');
    assert.equal(checked.status, 0, checked.stderr);

    const applied = run(tmpDir, 'apply');
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(fs.readFileSync(availCopy, 'utf8').includes(MARKER), true);
    assert.equal(fs.readFileSync(searchCopy, 'utf8').includes(MARKER), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'axle-gated-tool-result.mjs')), true);

    const reapplied = run(tmpDir, 'apply');
    assert.equal(reapplied.status, 0, reapplied.stderr);
    assert.match(reapplied.stdout, /already applied/);

    for (const file of [availCopy, searchCopy, path.join(tmpDir, 'axle-gated-tool-result.mjs')]) {
      const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(syntax.status, 0, `${file}: ${syntax.stderr}`);
    }

    // Missing anchor must fail loudly (non-zero).
    fs.writeFileSync(
      path.join(brokenDir, path.basename(availabilitySrc)),
      'function gateAgentToolExecution(tool, message) { return tool; }\n',
    );
    fs.writeFileSync(
      path.join(brokenDir, path.basename(toolSearchSrc)),
      'async function assertCatalogOutputMatchesSchema(entry, result, outputSelection) {}\n',
    );
    const broken = run(brokenDir, 'check');
    assert.notEqual(broken.status, 0, 'missing anchor must fail non-zero');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(brokenDir, { recursive: true, force: true });
  }
});
