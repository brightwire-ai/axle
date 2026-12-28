import { kubectlContext, notFound, parseJson, runCmd } from '../lib/cloud.mjs';
import { fail, log, note, pass, skip } from '../lib/outcome.mjs';
import { excerpt } from '../lib/redact.mjs';

export const id = 'gateway-health';

const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export async function run(ctx) {
  const name = ctx.env.AXLE_GATEWAY_NAME || 'axle-edge';
  const ns = ctx.env.AXLE_GATEWAY_NAMESPACE || 'platform';
  if (!NAME.test(name) || !NAME.test(ns))
    return fail('gateway name or namespace is not a DNS label');
  const kube = await kubectlContext(ctx.exec);
  if (!kube.ok) return skip(kube.skip);
  const res = await runCmd(ctx.exec, 'kubectl', ['get', 'gateway', name, '-n', ns, '-o', 'json']);
  if (res.code !== 0) {
    if (notFound(res))
      return fail(`gateway ${ns}/${name} was not found`, [note(`context ${kube.context}`)]);
    return fail(`kubectl get gateway ${ns}/${name} failed`, [
      log(excerpt(res.stderr || res.stdout, ctx.env) || 'kubectl failed'),
    ]);
  }
  const conditions = parseJson(res.stdout)?.status?.conditions;
  if (!Array.isArray(conditions)) return fail(`gateway ${ns}/${name} has no status conditions`);
  const programmed = conditions.find((item) => item?.type === 'Programmed');
  const accepted = conditions.find((item) => item?.type === 'Accepted');
  const where = note(`gateway ${ns}/${name}`);
  if (programmed) {
    if (programmed.status === 'True') return pass([where, note('Programmed True')]);
    return fail(`gateway Programmed is ${programmed.status || 'unknown'}`, [where]);
  }
  if (accepted?.status === 'True') return pass([where, note('Accepted True')]);
  return fail(`gateway ${ns}/${name} is not Programmed or Accepted`, [where]);
}

export default { id, run };
