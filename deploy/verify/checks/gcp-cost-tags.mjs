import { gcloudLogin, parseJson, runCmd } from '../lib/cloud.mjs';
import { fail, note, pass, skip } from '../lib/outcome.mjs';
import { excerpt } from '../lib/redact.mjs';

export const id = 'gcp-cost-tags';

export const LABEL_KEYS = ['axle-managed-by'];

const PROJECT = /^[a-z][a-z0-9-]{4,61}$/;
const BILLING = /^[A-Z0-9]{6}-[A-Z0-9]{6}-[A-Z0-9]{6}$/;

function labelsOf(cluster) {
  return cluster?.resourceLabels || cluster?.resource_labels || {};
}

export async function run(ctx) {
  const project = ctx.env.AXLE_GCP_PROJECT || '';
  if (!project) return skip('AXLE_GCP_PROJECT is not set');
  if (!PROJECT.test(project)) return fail('AXLE_GCP_PROJECT is not a project id');
  const who = await gcloudLogin(ctx.exec);
  if (!who.ok) return skip(who.skip);
  const listed = await runCmd(ctx.exec, 'gcloud', [
    'container',
    'clusters',
    'list',
    '--project',
    project,
    '--format=json',
  ]);
  if (listed.code !== 0)
    return fail('could not list clusters', [
      note(
        excerpt(listed.stderr || listed.stdout, ctx.env) || 'gcloud container clusters list failed',
      ),
    ]);
  const clusters = parseJson(listed.stdout);
  if (!Array.isArray(clusters) || !clusters.length) return fail('no clusters in the project');
  const unlabeled = clusters.filter((cluster) => LABEL_KEYS.some((key) => !labelsOf(cluster)[key]));
  if (unlabeled.length) {
    const names = unlabeled.map((cluster) => cluster.name || '(unnamed)').join(', ');
    return fail(`clusters missing ${LABEL_KEYS.join(', ')}: ${names}`);
  }
  const channels = await runCmd(ctx.exec, 'gcloud', [
    'monitoring',
    'channels',
    'list',
    '--project',
    project,
    '--format=json',
  ]);
  if (channels.code !== 0)
    return fail('could not list monitoring channels', [
      note(
        excerpt(channels.stderr || channels.stdout, ctx.env) ||
          'gcloud monitoring channels list failed',
      ),
    ]);
  const channelList = parseJson(channels.stdout);
  const match = Array.isArray(channelList)
    ? channelList.find((channel) =>
        /axle budget/i.test(String(channel.displayName || channel.display_name || '')),
      )
    : null;
  if (match) {
    const display = excerpt(String(match.displayName || match.display_name), ctx.env);
    return pass([
      note(`label keys ${LABEL_KEYS.join(', ')} on ${clusters.length} cluster(s)`),
      note(display),
    ]);
  }
  const billing = ctx.env.AXLE_GCP_BILLING_ACCOUNT || '';
  if (!billing) return fail('no budget alert path found');
  if (!BILLING.test(billing)) return fail('AXLE_GCP_BILLING_ACCOUNT is not a billing account id');
  const budgets = await runCmd(ctx.exec, 'gcloud', [
    'billing',
    'budgets',
    'list',
    `--billing-account=${billing}`,
    '--format=json',
  ]);
  if (budgets.code !== 0)
    return fail('could not list billing budgets', [
      note(
        excerpt(budgets.stderr || budgets.stdout, ctx.env) || 'gcloud billing budgets list failed',
      ),
    ]);
  const budgetList = parseJson(budgets.stdout);
  const named = Array.isArray(budgetList)
    ? budgetList
        .map((item) => String(item.displayName || item.display_name || ''))
        .filter((name) => /^axle-/i.test(name))
    : [];
  if (!named.length) return fail('no axle billing budget found');
  return pass([
    note(`label keys ${LABEL_KEYS.join(', ')} on ${clusters.length} cluster(s)`),
    note(`budgets ${named.map((name) => excerpt(name, ctx.env)).join(', ')}`),
  ]);
}

export default { id, run };
