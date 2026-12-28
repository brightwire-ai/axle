import { azureLogin, parseJson, runCmd } from '../lib/cloud.mjs';
import { fail, note, pass, skip } from '../lib/outcome.mjs';
import { excerpt } from '../lib/redact.mjs';

export const id = 'azure-cost-tags';

export const TAG_KEYS = ['axle-managed-by', 'axle-installation', 'axle-profile', 'axle-plane'];
export const PLANES = ['network', 'platform', 'data', 'tenants'];

const PREFIX = /^[a-z0-9][a-z0-9-]{2,5}$/;

export async function run(ctx) {
  const prefix = ctx.env.AXLE_AZURE_PREFIX || '';
  if (!prefix) return skip('AXLE_AZURE_PREFIX is not set');
  if (!PREFIX.test(prefix)) return fail('AXLE_AZURE_PREFIX is not a name prefix');
  const who = await azureLogin(ctx.exec);
  if (!who.ok) return skip(who.skip);
  const missing = [];
  for (const plane of PLANES) {
    const name = `rg-${prefix}-${plane}`;
    const res = await runCmd(ctx.exec, 'az', [
      'group',
      'show',
      '-n',
      name,
      '--query',
      '{name:name,tags:tags}',
      '-o',
      'json',
    ]);
    if (res.code !== 0) {
      missing.push(`${name} missing`);
      continue;
    }
    const tags = parseJson(res.stdout)?.tags || {};
    const absent = TAG_KEYS.filter((key) => tags[key] == null || tags[key] === '');
    if (absent.length) missing.push(`${name} missing ${absent.join(', ')}`);
    else if (tags['axle-plane'] !== plane)
      missing.push(`${name} axle-plane is ${tags['axle-plane']}`);
  }
  const budgets = await runCmd(ctx.exec, 'az', [
    'consumption',
    'budget',
    'list',
    '--query',
    '[].name',
    '-o',
    'tsv',
  ]);
  if (budgets.code !== 0) {
    return fail('could not list consumption budgets', [
      note(
        excerpt(budgets.stderr || budgets.stdout, ctx.env) || 'az consumption budget list failed',
      ),
    ]);
  }
  const names = budgets.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (!names.length) missing.push('no consumption budget');
  if (missing.length) return fail(missing.join('; '), [note(`tag keys ${TAG_KEYS.join(', ')}`)]);
  return pass([
    note(`tag keys ${TAG_KEYS.join(', ')} on rg-${prefix}-{${PLANES.join(',')}}`),
    note(`budgets ${names.join(', ')}`),
  ]);
}

export default { id, run };
