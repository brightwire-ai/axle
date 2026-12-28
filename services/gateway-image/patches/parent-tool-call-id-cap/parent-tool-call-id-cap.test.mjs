// Run standalone:
//   node --test services/gateway-image/patches/parent-tool-call-id-cap/parent-tool-call-id-cap.test.mjs
// Run against an extracted OpenClaw dist (pristine fails the repro; patched passes):
//   OPENCLAW_DIST=<openclaw/dist> node --test services/gateway-image/patches/parent-tool-call-id-cap/parent-tool-call-id-cap.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  AXLE_PARENT_TOOL_CALL_ID_MAX_CHARS,
  boundParentToolCallId,
} from './axle-parent-tool-call-id.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const patchPy = path.join(here, 'patch.py');
const dist = process.env.OPENCLAW_DIST;
const MARKER = '/* axle parent-tool-call-id-cap */';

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

function loadGroupToolCalls(presentationSrc, helperMod) {
  const groupStart = presentationSrc.indexOf('function groupToolCalls(cards)');
  assert.ok(groupStart >= 0, 'groupToolCalls not found');
  const groupFn = extractBalancedBlock(presentationSrc, groupStart);

  const resolveStart = presentationSrc.indexOf('function resolveCompletedActivityWrappers(calls)');
  assert.ok(resolveStart >= 0, 'resolveCompletedActivityWrappers not found');
  const resolveFn = extractBalancedBlock(presentationSrc, resolveStart);

  const factory = new Function(
    'axleBoundParentToolCallId',
    `
      ${groupFn}
      ${resolveFn}
      return { groupToolCalls, resolveCompletedActivityWrappers };
    `,
  );
  return factory(helperMod?.boundParentToolCallId);
}

function loadToolSearchDispatchHarness(toolSearchSrc, helperMod) {
  const sanitizeStart = toolSearchSrc.indexOf('function sanitizeToolCallIdPart(value)');
  assert.ok(sanitizeStart >= 0, 'sanitizeToolCallIdPart not found');
  const sanitizeFn = extractBalancedBlock(toolSearchSrc, sanitizeStart);

  const executeEntryStart = toolSearchSrc.indexOf(
    'this.executeEntry = async (catalog, entry, input, options) => {',
  );
  assert.ok(executeEntryStart >= 0, 'executeEntry not found');
  const executeEntryBlock = extractBalancedBlock(toolSearchSrc, executeEntryStart);

  // Extract only the toolCallId derivation and executeTool dispatch lines from executeEntry
  // so we exercise the exact patched source without requiring external typebox deps.
  const toolCallIdLineMatch = executeEntryBlock.match(
    /const normalizedInput = input \?\? \{\};[\s\S]*?bindJoinedCollectorInvocation\(entry\.tool, toolCallId\);/,
  );
  assert.ok(toolCallIdLineMatch, 'toolCallId derivation snippet not found in executeEntry');

  const executeToolCallMatch = executeEntryBlock.match(
    /const result = await executeTool\(\{[\s\S]*?\}\);/,
  );
  assert.ok(executeToolCallMatch, 'executeTool call snippet not found in executeEntry');

  const factory = new Function(
    'deps',
    `
      const { axleBoundParentToolCallId, bindJoinedCollectorInvocation } = deps;
      ${sanitizeFn}
      return async function runDeferredDispatch({ entry, input, options, executeTool, callIdScope }) {
        const self = {
          options: { callIdScope },
          callSequence: 0,
          isReplaySafeExactId: () => true,
        };
        const executionTool = entry.tool;
        const signal = options?.signal;
        const acceptResultBeforeProjection = async (candidate) => candidate;
        return await (async function () {
          ${toolCallIdLineMatch[0]}
          ${executeToolCallMatch[0]}
          return { toolCallId, result };
        }).call(self);
      };
    `,
  );
  return factory({
    axleBoundParentToolCallId: helperMod?.boundParentToolCallId,
    bindJoinedCollectorInvocation: () => {},
  });
}

function makeActivityDetails(overrides = {}) {
  return {
    runId: 'run-engineering-1',
    scopeId: 'scope-engineering-1',
    afterEntryId: 'entry-001',
    startOrder: 0,
    parentToolCallId: 'call_normal_123',
    toolCallId: 'tool_call:call_normal_123:control_api_request:1',
    toolName: 'control_api_request',
    input: { method: 'GET', path: '/api/tenants/example/runners' },
    result: {
      content: [{ type: 'text', text: '{"runners":[]}' }],
      details: { status: 200, ok: true, method: 'GET', path: '/api/tenants/example/runners' },
    },
    isError: false,
    startedAt: 1700000000000,
    timestamp: 1700000000025,
    ...overrides,
  };
}

