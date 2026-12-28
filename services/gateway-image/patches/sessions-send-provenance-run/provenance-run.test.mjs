// Runs against an openclaw dist tree after patches/apply.sh (OPENCLAW_DIST).
// Checks the binding the litellm-end-user passthrough relies on.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const DIST = process.env.OPENCLAW_DIST;
const MARK = '/* axle sessions-send-provenance-run */';

function one(prefix, needle) {
  const hits = readdirSync(DIST)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.mjs'))
    .map((f) => [f, readFileSync(join(DIST, f), 'utf8')])
    .filter(([, src]) => src.includes(needle));
  assert.equal(hits.length, 1, `${prefix}* containing ${needle}`);
  return hits[0][1];
}

test('OPENCLAW_DIST is set', () => assert.ok(DIST, 'set OPENCLAW_DIST to a patched dist'));

test('the tool factory passes the requesting run id to sessions_send', () => {
  const src = one('openclaw-tools-', 'createSessionsSendTool({');
  const call = src.slice(src.indexOf('createSessionsSendTool({'));
  assert.ok(call.slice(0, 400).includes('requesterTurnRunId: options?.runId'));
});

test('only the primary sessions_send delivery stamps runId on its provenance', () => {
  const src = one('sessions-spawn-tool-', 'function createSessionsSendTool(options)');
  assert.equal(src.split(MARK).length - 1, 1);
  const at = src.indexOf(MARK);
  const fn = src.lastIndexOf('function createSessionsSendTool(options)', at);
  assert.ok(fn > 0, 'inside createSessionsSendTool');
  const block = src.slice(src.lastIndexOf('const inputProvenance = {', at), at + MARK.length);
  assert.match(block, /sourceTool: "sessions_send",/);
  assert.match(block, /\{ runId: options\.requesterTurnRunId \}/);
  // The detached reply/announce step (runAgentStep) keeps its own provenance without runId.
  const step = src.slice(src.indexOf('const stepIdem = crypto.randomUUID();'));
  const stepProv = step.slice(0, step.indexOf('};') + 2);
  assert.doesNotMatch(stepProv, /runId/);
});

test('the gateway schema and the normaliser keep provenance runId', () => {
  const schema = one('primitives-', 'const InputProvenanceSchema = closedObject({');
  const s = schema.slice(schema.indexOf('const InputProvenanceSchema = closedObject({'));
  assert.match(s.slice(0, s.indexOf('});')), /runId: Type\.Optional\(Type\.String\(\)\)/);
  const norm = one('input-provenance-', 'function normalizeInputProvenance(value)');
  const n = norm.slice(norm.indexOf('function normalizeInputProvenance(value)'));
  assert.match(n.slice(0, n.indexOf('return provenance;')), /"runId"/);
});
