import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { expandVerify } from '../lib/registry.mjs';
import { main, runChecks } from '../lib/runner.mjs';
import { CLOSE_RULE, cardsSatisfied } from '../lib/satisfy.mjs';

const missing = { missing: true, code: 127, stdout: '', stderr: '' };
const when = () => new Date('2026-11-20T15:00:00.000Z');

function dir() {
  return mkdtempSync(path.join(tmpdir(), 'deploy-verify-run-'));
}

test('a card run writes a result and the close rule', async () => {
  const out = dir();
  try {
    const outcome = await runChecks({
      profile: 'azure-customer',
      card: 'p0-preflight',
      outDir: out,
      env: {},
      exec: async () => missing,
      fetch: async () => {
        throw new Error('unexpected fetch');
      },
      now: when,
    });
    assert.equal(outcome.exitCode, 2);
    assert.equal(outcome.results[0].status, 'skip');
    assert.match(readFileSync(path.join(out, 'SUMMARY.md'), 'utf8'), /A card closes only when/);
    assert.equal(
      outcome.judgment.satisfied.some((card) => card.key === 'p0-preflight'),
      false,
    );
    assert.equal(outcome.judgment.manual.includes('p0-subscription'), true);
    const report = cardsSatisfied(out, { profile: 'azure-customer' });
    assert.equal(report.rule, CLOSE_RULE);
    assert.equal(report.open.find((card) => card.key === 'p0-preflight').checks[0].status, 'skip');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('a passing preflight satisfies only that card', async () => {
  const out = dir();
  try {
    const outcome = await runChecks({
      profile: 'azure-customer',
      card: 'p0-preflight',
      outDir: out,
      env: {},
      exec: async (bin, args) => {
        assert.equal(bin, 'az');
        assert.equal(args[0], 'account');
        return {
          missing: false,
          code: 0,
          stdout: '{"state":"Enabled","name":"fixture-sub"}',
          stderr: '',
        };
      },
      fetch: async () => {
        throw new Error('unexpected fetch');
      },
      now: when,
    });
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(
      outcome.judgment.satisfied.map((card) => card.key),
      ['p0-preflight'],
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('e2e-standard writes one result per member and does not pass on the rollup alone', async () => {
  const out = dir();
  const token = 'fixture-token-fixture-token';
  try {
    const outcome = await runChecks({
      profile: 'azure-customer',
      card: 'p4-e2e',
      outDir: out,
      env: { AXLE_SSO_TOKEN: token },
      exec: async () => missing,
      fetch: async () => {
        throw new Error(`unexpected fetch ${token}`);
      },
      now: when,
    });
    assert.equal(outcome.exitCode, 2);
    const ids = expandVerify('e2e-standard', 'azure-customer');
    for (const id of ids) {
      assert.equal(
        readFileSync(path.join(out, `${id}.RESULT.json`), 'utf8').includes(token),
        false,
      );
    }
    const summary = readFileSync(path.join(out, 'SUMMARY.md'), 'utf8');
    assert.equal(summary.includes(token), false);
    assert.equal(summary.includes('unexpected fetch'), false);
    assert.equal(
      outcome.judgment.satisfied.some((card) => card.key === 'p4-e2e'),
      false,
    );

    const onlyRollup = dir();
    writeFileSync(
      path.join(onlyRollup, 'e2e-standard.RESULT.json'),
      `${JSON.stringify(
        {
          checkId: 'e2e-standard',
          status: 'pass',
          timestamp: '2026-11-20T15:00:00.000Z',
          evidence: [{ kind: 'note', text: 'all green' }],
          cardKey: 'p4-e2e',
        },
        null,
        2,
      )}\n`,
    );
    const forged = cardsSatisfied(onlyRollup, { profile: 'azure-customer' });
    assert.equal(
      forged.satisfied.some((card) => card.key === 'p4-e2e'),
      false,
    );
    rmSync(onlyRollup, { recursive: true, force: true });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('the latest pass replaces an older fail for the same check', () => {
  const results = [
    {
      checkId: 'sso-login',
      status: 'fail',
      timestamp: '2026-11-20T15:00:00.000Z',
      evidence: [],
      cardKey: 'p3-sso',
      reason: 'down',
    },
    {
      checkId: 'sso-login',
      status: 'pass',
      timestamp: '2026-11-20T16:00:00.000Z',
      evidence: [{ kind: 'note', text: 'ok' }],
      cardKey: 'p3-sso',
    },
  ];
  const report = cardsSatisfied(results, { profile: 'azure-customer' });
  assert.equal(
    report.satisfied.some((card) => card.key === 'p3-sso'),
    true,
  );
  const e2e = report.open.find((card) => card.key === 'p4-e2e');
  assert.equal(e2e.checks.find((item) => item.id === 'sso-login').status, 'pass');
  assert.equal(
    e2e.checks.some((item) => item.status === 'missing'),
    true,
  );
});

test('the cli rejects a bad invocation and does not run checks', async () => {
  const errors = [];
  const code = await main(['--profile', 'azure-customer'], {
    io: {
      log() {},
      error(text) {
        errors.push(text);
      },
    },
    exec: async () => {
      throw new Error('should not run');
    },
    fetch: async () => {
      throw new Error('should not fetch');
    },
  });
  assert.equal(code, 3);
  assert.match(errors.join('\n'), /--card or --set/);

  const help = [];
  assert.equal(
    await main(['--help'], {
      io: {
        log(text) {
          help.push(text);
        },
        error() {},
      },
    }),
    0,
  );
  assert.match(help.join('\n'), /does not post/);
});
