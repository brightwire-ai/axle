/**
 * Write-mode policy tests for mcp-crm v0.2 (agent-first CRUD gating).
 * Run: npm run build && npm test
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WriteModePolicy } from '../writemode.js';

function pol(env: Record<string, string>): WriteModePolicy {
  return new WriteModePolicy(env as unknown as NodeJS.ProcessEnv);
}

test('default (no env) is read-only / none — fail-safe', () => {
  const p = pol({});
  assert.equal(p.modeFor('alpha'), 'none');
  assert.equal(p.can('alpha', 'read'), true);
  assert.equal(p.can('alpha', 'create'), false);
  assert.equal(p.can('alpha', 'update'), false);
  assert.equal(p.can('alpha', 'delete'), false);
});

test('global safe = create+update, NO delete', () => {
  const p = pol({ MCP_CRM_WRITE_MODE: 'safe' });
  assert.equal(p.can('alpha', 'read'), true);
  assert.equal(p.can('alpha', 'create'), true);
  assert.equal(p.can('alpha', 'update'), true);
  assert.equal(p.can('alpha', 'delete'), false);
});

test('global full = create+update+delete', () => {
  const p = pol({ MCP_CRM_WRITE_MODE: 'full' });
  assert.equal(p.can('alpha', 'create'), true);
  assert.equal(p.can('alpha', 'update'), true);
  assert.equal(p.can('alpha', 'delete'), true);
});

test('per-slug override beats global default', () => {
  const p = pol({ MCP_CRM_WRITE_MODE: 'none', MCP_CRM_WRITE_MODE__ALPHA: 'full' });
  assert.equal(p.modeFor('alpha'), 'full');
  assert.equal(p.can('alpha', 'delete'), true);
  // a different slug still gets the global default
  assert.equal(p.modeFor('beta'), 'none');
  assert.equal(p.can('beta', 'create'), false);
});

test('slug env key normalization (beta -> BETA)', () => {
  const p = pol({ MCP_CRM_WRITE_MODE__BETA: 'safe' });
  assert.equal(p.modeFor('beta'), 'safe');
  assert.equal(p.can('beta', 'create'), true);
  assert.equal(p.can('beta', 'delete'), false);
});

test('legacy MCP_CRM_ALLOW_WRITES=true maps to safe when WRITE_MODE unset', () => {
  const p = pol({ MCP_CRM_ALLOW_WRITES: 'true' });
  assert.equal(p.modeFor('alpha'), 'safe');
  assert.equal(p.can('alpha', 'create'), true);
  assert.equal(p.can('alpha', 'delete'), false);
});

test('explicit WRITE_MODE wins over legacy ALLOW_WRITES', () => {
  const p = pol({ MCP_CRM_ALLOW_WRITES: 'true', MCP_CRM_WRITE_MODE: 'full' });
  assert.equal(p.modeFor('alpha'), 'full');
});

test('invalid mode value falls back to default (not a crash, not a bypass)', () => {
  const p = pol({ MCP_CRM_WRITE_MODE: 'yolo' });
  assert.equal(p.modeFor('alpha'), 'none');
  assert.equal(p.can('alpha', 'create'), false);
});

test('read is always allowed regardless of mode', () => {
  for (const m of ['none', 'safe', 'full']) {
    const p = pol({ MCP_CRM_WRITE_MODE: m });
    assert.equal(p.can('x', 'read'), true);
  }
});
