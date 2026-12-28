---
name: github-agent-lifecycle
description: >-
  Ticket-to-PR loop for hub work in Axle: brief a coding runner through the Control API with a
  self-contained WHAT/WHY/WHERE/CONSTRAINTS/VERIFY brief, the runner (GitHub App token,
  repo-scoped) pushes a branch and opens a PR, CI runs, a different model or a human reviews,
  a human merges; when the human merge is Casey on his laptop, give one paste-safe multi-step
  `gh` shell block he can re-run. Evidence is the Control API runner record and the PR. Use for
  any code, chart, policy or doc change. Do NOT push, commit or merge yourself; you hold no
  GitHub credentials.
metadata:
  owner: hub-admin
  version: 1.4.0
  verification: fixtures/github-agent-lifecycle.eval.yaml
  origin: "seed hub github-agent-lifecycle + github-write; triage REWRITE; 1.1.0 Casey paste-safe multi-gh merge handoff 2026-09-25; 1.1.1 body marker paste-safe for eval; 1.2.0 spoke check after merge (Casey 2026-10-19); 1.3.0 a red pull request is marked ready, then mentioned; 1.4.0 AP1 mentions human @<hub admin> only, never @hub-admin-assistant"
---

# Ticket to PR (coding runners)

## Model

```
ticket/request -> brief -> runner Job (repo-scoped token) -> branch + PR -> CI -> review -> human merge -> verify
```

The runner is a Kubernetes Job in the `runners` namespace with a GitHub installation token
for exactly the target repository, network to GitHub and LiteLLM only (PRD 9.3). It has no
cluster API access. You never see the token.

## Brief (the entire handoff)

```text
REPO: <org>/<repo>   BASE: main
WHAT: <the change>
WHY: <ticket or request id; acceptance criteria>
WHERE: <paths>
CONSTRAINTS: <no secret values; no loosening of policies, admission rules or chart security;
              layering law; one concern per PR>
VERIFY: <commands the runner must run and paste into the PR body: chart tests, lint, eval>
PR_TITLE / PR_BODY: <conventional title; body ends with the evidence and the record id>
```

Submit as a Control API runner request (`kind: support`, `summary: "coding-runner: ..."`,
`payload.brief`, `payload.repo`) or the dedicated runner endpoint when your scope has it.

## Review to Done

1. Poll the runner record once per turn; do not busy-loop.
2. When the PR exists, verify with `github-link-hygiene` (SHA, branch, PR number from the
   record) before mentioning it anywhere.
3. Review by a different model (`cross-review`) or hand to a human; a Deployment or
   the `reviewer` seat (Gabriela) reviews on the review model lane as a gateway turn.
4. CI must be green and the branch up to date; a human merges. You never merge.
5. After merge, verify the effect (Argo sync, canary logs, published digest), then run the
   card's Spoke check with `spoke-acceptance-test` once the change is on the spoke (canary first;
   ask `main` on the card when your token cannot read the audit) and paste its `## SPOKE CHECK`
   evidence (directive id, reply, tools, cost). A check that needs a signed-in person names that
   human verifier. Close the ticket with the PR link and the verification evidence.

## Human merge handoff (a red pull request)

This handoff is for a red pull request: a human merges it. Yellow merges after the reviewer
approves and the checks are green. Green is routine auto-merge. Do not hand a person a yellow
or green pull request. Say the color. Do not write `core`, `class a`, or `class b` in the note
`main` posts. The class token stays in the runner body.

If the pull request is a draft and checks have not run, mark it ready first
(`control_api_request POST /api/runners/<id>/ready`) or say why not (no runner id, 403, or 404).
Then send `main` the `hub-operating-reference` notice: the human hub admin (`maintainers` /
`@<hub admin>`, never the hub admin assistant),
the pull request link, one line on why it is red, check status (green, pending, or failing, and
draft or ready), and the exact ask (`approve and merge`). You have no chat account. `main` posts
it. One mention per pull request.

