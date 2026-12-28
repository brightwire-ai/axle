// Secure software factory phase 9 (F13). Drift in the required checks on main,
// and in runner egress that reopens 0.0.0.0/0. Adding a required context is
// not drift. The scheduled job authenticates with the GitHub App installation
// token in the fleet Actions secret AXLE_ADMINISTRATION_READ. It does not use
// a personal access token. When that secret is absent the job fails loudly (#1695).

export const DRIFT_SECRET = 'AXLE_ADMINISTRATION_READ';

/**
 * Required checks on main, taken from the default-branch ruleset.
 * Both are pinned to the GitHub Actions app (integration id 15368).
 * The previous per-job contexts are enforced through `ci required`.
 */
export const BASELINE_REQUIRED_CHECKS = Object.freeze([
  Object.freeze({ context: 'ci required', appId: 15368 }),
  Object.freeze({ context: 'DCO sign-off', appId: 15368 }),
]);

export function isPersonalAccessToken(token) {
  const value = String(token || '');
  return value.startsWith('ghp_') || value.startsWith('github_pat_');
}

/**
 * A removed baseline context, or a baseline app pin that moved, is drift.
 * A context that was not in the baseline is not.
 * A missing app id (the contexts-only API) is not a pin change.
 */
export function requiredCheckDrift(observed, baseline = BASELINE_REQUIRED_CHECKS) {
  const list = Array.isArray(observed) ? observed : [];
  const byName = new Map(list.map((check) => [String(check?.context || ''), check]));
  const drifts = [];
  for (const need of baseline) {
    const got = byName.get(need.context);
    if (!got) {
      drifts.push({ kind: 'context-removed', context: need.context });
      continue;
    }
    if (need.appId == null || got.appId == null) continue;
    if (Number(got.appId) !== Number(need.appId)) {
      drifts.push({
        kind: 'app-pin',
        context: need.context,
        appId: Number(got.appId),
        expected: Number(need.appId),
      });
    }
  }
  return drifts;
}

/** Lines under a top-level-or-nested `internetCidrs:` list. */
export function internetCidrs(text) {
  const lines = String(text || '').split(/\r?\n/);
  const cidrs = [];
  let inList = false;
  let listIndent = 0;
  for (const line of lines) {
    if (!inList) {
      const head = /^(\s*)internetCidrs:\s*(?:#.*)?$/.exec(line);
      if (head) {
        inList = true;
        listIndent = head[1].length;
      }
      continue;
    }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = /^\s*/.exec(line)[0].length;
    if (indent <= listIndent) break;
    const item = /^\s*-\s*['"]?([^\s'"]+)['"]?\s*(?:#.*)?$/.exec(line);
    if (!item) break;
    cidrs.push(item[1]);
  }
  return cidrs;
}

/** After F4, a deployment value that reopens 0.0.0.0/0 is drift. */
export function egressDrift(cidrs) {
  if ((Array.isArray(cidrs) ? cidrs : []).includes('0.0.0.0/0')) {
    return [{ kind: 'egress', detail: 'runner internetCidrs reopens 0.0.0.0/0' }];
  }
  return [];
}

export function checksFromProtection(body) {
  const checks = body?.required_status_checks?.checks;
  if (Array.isArray(checks)) {
    return checks
      .filter((check) => check?.context)
      .map((check) => ({
        context: String(check.context),
        appId: check.app_id == null ? null : Number(check.app_id),
      }));
  }
  const contexts = body?.required_status_checks?.contexts;
  if (Array.isArray(contexts)) {
    return contexts.filter(Boolean).map((context) => ({ context: String(context), appId: null }));
  }
  return [];
}

export function checksFromRuleset(ruleset) {
  const out = [];
  for (const rule of ruleset?.rules || []) {
    if (rule?.type !== 'required_status_checks') continue;
    const checks = rule.parameters?.required_status_checks || [];
    for (const check of checks) {
      if (!check?.context) continue;
      const appId = check.integration_id == null ? null : Number(check.integration_id);
      out.push({ context: String(check.context), appId });
    }
  }
  return out;
}

function driftLine(item) {
  if (item.kind === 'context-removed') return `required check removed: ${item.context}`;
  if (item.kind === 'app-pin') {
    return `required check app pin changed: ${item.context} is ${item.appId}, baseline ${item.expected}`;
  }
  if (item.kind === 'egress') return item.detail;
  return item.kind;
}

/**
 * One scheduled run. Exit 0 when nothing drifted.
 * Exit 1 when AXLE_ADMINISTRATION_READ is absent, classic protection and the
 * branch rules are both unreadable, a required context was removed, a baseline
 * app pin changed, or runner egress reopens 0.0.0.0/0.
 * The token is never written to the log.
 */
export async function runFactoryDrift({
  env = {},
  fetchImpl,
  readFile,
  log = () => {},
  error = () => {},
} = {}) {
  const token = env[DRIFT_SECRET] || '';
  if (!token) {
    error(`${DRIFT_SECRET} is unset; factory drift check cannot run.`);
    return 1;
  }
  if (isPersonalAccessToken(token)) {
    error('factory drift refuses a personal access token; use the GitHub App installation token');
    return 1;
  }
  const repo = String(env.FACTORY_DRIFT_REPO || '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    error('FACTORY_DRIFT_REPO is required (owner/name)');
    return 1;
  }
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'axle-factory-drift',
  };
  const get = async (path) => {
    const res = await fetchImpl(`https://api.github.com${path}`, { headers });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };
  const protection = await get(`/repos/${repo}/branches/main/protection`);
  let observed;
  if (protection.status === 200) {
    observed = checksFromProtection(protection.json);
  } else if (protection.status === 404) {
    // Classic protection is absent once main is governed by a ruleset. The
    // required checks then come from the rules that apply to that branch.
    // Any other status is a failed read and does not fall back.
    // per_page=100 is the endpoint maximum. A longer list fails closed:
    // a baseline check that was not on the page is reported as removed.
    const branchRules = await get(`/repos/${repo}/rules/branches/main?per_page=100`);
    if (branchRules.status !== 200 || !Array.isArray(branchRules.json)) {
      error(`branch protection read failed: HTTP ${protection.status}`);
      error(
        branchRules.status === 200
          ? 'branch rules read failed: invalid body'
          : `branch rules read failed: HTTP ${branchRules.status}`,
      );
      return 1;
    }
    log('branch protection absent (HTTP 404); using branch rules');
    observed = checksFromRuleset({ rules: branchRules.json });
  } else {
    error(`branch protection read failed: HTTP ${protection.status}`);
    return 1;
  }
  const listed = await get(`/repos/${repo}/rulesets`);
  if (listed.status === 200 && Array.isArray(listed.json)) {
    for (const row of listed.json) {
      if (!row?.id) continue;
      const one = await get(`/repos/${repo}/rulesets/${row.id}`);
      if (one.status !== 200) continue;
      observed.push(...checksFromRuleset(one.json));
    }
  }
  const drifts = requiredCheckDrift(observed);
  const valuesPath = env.FACTORY_DRIFT_VALUES || 'hub/values.yaml';
  let valuesText = null;
  try {
    valuesText = readFile(valuesPath);
  } catch {
    valuesText = null;
  }
  if (valuesText == null) {
    log(`egress: deployment values not in this checkout (${valuesPath}); recorded as unread`);
  } else {
    drifts.push(...egressDrift(internetCidrs(valuesText)));
  }
  if (!drifts.length) {
    log('factory drift: none');
    return 0;
  }
  for (const item of drifts) error(driftLine(item));
  return 1;
}
