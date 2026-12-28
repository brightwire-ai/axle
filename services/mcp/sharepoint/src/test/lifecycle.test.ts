/**
 * File lifecycle unit tests for mcp-sharepoint (delete/move/copy/rename helpers).
 * Pure helpers only — no Graph network calls.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertSingleSegmentName,
  classifyCopyMonitor,
  SafetyError,
  shouldContinueCopyPoll,
  writesGateMessage,
} from '../graph.js';

describe('writesGateMessage lifecycle actions', () => {
  for (const action of [
    'delete_item',
    'delete_site',
    'move_item',
    'copy_item',
    'rename_item',
    'create_link',
  ] as const) {
    it(`refuses ${action} when writes disabled`, () => {
      const msg = writesGateMessage(false, action);
      assert.ok(msg);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.match(msg!, /writes disabled/);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.match(msg!, new RegExp(`refusing ${action} without calling Graph`));
    });

    it(`allows ${action} when writes enabled`, () => {
      assert.equal(writesGateMessage(true, action), null);
    });
  }
});

describe('assertSingleSegmentName', () => {
  it('trims and returns a clean single-segment name', () => {
    assert.equal(assertSingleSegmentName('  report.docx  '), 'report.docx');
    assert.equal(assertSingleSegmentName('Archive', 'new_name'), 'Archive');
  });

  it('rejects empty / whitespace', () => {
    assert.throws(
      () => assertSingleSegmentName(''),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /name is required/);
        return true;
      },
    );
    assert.throws(() => assertSingleSegmentName('   ', 'new_name'), /new_name is required/);
  });

  it('rejects path separators and ..', () => {
    assert.throws(() => assertSingleSegmentName('a/b'), /single path segment/);
    assert.throws(() => assertSingleSegmentName('a\\b'), /single path segment/);
    assert.throws(() => assertSingleSegmentName('..'), /single path segment/);
    assert.throws(() => assertSingleSegmentName('foo..bar'), /single path segment/);
    assert.throws(
      () => assertSingleSegmentName('../x', 'new_name'),
      /new_name must be a single path segment/,
    );
  });
});

describe('shouldContinueCopyPoll', () => {
  it('stops on completed or failed', () => {
    assert.equal(shouldContinueCopyPoll('completed', 0, 60_000), false);
    assert.equal(shouldContinueCopyPoll('failed', 100, 60_000), false);
  });

  it('continues for running/unknown while under timeout', () => {
    assert.equal(shouldContinueCopyPoll('running', 0, 60_000), true);
    assert.equal(shouldContinueCopyPoll('unknown', 1_000, 60_000), true);
    assert.equal(shouldContinueCopyPoll('', 500, 10_000), true);
  });

  it('stops when elapsed reaches timeout even if still running', () => {
    assert.equal(shouldContinueCopyPoll('running', 60_000, 60_000), false);
    assert.equal(shouldContinueCopyPoll('running', 60_001, 60_000), false);
    assert.equal(shouldContinueCopyPoll('unknown', 45_000, 45_000), false);
  });
});

describe('classifyCopyMonitor', () => {
  it('classifies completed / failed / running', () => {
    assert.equal(
      classifyCopyMonitor({ status: 'completed', resourceId: 'abc' }).status,
      'completed',
    );
    assert.equal(classifyCopyMonitor({ status: 'completed', resourceId: 'abc' }).resourceId, 'abc');
    assert.equal(classifyCopyMonitor({ status: 'failed', error: 'boom' }).status, 'failed');
    assert.equal(
      classifyCopyMonitor({ status: 'inProgress', percentageComplete: 40 }).status,
      'running',
    );
    assert.equal(classifyCopyMonitor({ percentageComplete: 100 }).status, 'completed');
  });
});
