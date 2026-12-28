import { kubectlContext, notFound, parseJson, runCmd } from '../lib/cloud.mjs';
import { fail, log, note, pass, skip } from '../lib/outcome.mjs';
import { excerpt } from '../lib/redact.mjs';

export const id = 'spoke-health';

const NS = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export async function run(ctx) {
  const raw = ctx.env.AXLE_SPOKE_NAMESPACE || '';
  if (!raw) return skip('AXLE_SPOKE_NAMESPACE is not set');
  const names = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!names.length || names.some((ns) => !NS.test(ns)))
    return fail('AXLE_SPOKE_NAMESPACE is not a namespace name');
  const kube = await kubectlContext(ctx.exec);
  if (!kube.ok) return skip(kube.skip);
  const phases = [];
  for (const ns of names) {
    const res = await runCmd(ctx.exec, 'kubectl', ['get', 'ns', ns, '-o', 'json']);
    if (res.code !== 0) {
      if (notFound(res))
        return fail(`namespace ${ns} was not found`, [note(`context ${kube.context}`)]);
      return fail(`kubectl get ns ${ns} failed`, [
        log(excerpt(res.stderr || res.stdout, ctx.env) || 'kubectl failed'),
      ]);
    }
    const phase = parseJson(res.stdout)?.status?.phase;
    if (phase !== 'Active') return fail(`namespace ${ns} phase is ${phase || 'unknown'}`);
    phases.push(ns);
  }
  return pass([note(`namespace ${phases.join(', ')} is Active`), note(`context ${kube.context}`)]);
}

export default { id, run };
