import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadProfile, repoRoot } from './manifest.mjs';
import { redact } from './redact.mjs';
import { expandVerify, getCheck } from './registry.mjs';
import { finalizeResult, readResults, writeResult } from './result.mjs';
import { cardsSatisfied } from './satisfy.mjs';
import { renderSummary } from './summary.mjs';

export class Usage extends Error {
  constructor(message) {
    super(message);
    this.name = 'Usage';
  }
}

function rollup(members, cardKey, timestamp, env) {
  const failed = members.filter((result) => result.status === 'fail');
  const skipped = members.filter((result) => result.status === 'skip');
  let status = 'pass';
  let reason;
  if (failed.length) {
    status = 'fail';
    reason = `failed: ${failed.map((result) => result.checkId).join(', ')}`;
  } else if (skipped.length) {
    status = 'skip';
    reason = `skipped: ${skipped.map((result) => result.checkId).join(', ')}`;
  }
  return finalizeResult(
    {
      checkId: 'e2e-standard',
      status,
      timestamp,
      cardKey,
      reason,
      evidence: members.map((result) => ({
        kind: 'note',
        text: `${result.checkId} ${result.status}${result.reason ? `: ${result.reason}` : ''}`,
      })),
    },
    env,
  );
}

function safeFail(checkId, cardKey, timestamp, env, reason) {
  return finalizeResult(
    {
      checkId,
      status: 'fail',
      timestamp,
      cardKey,
      reason: reason || 'check failed',
      evidence: [],
    },
    env,
  );
}

export async function runChecks({
  profile,
  card,
  outDir,
  env,
  exec,
  fetch,
  now = () => new Date(),
  root = repoRoot,
}) {
  if (!outDir) throw new Usage('--out is required');
  const manifest = loadProfile(profile, root);
  const found = manifest.cards.find((item) => item.key === card);
  if (!found) throw new Usage(`unknown card ${card} on ${profile}`);
  if (!found.verify) throw new Usage(`card ${card} has no verify id`);
  const ids = expandVerify(found.verify, profile);
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const checkId of ids) {
    const timestamp = now().toISOString();
    const check = getCheck(checkId);
    let outcome;
    try {
      outcome = await check.run({
        env,
        exec,
        fetch,
        profile,
        cardKey: card,
        repoRoot: root,
        outDir,
        now,
      });
    } catch (err) {
      outcome = { status: 'fail', reason: `check threw: ${err?.message || err}`, evidence: [] };
    }
    if (!outcome || !['pass', 'fail', 'skip'].includes(outcome.status)) {
      outcome = { status: 'fail', reason: 'check returned no status', evidence: [] };
    }
    let result;
    try {
      result = finalizeResult(
        {
          checkId,
          status: outcome.status,
          timestamp,
          cardKey: card,
          reason: outcome.reason,
          evidence: outcome.evidence,
        },
        env,
      );
    } catch {
      result = safeFail(checkId, card, timestamp, env, 'check result could not be recorded');
    }
    writeResult(outDir, result);
    written.push(result);
  }
  if (found.verify === 'e2e-standard') {
    const timestamp = now().toISOString();
    let combined;
    try {
      combined = rollup(written, card, timestamp, env);
    } catch {
      combined = safeFail('e2e-standard', card, timestamp, env, 'rollup could not be recorded');
    }
    writeResult(outDir, combined);
    written.push(combined);
  }
  const judgment = cardsSatisfied(outDir, { profile, root });
  const summary = renderSummary({ profile, cardKey: card, results: written, judgment });
  writeFileSync(path.join(outDir, 'SUMMARY.md'), summary, 'utf8');
  return { results: written, summary, judgment, exitCode: exitCode(written) };
}

export function exitCode(results) {
  const members = results.filter((result) => result.checkId !== 'e2e-standard');
  if (members.some((result) => result.status === 'fail')) return 1;
  if (members.some((result) => result.status === 'skip')) return 2;
  return 0;
}

export function parseArgs(argv) {
  const args = { profile: '', card: '', set: '', outDir: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Usage(`missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === '--profile') args.profile = next();
    else if (arg === '--card') args.card = next();
    else if (arg === '--set') args.set = next();
    else if (arg === '--out') args.outDir = next();
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Usage(`unknown argument ${arg}`);
  }
  return args;
}

export const HELP = `deploy-verify — run install checks and write RESULT.json files.

This program does not post to Planka or any other service.

  node deploy/verify/run.mjs --profile azure-customer|gcp-hub (--card <key> | --set e2e-standard) --out <dir>

Exit 0 when every check passed, 1 when any failed, 2 when any skipped and none failed, 3 on usage.
`;

export async function main(argv, deps = {}) {
  const io = deps.io || {
    log: (text) => process.stdout.write(text),
    error: (text) => process.stderr.write(text),
  };
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.error(`${err.message}\n${HELP}`);
    return 3;
  }
  if (args.help) {
    io.log(HELP);
    return 0;
  }
  if (args.set && args.card) {
    io.error(`pass either --card or --set\n${HELP}`);
    return 3;
  }
  if (args.set && args.set !== 'e2e-standard') {
    io.error(`--set only accepts e2e-standard\n${HELP}`);
    return 3;
  }
  const card = args.set ? 'p4-e2e' : args.card;
  if (!card || !args.profile || !args.outDir) {
    io.error(`--profile, --out, and --card or --set are required\n${HELP}`);
    return 3;
  }
  if (args.profile !== 'azure-customer' && args.profile !== 'gcp-hub') {
    io.error(`--profile must be azure-customer or gcp-hub\n${HELP}`);
    return 3;
  }
  try {
    const outcome = await runChecks({
      profile: args.profile,
      card,
      outDir: args.outDir,
      env: deps.env || process.env,
      exec: deps.exec,
      fetch: deps.fetch,
      now: deps.now,
      root: deps.root,
    });
    io.log(outcome.summary);
    return outcome.exitCode;
  } catch (err) {
    if (err instanceof Usage) {
      io.error(`${err.message}\n`);
      return 3;
    }
    io.error(`deploy-verify: ${redact(err?.message || err, deps.env || process.env)}\n`);
    return 1;
  }
}

export function loadWritten(outDir) {
  return readResults(outDir);
}
