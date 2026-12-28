// Opening and reusing the run's pull request. The body text lives in pull-request-body.mjs.
// A checkpoint may create the pull request; the same run's later create then returns 422
// because that pull request already exists. Reuse replaces only the runner-report section.

import { replaceRunnerReport, runnerPullRequestBody } from './pull-request-body.mjs';

export function summarizeGithubError(json) {
  if (!json || typeof json !== 'object') return '';
  const parts = [];
  if (typeof json.message === 'string') parts.push(json.message);
  for (const e of Array.isArray(json.errors) ? json.errors : []) {
    if (typeof e === 'string') parts.push(e);
    else if (e && typeof e.message === 'string') parts.push(e.message);
  }
  return parts.join('; ').slice(0, 300);
}

async function replaceExistingReport(gh, c, pr, body, log) {
  const current = typeof pr?.body === 'string' ? pr.body : '';
  const next = replaceRunnerReport(current, body);
  if (next === current) return pr;
  const patched = await gh('PATCH', `https://api.github.com/repos/${c.repo}/pulls/${pr.number}`, {
    body: next,
  });
  if (!patched.ok) {
    throw new Error(
      `GitHub update PR #${pr.number} body failed: HTTP ${patched.status} ${summarizeGithubError(patched.json)}`,
    );
  }
  log(`replaced runner report on PR #${pr.number}`);
  return patched.json?.html_url ? patched.json : { ...pr, body: next };
}

/**
 * Create the pull request, or when GitHub says one already exists (422), reuse it and replace
 * only its runner-report section with `c.body` (the final report, wrapped with the runner footer).
 * `gh(method, url, body)` is the claim-scoped GitHub JSON client.
 */
export async function openRunnerPullRequest(c, gh, { log = () => {} } = {}) {
  const [owner] = c.repo.split('/');
  const body = runnerPullRequestBody(c.body, { id: c.id, runId: c.runId });

  const pinned = c.task?.existingHead;
  const pinnedNumber =
    pinned && Number.isInteger(Number(pinned.number)) ? Number(pinned.number) : 0;
  if (pinnedNumber > 0) {
    const got = await gh('GET', `https://api.github.com/repos/${c.repo}/pulls/${pinnedNumber}`);
    if (!got.ok)
      throw new Error(`existing pull request #${pinnedNumber} lookup failed: HTTP ${got.status}`);
    const pr = got.json;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!pr || pr.state !== 'open' || pr.merged_at)
      throw new Error(`existing pull request #${pinnedNumber} is not open`);
    if (pr.head?.ref !== c.branch)
      throw new Error(
        `existing pull request #${pinnedNumber} head is ${pr.head?.ref || 'missing'}, not ${c.branch}`,
      );
    const headRepo = pr.head?.repo?.full_name;
    if (headRepo && headRepo !== c.repo)
      throw new Error(
        `existing pull request #${pinnedNumber} head is in ${headRepo}, not ${c.repo}`,
      );
    log(`push updates existing PR #${pr.number} ${pr.html_url}; not opening a new pull request`);
    return replaceExistingReport(gh, c, pr, body, log);
  }

  const created = await gh('POST', `https://api.github.com/repos/${c.repo}/pulls`, {
    title: c.title,
    head: c.branch,
    base: c.base,
    body,
    maintainer_can_modify: true,
    ...(c.draft === true ? { draft: true } : {}),
  });
  if (created.ok && created.json?.html_url) {
    log(
      `opened ${created.json.draft ? 'draft ' : ''}PR #${created.json.number} ${created.json.html_url}`,
    );
    return created.json;
  }
  if (created.status !== 422) {
    throw new Error(
      `GitHub create PR failed: HTTP ${created.status} ${summarizeGithubError(created.json)}`,
    );
  }
  log(
    `create PR returned 422 (${summarizeGithubError(created.json)}); looking for an existing open PR for ${owner}:${c.branch}`,
  );
  const q = new URLSearchParams({ head: `${owner}:${c.branch}`, state: 'open' });
  const list = await gh('GET', `https://api.github.com/repos/${c.repo}/pulls?${q}`);
  if (!list.ok || !Array.isArray(list.json))
    throw new Error(`GitHub list PRs failed: HTTP ${list.status}`);
  const matches = list.json.filter((p) => p?.head?.ref === c.branch);
  const existing = matches.find((p) => p?.base?.ref === c.base) ?? matches[0];
  if (!existing?.html_url)
    throw new Error(`GitHub refused the PR (422) and no open PR exists for ${owner}:${c.branch}`);
  log(`reusing PR #${existing.number} ${existing.html_url}`);
  let current = existing;
  if (typeof existing.body !== 'string') {
    const got = await gh('GET', `https://api.github.com/repos/${c.repo}/pulls/${existing.number}`);
    if (got.ok && got.json) current = got.json;
  }
  return replaceExistingReport(gh, c, current, body, log);
}
