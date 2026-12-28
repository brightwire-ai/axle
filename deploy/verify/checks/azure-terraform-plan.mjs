import { azureLogin } from '../lib/cloud.mjs';
import { terraformPlan } from '../lib/terraform.mjs';

export const id = 'azure-terraform-plan';

export async function run(ctx) {
  return terraformPlan(ctx, azureLogin);
}

export default { id, run };