test('axle-parent-tool-call-id preserves <=1024 IDs and hashes >1024 IDs without raw content', () => {
  assert.equal(AXLE_PARENT_TOOL_CALL_ID_MAX_CHARS, 1024);

  // Valid short and exact-boundary IDs stay untouched.
  assert.equal(boundParentToolCallId('call_abc123'), 'call_abc123');
  const exactBoundary = 'a'.repeat(1024);
  assert.equal(boundParentToolCallId(exactBoundary), exactBoundary);

  // Non-strings, undefined, and empty string stay untouched for fail-closed schema validation.
  assert.equal(boundParentToolCallId(undefined), undefined);
  assert.equal(boundParentToolCallId(null), null);
  assert.equal(boundParentToolCallId(''), '');
  assert.equal(boundParentToolCallId(42), 42);

  // Oversized ID carrying sensitive call content hashes deterministically to a short safe token.
  const secretSentinel = 'SENSITIVE_CALL_CONTENT_DO_NOT_PERSIST_OR_LOG';
  const oversized = `provider-id:${secretSentinel}:${'z'.repeat(1100)}`;
  assert.ok(oversized.length > 1024);

  const bounded = boundParentToolCallId(oversized);
  assert.equal(typeof bounded, 'string');
  assert.match(bounded, /^parent-sha256:[0-9a-f]{64}$/);
  assert.ok(bounded.length <= 1024);
  assert.equal(bounded.includes(secretSentinel), false);
  assert.equal(bounded.includes('provider-id'), false);
  assert.equal(boundParentToolCallId(oversized), bounded, 'mapping must be deterministic');
  assert.equal(boundParentToolCallId(bounded), bounded, 'mapping must be idempotent');

  // Distinct oversized IDs sharing a 1024-char prefix produce distinct digests.
  const prefix = 'p'.repeat(1024);
  assert.notEqual(boundParentToolCallId(`${prefix}A`), boundParentToolCallId(`${prefix}B`));
});

