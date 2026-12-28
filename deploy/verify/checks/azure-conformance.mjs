import { existsSync } from 'node:fs';
import path from 'node:path';
import { azureLogin, runCmd } from '../lib/cloud.mjs';
import { fail, log, note, pass, skip } from '../lib/outcome.mjs';
import { excerpt } from '../lib/redact.mjs';

export const id = 'azure-conformance';

export async function run(ctx) {
  const fleet = ctx.env.AXLE_FLEET_DIR || '';
  if (!fleet) return skip('AXLE_FLEET_DIR is not set');
  if (/[\0\n]/.test(fleet)) return fail('AXLE_FLEET_DIR is not a directory path');
  const who = await azureLogin(ctx.exec);
  if (!who.ok) return skip(who.skip);
  const script = path.join(ctx.repoRoot, 'tools', 'conformance', 'run.py');
  if (!existsSync(script)) return skip('tools/conformance/run.py is not in this checkout');
  const report = ctx.env.AXLE_CONFORMANCE_REPORT || path.join(ctx.outDir, 'conformance-report');
  const res = await runCmd(ctx.exec, 'python3', [
    script,
    '--provider',
    'azure',
    '--fleet',
    fleet,
    '--report',
    report,
    '--profile',
    'install',
  ]);
  if (res.missing) return skip('python3 is not on PATH');
  const line = excerpt(res.stdout, ctx.env) || excerpt(res.stderr, ctx.env);
  if (res.code === 0)
    return pass([note(`conformance exit 0, report ${report}`), ...(line ? [log(line)] : [])]);
  return fail(`conformance exit ${res.code}`, [
    note(`report ${report}`),
    ...(line ? [log(line)] : []),
  ]);
}

export default { id, run };