When the human who merges is Casey (or any operator using `gh` on their laptop), do not only
describe the merge. In that same notice, give **copy-pasteable `gh`** for his console. Prefer
one **paste-safe** multi-step `gh` shell block he can re-run until every PR is `MERGED` or
auto-merge is queued.

### Prefer one re-runnable multi-step block

Default to **one fenced `bash` block** covering the ordered PRs he needs to land. He pastes
the whole block repeatedly until every PR is `MERGED` or auto-merge is queued.

Hard rules for the script text you put in chat (paste-safe):

1. **Plain bash only** inside the fence: no nested markdown fences, no smart quotes, no
   unescaped `$(...)` in surrounding prose that Mattermost can mangle into a zsh parse error.
2. Start with `set +e` so an already-merged or still-pending PR does not abort the rest.
3. **Dependency order** (example: allowlist before feature flip; domain auth before go-live).
4. For each PR, in order:
   - optional: `gh pr checks <n> --repo <org>/<repo>`
   - if head can be behind base: `gh pr update-branch <n> --repo <org>/<repo>` (fallback:
     `gh api -X PUT repos/<org>/<repo>/pulls/<n>/update-branch`)
   - if still draft and human wants merge: `gh pr ready <n> --repo <org>/<repo>`
   - `gh pr merge <n> --repo <org>/<repo> --squash --delete-branch --auto`
5. End with status dumps:
   `gh pr view <n> --repo <org>/<repo> --json state,mergeStateStatus,statusCheckRollup,autoMergeRequest`
6. Single one-liners only when he explicitly asks for one command at a time.

### Template (fill real numbers/repos; keep this shape)

```bash
set +e
echo "=== <label pr A> ==="
gh pr checks <A> --repo <org>/<repoA>
gh pr update-branch <A> --repo <org>/<repoA>
gh pr merge <A> --repo <org>/<repoA> --squash --delete-branch --auto

echo "=== <label pr B> ==="
gh pr checks <B> --repo <org>/<repoB>
gh pr update-branch <B> --repo <org>/<repoB>
gh pr merge <B> --repo <org>/<repoB> --squash --delete-branch --auto

echo "=== final state ==="
gh pr view <A> --repo <org>/<repoA> --json state,mergeStateStatus,statusCheckRollup,autoMergeRequest
gh pr view <B> --repo <org>/<repoB> --json state,mergeStateStatus,statusCheckRollup,autoMergeRequest
echo DONE
```

### How to read failures

| Symptom | Meaning | Next |
|---|---|---|
| `N of N required status checks are expected` | CI not finished | `--auto` queues merge; re-paste block |
| `head branch is not up to date` | Needs update-branch | include `gh pr update-branch` then re-merge |
| still draft | Not ready | `gh pr ready` then merge |
| already merged | Harmless with `set +e` | ignore; status dump shows MERGED |

Always include absolute PR URLs in the same chat message (`github-link-hygiene` +
`mattermost-comms` link rules).

## Fan-out

Independent tickets run as independent runners (cap concurrency); partition work so briefs
neither overlap nor leave gaps (`multi-agent-orchestration`). One PR per brief.

## Failure handling

| Symptom | Action |
|---|---|
| Runner failed before push | Read the record log excerpt; fix the brief (usually missing context); resubmit once |
| PR checks red | New brief on the same branch with the failing check output; never "fix" by disabling the check |
| Repository not allowlisted | Human: the runner allowlist is hub policy |

## Never

- Post `/pull/new/` stubs or claim a PR without the record.
- Include secret values in briefs, commits or PR text.
- Ask a runner to change IAM, Terraform state, admission policies or delegation bounds; those
  PRs are drafted only with a human named as reviewer in the brief.
- Merge yourself; human merge only.
- Hand Casey a multi-line script that Mattermost will break (nested fences, smart quotes,
  chat-mangled `)` / `$()`). Not paste-safe.