test('OPENCLAW_DIST: control_api_request reaches HTTP client and succeeds with >1024 parentToolCallId without leaking raw ID', {
  skip: !dist,
}, async () => {
  const nestedPath = findUniqueFile(
    dist,
    /^nested-tool-activity-.*\.mjs$/,
    'function createNestedToolActivity(details)',
  );
  const toolSearchPath = findUniqueFile(
    dist,
    /^tool-search-.*\.mjs$/,
    'this.executeEntry = async (catalog, entry, input, options) => {',
  );
  const presentationPath = findUniqueFile(
    dist,
    /^agent-activity-presentation-.*\.mjs$/,
    'function groupToolCalls(cards)',
  );

  const nestedMod = await import(pathToFileURL(nestedPath).href);
  const createNestedToolActivity = nestedMod.n;
  const readNestedToolActivity = nestedMod.a;
  const nestedToolActivityContent = nestedMod.r;
  assert.equal(typeof createNestedToolActivity, 'function');
  assert.equal(typeof readNestedToolActivity, 'function');
  assert.equal(typeof nestedToolActivityContent, 'function');

  const helperPath = path.join(dist, 'axle-parent-tool-call-id.mjs');
  const helperMod = fs.existsSync(helperPath)
    ? await import(pathToFileURL(helperPath).href)
    : undefined;

  const toolSearchSrc = fs.readFileSync(toolSearchPath, 'utf8');
  const runDeferredDispatch = loadToolSearchDispatchHarness(toolSearchSrc, helperMod);
  const presentationSrc = fs.readFileSync(presentationPath, 'utf8');
  const { groupToolCalls, resolveCompletedActivityWrappers } = loadGroupToolCalls(
    presentationSrc,
    helperMod,
  );

  // Spin up a real local mock Control API HTTP server.
  const receivedRequests = [];
  const server = http.createServer((req, res) => {
    receivedRequests.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ runners: [{ id: 'runner-1', status: 'idle' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const secretSentinel = 'PRIVATE_PROMPT_OR_CALL_PAYLOAD_SENTINEL';
    const oversizedParentId = `fc_${secretSentinel}_${'k'.repeat(1200)}`;
    assert.ok(oversizedParentId.length > 1024);

    // Build a control_api_request tool backed by the real HTTP client (fetch).
    const controlApiTool = {
      name: 'control_api_request',
      execute: async (_toolCallId, args) => {
        const response = await fetch(`${baseUrl}${args.path}`, { method: args.method });
        const text = await response.text();
        return {
          content: [{ type: 'text', text }],
          details: {
            status: response.status,
            ok: response.ok,
            method: args.method,
            path: args.path,
            persona: 'engineering',
          },
        };
      },
    };

    const persistedActivities = [];
    const lifecycleRecords = [];
    const entry = {
      id: 'plugin:control-api:control_api_request',
      source: 'openclaw',
      sourceName: 'control-api',
      name: 'control_api_request',
      tool: controlApiTool,
    };

    // Execute through the real tool-search dispatch + createSubscribedToolSearchExecutor onTerminal path.
    const dispatchOutcome = await runDeferredDispatch({
      entry,
      input: { method: 'GET', path: '/api/tenants/example/runners' },
      options: { parentToolCallId: oversizedParentId },
      executeTool: async (toolParams) => {
        lifecycleRecords.push({
          toolCallId: toolParams.toolCallId,
          parentToolCallId: toolParams.parentToolCallId,
        });
        const toolResult = await toolParams.tool.execute(
          toolParams.toolCallId,
          toolParams.input,
          toolParams.signal,
          toolParams.onUpdate,
        );
        // Mirror builtin-openclaw createSubscribedToolSearchExecutor onTerminal persistence.
        const activity = createNestedToolActivity({
          runId: 'run-engineering-1',
          scopeId: 'scope-engineering-1',
          afterEntryId: 'entry-001',
          startOrder: 0,
          parentToolCallId: toolParams.parentToolCallId,
          toolCallId: toolParams.toolCallId,
          toolName: toolParams.toolName,
          input: toolParams.input,
          result: toolResult,
          isError: false,
          startedAt: 1700000000000,
          timestamp: 1700000000050,
        });
        persistedActivities.push(activity);
        return toolResult;
      },
    });

    // 1. control_api_request reached the real HTTP server and returned 200.
    assert.equal(receivedRequests.length, 1);
    assert.deepEqual(receivedRequests[0], {
      method: 'GET',
      url: '/api/tenants/example/runners',
    });
    assert.equal(dispatchOutcome.result.details.status, 200);
    assert.equal(dispatchOutcome.result.details.ok, true);

    // 2. Persisted nested tool activity validates and round-trips through readNestedToolActivity.
    assert.equal(persistedActivities.length, 1);
    const activity = persistedActivities[0];
    const roundTripped = readNestedToolActivity(activity);
    assert.ok(roundTripped, 'persisted activity must pass readNestedToolActivity schema check');
    const expectedBoundedParent = boundParentToolCallId(oversizedParentId);
    assert.equal(roundTripped.details.parentToolCallId, expectedBoundedParent);
    assert.ok(roundTripped.details.parentToolCallId.length <= 1024);
    assert.ok(roundTripped.details.toolCallId.length <= 1024);

    // 3. Raw oversized ID / sentinel content NEVER leaks into persisted record, toolCallId, or lifecycle events.
    const serializedActivity = JSON.stringify(activity);
    const serializedLifecycle = JSON.stringify(lifecycleRecords);
    assert.equal(serializedActivity.includes(secretSentinel), false);
    assert.equal(serializedActivity.includes(oversizedParentId), false);
    assert.equal(serializedLifecycle.includes(secretSentinel), false);
    assert.equal(serializedLifecycle.includes(oversizedParentId), false);
    assert.equal(dispatchOutcome.toolCallId.includes(secretSentinel), false);

    // 4. Direct call to createNestedToolActivity with raw >1024 parentToolCallId also succeeds safely
    //    (covers any caller outside ToolSearchRuntime).
    const directActivity = createNestedToolActivity(
      makeActivityDetails({ parentToolCallId: oversizedParentId }),
    );
    assert.equal(directActivity.details.parentToolCallId, expectedBoundedParent);
    assert.equal(JSON.stringify(directActivity).includes(secretSentinel), false);
    assert.ok(readNestedToolActivity(directActivity));

    // 5. Parent-child card grouping still links the outer dispatch_action (raw >1024 callId)
    //    to the nested control_api_request (bounded parentToolCallId).
    const [callBlock] = nestedToolActivityContent(directActivity);
    const outerWrapper = {
      runId: 'run-engineering-1',
      callId: oversizedParentId,
      parentToolCallId: undefined,
      activity: { status: 'completed', hideFromChannelProgress: false },
    };
    const nestedChild = {
      runId: 'run-engineering-1',
      callId: callBlock.id,
      parentToolCallId: callBlock.parentToolCallId,
      activity: { status: 'completed', hideFromChannelProgress: false },
    };
    const grouped = groupToolCalls([outerWrapper, nestedChild]);
    assert.equal(grouped.length, 1, 'nested child must attach under oversized parent wrapper');
    assert.equal(grouped[0].card, outerWrapper);
    assert.equal(grouped[0].children.length, 1);
    assert.equal(grouped[0].children[0].card, nestedChild);
    const wrappers = resolveCompletedActivityWrappers([outerWrapper, nestedChild]);
    assert.equal(wrappers.has(outerWrapper), true);

    // 6. Normal <=1024 parentToolCallId (and exact 1024 boundary) remain untouched.
    const normalId = 'call_normal_engineering_123';
    const normalActivity = createNestedToolActivity(
      makeActivityDetails({ parentToolCallId: normalId }),
    );
    assert.equal(normalActivity.details.parentToolCallId, normalId);

    const exact1024 = 'b'.repeat(1024);
    const boundaryActivity = createNestedToolActivity(
      makeActivityDetails({ parentToolCallId: exact1024 }),
    );
    assert.equal(boundaryActivity.details.parentToolCallId, exact1024);

    // 7. Omitted / undefined parentToolCallId remains valid; invalid empty / non-string still fails closed.
    const omittedDetails = makeActivityDetails();
    delete omittedDetails.parentToolCallId;
    const omittedActivity = createNestedToolActivity(omittedDetails);
    assert.equal(omittedActivity.details.parentToolCallId, undefined);

    assert.throws(
      () => createNestedToolActivity(makeActivityDetails({ parentToolCallId: '' })),
      /Too small|>=1/,
    );
    assert.throws(
      () => createNestedToolActivity(makeActivityDetails({ parentToolCallId: null })),
      /Invalid input|expected string/i,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('OPENCLAW_DIST: patch.py check, apply, idempotence, missing anchor, and node --check', {
  skip: !dist || !fs.existsSync(patchPy),
}, () => {
  const nestedSrc = findUniqueFile(
    dist,
    /^nested-tool-activity-.*\.mjs$/,
    'function createNestedToolActivity(details)',
  );
  const toolSearchSrc = findUniqueFile(
    dist,
    /^tool-search-.*\.mjs$/,
    'this.executeEntry = async (catalog, entry, input, options) => {',
  );
  const presentationSrc = findUniqueFile(
    dist,
    /^agent-activity-presentation-.*\.mjs$/,
    'function groupToolCalls(cards)',
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-tool-call-id-cap-'));
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-tool-call-id-cap-broken-'));
  try {
    const nestedCopy = path.join(tmpDir, path.basename(nestedSrc));
    const searchCopy = path.join(tmpDir, path.basename(toolSearchSrc));
    const presentationCopy = path.join(tmpDir, path.basename(presentationSrc));
    fs.copyFileSync(nestedSrc, nestedCopy);
    fs.copyFileSync(toolSearchSrc, searchCopy);
    fs.copyFileSync(presentationSrc, presentationCopy);

    const run = (dir, mode) =>
      spawnSync('python3', [patchPy, '--dist', dir, '--mode', mode], { encoding: 'utf8' });

    const checked = run(tmpDir, 'check');
    assert.equal(checked.status, 0, checked.stderr);

    const applied = run(tmpDir, 'apply');
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(fs.readFileSync(nestedCopy, 'utf8').includes(MARKER), true);
    assert.equal(fs.readFileSync(searchCopy, 'utf8').includes(MARKER), true);
    assert.equal(fs.readFileSync(presentationCopy, 'utf8').includes(MARKER), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'axle-parent-tool-call-id.mjs')), true);

    const reapplied = run(tmpDir, 'apply');
    assert.equal(reapplied.status, 0, reapplied.stderr);
    assert.match(reapplied.stdout, /already applied/);

    for (const file of [
      nestedCopy,
      searchCopy,
      presentationCopy,
      path.join(tmpDir, 'axle-parent-tool-call-id.mjs'),
    ]) {
      const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(syntax.status, 0, `${file}: ${syntax.stderr}`);
    }

    // Missing anchor must fail loudly (non-zero).
    fs.writeFileSync(
      path.join(brokenDir, path.basename(nestedSrc)),
      'function createNestedToolActivity(details) { return details; }\n',
    );
    fs.writeFileSync(
      path.join(brokenDir, path.basename(toolSearchSrc)),
      'this.executeEntry = async (catalog, entry, input, options) => {};\n',
    );
    fs.writeFileSync(
      path.join(brokenDir, path.basename(presentationSrc)),
      'function groupToolCalls(cards) { return cards; }\n',
    );
    const broken = run(brokenDir, 'check');
    assert.notEqual(broken.status, 0, 'missing anchor must fail non-zero');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(brokenDir, { recursive: true, force: true });
  }
});
