# 2026-09-21 — Hub personas: read-only repository access and planning PRs

Casey: "My preference is to work in Mattermost instead of this cloud code environment." Stage-1
planning work (ADR-006) needed two capabilities the hub personas lacked: reading arbitrary files of
the organisation's repositories (they had memory, the product wiki and the documentation files of the
fleet repos through `GET /api/docs`) and handing a planning document over as a pull request (runner
PRs were limited to `wiki/**` writes in the docs repo).

## What is live

| Piece | Where | What |
|---|---|---|
| Control API `GET /api/repos`, `/api/repos/{repo}/tree`, `/file`, `/search`, `/pulls` | `services/control-api/src/repos.js`, `redact.js`, `sources.js` | Allowlisted repositories (`REPOS_ALLOWLIST`, fleet `hub/values.yaml` `controlApi.repos`), directory listing of every file type, one text file at a time (256 KiB cap, binary refused, gitleaks-style secret patterns replaced by `[redacted:<rule>]`), GitHub code search scoped to the repository, pull requests with titles and bodies. Scope `repos:read` on every role (`tenants:read` accepted for tokens minted earlier). Audit `repo.read` per call (op, path, ref, query, counts; never the text). |
| Planning-PR class | `RUNNER_REPO_POLICIES` (`principals`, `draft`, `requireSources`), fleet `hub/values.yaml` `runners.repoPolicies` | Hub personas may brief runners against the platform repo with `write` ops under `docs/plan/**`, `docs/prd/**`, `docs/status/**` only; the PR opens as a draft (runner flag plus a GraphQL conversion by the API, audit `runner.pr-drafted`); the body must cite sources (`owner/repo#N`, `ADR-00N`, `docs/status/*.md`, `owner/repo:path`); the reviewer persona reviews on the routine `docs/**` path with the PR body and the cited sources in its prompt; a human marks the PR ready and merges. The hub token is not bound by the hub-agent policy. |
| Templates | `docs/templates/plan-template.md`, `docs/templates/prd-template.md` | Plan and PRD skeletons with the P0 preliminary research phase and the dev/run cost estimate sections of the spoke project workflow PRD (D4, D5). |
| Hub pack 0.1.4 | `agent-packs` `hub/` | Plugin `control-api` gains `repo_list`, `repo_tree`, `repo_read`, `repo_search`, `repo_pulls` (thin wrappers over the routes above with the persona's own token); skill `plan-document` (research with the repo tools, memory and the wiki; write from the template; open the draft PR through the runner with per-section sources; report the PR link in chat); MEMORY seeds for Carlos and Gabriela name the tools and the planning path. |

Documentation: Fleet Operations Guide sections 4 and 5; ADR-006 (2) Stage 1 and (4); the Control API
README and `openapi.yaml`.

## How to use it from hub chat

Mention Carlos (`@carlos-admin`) in the hub channel: "Draft a plan to <change>; cover <scope>; open it as a
draft PR." He reads the repositories through the tools, writes the plan from the template, briefs one
runner, and answers with the PR link. Gabriela's review appears on the PR; a human marks it ready and
merges (or asks for changes in the PR, which Carlos folds into a new brief).

## Verification

The live check is recorded in the follow-up status note that reports the first draft PR opened this
way (Carlos's plan for the site module, `docs/plan/site-module-plan-hub.md`) and Gabriela's verdict.

## What remains

- `repos:read` is on the role table; the six persona tokens minted on 2026-09-21 still carry their
  original scopes and are admitted through `tenants:read`. A re-mint (hub token, `POST /api/tokens`)
  makes the grant explicit; optional.
- Code search is GitHub's (rate-limited to ten searches a minute per installation); a persona that
  searches often should read directories instead.
- The redaction rules are patterns: a long identifier in a values file can be blanked (the answer says
  how many and by which rule); a secret in an unusual shape is not caught. The allowlisted repositories
  run gitleaks in CI, which remains the control.
