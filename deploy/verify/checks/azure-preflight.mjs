import { azureLogin } from '../lib/cloud.mjs';
import { fail, note, pass } from '../lib/outcome.mjs';

export const id = 'azure-preflight';

// Proves the operator identity can read an Enabled subscription. The runbook's
// other preflight rows stay on the card checklist.
export async function run(ctx) {
  const who = await azureLogin(ctx.exec);
  if (!who.ok) return { status: 'skip', reason: who.skip, evidence: [] };
  const state = String(who.account.state || '');
  const name = String(who.account.name || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  if (state !== 'Enabled') return fail(`subscription state is ${state || 'unknown'}`);
  return pass([note(`subscription ${name || '(unnamed)'} is Enabled`)]);
}

export default { id, run };
