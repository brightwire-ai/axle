import { runCmd } from './cloud.mjs';
import { fail, log, pass, skip } from './outcome.mjs';
import { excerpt } from './redact.mjs';

function summary(stdout) {
  const lines = String(stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const interesting = lines.filter((line) => /No changes|Plan:|Error:/.test(line));
  return (interesting.length ? interesting : lines).slice(-4).join(' | ').slice(0, 500);
}

export async function terraformPlan(ctx, login) {
  const dir = ctx.env.AXLE_TF_DIR || '';
  if (!dir) return skip('AXLE_TF_DIR is not set');
  if (/[\0\n]/.test(dir)) return fail('AXLE_TF_DIR is not a directory path');
  const who = await login(ctx.exec);
  if (!who.ok) return skip(who.skip);
  const version = await runCmd(ctx.exec, 'terraform', ['version']);
  if (version.missing) return skip('terraform is not on PATH');
  if (version.code !== 0)
    return fail('terraform version failed', [
      log(excerpt(version.stderr || version.stdout, ctx.env) || 'terraform version failed'),
    ]);
  const plan = await runCmd(ctx.exec, 'terraform', [
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    '-chdir=' + dir,
    'plan',
    '-detailed-exitcode',
    '-input=false',
    '-lock=false',
    '-no-color',
  ]);
  const line = summary(plan.stdout) || summary(plan.stderr);
  if (plan.code === 0) return pass([log(line || 'plan exit 0, no changes')]);
  if (plan.code === 2) return fail('plan reported changes', [log(line || 'terraform plan exit 2')]);
  return fail('terraform plan failed', [
    log(excerpt(plan.stderr || plan.stdout, ctx.env) || `terraform plan exit ${plan.code}`),
  ]);
}
