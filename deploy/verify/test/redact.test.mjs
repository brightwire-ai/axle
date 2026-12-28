import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { repoRoot } from '../lib/manifest.mjs';
import { redact } from '../lib/redact.mjs';
import { finalizeResult, readResults, writeResult } from '../lib/result.mjs';
import { spawnExec } from '../run.mjs';

const TOKEN = 'fixture-token-fixture-token';

test('redact removes bearer values, secret query params, and matching env values', () => {
  const env = { AXLE_CONTROL_API_TOKEN: TOKEN, AXLE_SSO_URL: 'https://login.example/authorize' };
  const raw = `Authorization: Bearer ${TOKEN} and https://login.example/cb?code=${TOKEN}&ok=1`;
  const clean = redact(raw, env);
  assert.equal(clean.includes(TOKEN), false);
  assert.match(clean, /Bearer \[redacted\]/);
  assert.match(clean, /code=\[redacted\]/);
  assert.match(clean, /ok=1/);
});

test('a written RESULT drops a secret that a check put in evidence', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'deploy-verify-'));
  try {
    const result = finalizeResult(
      {
        checkId: 'sso-login',
        status: 'fail',
        timestamp: '2026-11-20T15:00:00.000Z',
        cardKey: 'p3-sso',
        reason: `userinfo returned Bearer ${TOKEN}`,
        evidence: [{ kind: 'log', text: `body ${TOKEN}` }],
      },
      { AXLE_SSO_TOKEN: TOKEN },
    );
    writeResult(dir, result);
    const text = readFileSync(path.join(dir, 'sso-login.RESULT.json'), 'utf8');
    assert.equal(text.includes(TOKEN), false);
    const read = readResults(dir);
    assert.equal(read.valid.length, 1);
    assert.equal(read.invalid.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spawnExec reports a missing command without throwing', async () => {
  const res = await spawnExec('deploy-verify-not-a-command', ['--version']);
  assert.equal(res.missing, true);
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, '');
});

test('repo root points at this checkout', () => {
  assert.equal(
    readFileSync(path.join(repoRoot, 'deploy', 'verify', 'result.schema.json'), 'utf8').includes(
      'DeployVerifyResult',
    ),
    true,
  );
});
