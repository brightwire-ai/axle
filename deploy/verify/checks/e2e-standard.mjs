export const id = 'e2e-standard';

// The standard install card is this set, not a single probe. Cost tags follow
// the profile: an Azure install does not fail for a missing GCP label check.
const COMMON = [
  'sso-login',
  'chat-roundtrip',
  'model-call',
  'planka-reachability',
  'control-api-issue',
  'mail-roundtrip',
  'backup-dr',
];

const COST = {
  'azure-customer': 'azure-cost-tags',
  'gcp-hub': 'gcp-cost-tags',
};

export function expand(profile) {
  const cost = COST[profile];
  if (!cost) throw new Error(`e2e-standard has no cost check for profile ${profile}`);
  return [...COMMON, cost];
}

export default { id, expand };
