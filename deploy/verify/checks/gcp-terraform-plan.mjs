import { gcloudLogin } from '../lib/cloud.mjs';
import { terraformPlan } from '../lib/terraform.mjs';

export const id = 'gcp-terraform-plan';

export async function run(ctx) {
  return terraformPlan(ctx, gcloudLogin);
}

export default { id, run };
