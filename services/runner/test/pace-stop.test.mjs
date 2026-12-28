// A slow coding run with no work stops for pace. The check reads runner.mjs as text,
// the same way verify-commands.test.mjs slices runLlmTask out of the source.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function runLlmTaskSource() {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/runner.mjs', import.meta.url)), 'utf8');
  const llmTaskAt = src.indexOf('async function runLlmTask');
  const mainAt = src.indexOf('async function main');
  assert.ok(llmTaskAt !== -1 && mainAt > llmTaskAt, 'runLlmTask exists ahead of main');
  return { src, llmTaskAt, task: src.slice(llmTaskAt, mainAt) };
}

test('runLlmTask stops a coding run that cannot finish and has no work yet', () => {
  const { src, llmTaskAt, task } = runLlmTaskSource();

  const proxyAt = task.indexOf('startCodingTurnProxy(');
  assert.ok(proxyAt !== -1, 'startCodingTurnProxy is called');
  const proxyCall = task.slice(proxyAt, task.indexOf(': null', proxyAt));
  assert.ok(proxyCall.includes('budgetMs'), 'the coding proxy receives budgetMs');
  assert.ok(proxyCall.includes('onUnfinishable'), 'the coding proxy receives onUnfinishable');

  const mayStopAt = task.indexOf('codingPaceMayStop(');
  const abortAt = task.indexOf('stopAbort.abort()');
  assert.ok(mayStopAt !== -1 && abortAt > mayStopAt, 'stopAbort.abort() follows a pace check');

  const abortSignal = task.split('\n').find((line) => line.includes('abortSignal:'));
  assert.ok(abortSignal, 'runCoderWatched receives an abortSignal');
  assert.match(abortSignal, /stopAbort\.signal/);
  assert.equal(task.includes('ceilingAbort'), false, 'ceilingAbort no longer appears');

  const paceAt = task.indexOf('coder.paceStopped');
  const noChangesAt = task.indexOf("finish.reason === 'no-changes'");
  assert.ok(paceAt !== -1 && noChangesAt > paceAt, 'the pace error is just before no-changes');
  const paceBlock = task.slice(paceAt, noChangesAt);
  const paceMsg = paceBlock.slice(paceBlock.indexOf('`'), paceBlock.lastIndexOf('`') + 1);
  assert.match(paceMsg, /coding pace:/);
  assert.equal(paceMsg.includes('spend'), false, 'the pace error message names no spend');

  const fractionAt = src.indexOf('const NO_WORK_FRACTION = 0.6;');
  assert.ok(fractionAt !== -1 && fractionAt < llmTaskAt, 'NO_WORK_FRACTION is module level');

  const timerAt = task.indexOf('setTimeout(');
  const unrefAt = task.indexOf('.unref()', timerAt);
  const clearAt = task.indexOf('clearTimeout(', timerAt);
  assert.ok(timerAt !== -1, 'a no-work timer is started');
  assert.ok(
    task.slice(timerAt, unrefAt).includes('NO_WORK_FRACTION'),
    'setTimeout names NO_WORK_FRACTION',
  );
  assert.ok(
    task.slice(timerAt, unrefAt).includes('codingPaceStopReason'),
    'the no-work timer reports read and write tool counts',
  );
  assert.ok(unrefAt > timerAt, '.unref() follows setTimeout');
  assert.ok(clearAt > unrefAt, 'clearTimeout follows the no-work timer');

  const installAt = task.indexOf('installDeps(');
  const gitProxyAt = task.indexOf('startCoderGitProxy(');
  assert.ok(installAt !== -1 && installAt < gitProxyAt, 'installDeps runs before the git proxy');

  const timeoutAt = task.indexOf('const timeoutMs');
  const timeoutStmt = task.slice(timeoutAt, task.indexOf(';', timeoutAt));
  assert.ok(
    timeoutStmt.includes('Date.now() - startedAt'),
    'the coder timeout counts from the start of runLlmTask',
  );
});
