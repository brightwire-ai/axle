import azureConformance from '../checks/azure-conformance.mjs';
import azureCostTags from '../checks/azure-cost-tags.mjs';
import azurePreflight from '../checks/azure-preflight.mjs';
import azureTerraformPlan from '../checks/azure-terraform-plan.mjs';
import backupDr from '../checks/backup-dr.mjs';
import chatRoundtrip from '../checks/chat-roundtrip.mjs';
import controlApiIssue from '../checks/control-api-issue.mjs';
import e2eStandard from '../checks/e2e-standard.mjs';
import gatewayHealth from '../checks/gateway-health.mjs';
import gcpCostTags from '../checks/gcp-cost-tags.mjs';
import gcpTerraformPlan from '../checks/gcp-terraform-plan.mjs';
import mailRoundtrip from '../checks/mail-roundtrip.mjs';
import modelCall from '../checks/model-call.mjs';
import plankaReachability from '../checks/planka-reachability.mjs';
import spokeHealth from '../checks/spoke-health.mjs';
import ssoLogin from '../checks/sso-login.mjs';

const CHECKS = [
  azureConformance,
  azureCostTags,
  azurePreflight,
  azureTerraformPlan,
  backupDr,
  chatRoundtrip,
  controlApiIssue,
  gatewayHealth,
  gcpCostTags,
  gcpTerraformPlan,
  mailRoundtrip,
  modelCall,
  plankaReachability,
  spokeHealth,
  ssoLogin,
];

export const checks = new Map(CHECKS.map((check) => [check.id, check]));
export const sets = new Map([[e2eStandard.id, e2eStandard]]);

export function knownVerifyId(id) {
  return checks.has(id) || sets.has(id);
}

export function expandVerify(id, profile) {
  const set = sets.get(id);
  if (set) return set.expand(profile);
  if (!checks.has(id)) throw new Error(`no check for verify id ${id}`);
  return [id];
}

export function getCheck(id) {
  const check = checks.get(id);
  if (!check) throw new Error(`no check implementation for ${id}`);
  return check;
}
