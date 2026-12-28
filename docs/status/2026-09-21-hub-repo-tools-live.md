# 2026-09-21 — Hub repository tools and planning PRs: live

Follow-up to `docs/status/2026-09-21-hub-repo-tools.md` : the pieces are pinned, rolled out and
exercised once end to end from the hub agent.

## What went live

| Piece | Pin | Where |
|---|---|---|
| axle-hub chart | `0.0.0-dev.20260921225924` (axle `329c989`) | earlier change |
| Control API image | `dev-329c989` @ `sha256:5254d76b5162933d1dc96e5a3477e21c5f78e350599f51b7b6e70be3039f38a0` (Cloud Build a5fd1f16, cosign-signed) | fleet `hub/values.yaml` `controlApi.image` |
| Runner image | `dev-329c989` @ `sha256:1c8417d253e8be2899c468f475001d2e26ac572b89b8f5d46471a5a4638155b5` (Cloud Build 91a1dd67; honours `claim.draft`) | fleet `hub/values.yaml` `runners.image` |
| Hub pack | `0.1.4` @ `sha256:6c0b0055518be379ecf3c409e11a4f6ba0902ce7eeda755fbb4823541f8d9aa0` (agent-packs #20, Cloud Build e114e51d): tools `repo_list/repo_tree/repo_read/repo_search/repo_pulls`, skill `plan-document` | fleet `hub/agents-values.yaml` |
| Repo allowlist | org `brightwire-ai`: axle, your-org-fleet, agent-packs, axle-docs, agent-first-site-platform, your-org-website, `ghost-theme-*`, pulse, `pulse-docs-*`, gcp-admin-docs, infra-config (no tenant content repos) | fleet `controlApi.repos` |
| Planning-PR policy | `brightwire-ai/axle`: `write` under `docs/plan/**`, `docs/prd/**`, `docs/status/**`; `principals: [hub-agent]`, `draft: true`, `requireSources: true` | fleet `runners.repoPolicies` |

## Verification

- With Carlos's token: `GET /api/repos` (21 repositories), `GET /api/repos/agent-first-site-platform/tree`
  (18 entries), `.../file?path=README.md` (200, `redactions: 0`, `redactedRules: {}`), `.../search?q=newsletter`
  (6), `GET /api/repos/axle/pulls?state=open` (4); one `repo.read` audit event per call on the hub tenant with
  op, path, ref, query and counts only.
- One real turn in the hub gateway (`openclaw agent --agent main`): Carlos ran 20 `repo.read` calls (trees,
  searches, the template, the existing site-module plan, ADR-006, the site platform's `package.json` and content
  config), briefed one runner, and answered with the link only. Result: (draft), one file
  `docs/plan/site-module-plan-hub.md`, seven sources cited per section in the body. The runner opened it as a
  draft directly (no `runner.pr-drafted` conversion was needed). Gabriela (`governance`, review `4c4361a4`)
  approved: routine `docs/**`, no secrets, well-structured. Not merged: a human marks it ready.

## Finding: the main session's context

The first attempt read the repositories, then produced the plan **in chat** instead of a PR: the persistent
`agent:main:main` session already estimated ~318k prompt tokens against a 200k effective context
(`route=compact_only`), and after a 56 KB `repo_read` the transport logged `insufficient_output_budget`
(output budget 1), so the post-tool turn had no final answer and the tool-less finalisation pass wrote the
plan as text. A second turn with the same brief succeeded. Follow-up (separate): compact or rotate the hub
main session on a schedule, and have `repo_read` prefer directory-first reads of large documents; until then a
planning request that reads several large files may need to be re-sent once.

## How to use it

In the hub channel: `@carlos-admin Draft a plan to <change>; cover <scope>; write it to docs/plan/<topic>-plan.md
and open it as a draft PR.` Carlos answers with the PR link; Gabriela's review is on the PR; a human marks it
ready and merges. `@carlos-admin what does brightwire-ai/<repo>:<path> say about <topic>?` reads a file.
