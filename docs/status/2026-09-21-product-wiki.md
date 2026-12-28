# Status: product wiki with automatic upkeep (2026-09-21)

Casey's ask: no digest post to hub chat; instead a thoughtful, automatically maintained internal wiki
that is the functional source of truth for the product, usable for blogs, learning-hub pages,
diagrams, product development and sales, and readable by the Brightwire spoke agents (the platform is
the product). Design: ADR-006 (6, amended), Fleet Operations Guide section 13, runbook
`docs/runbooks/hub-agents.md` 3, style guide `axle-docs` `wiki/README.md`.

## What shipped

| Item | Where | State |
|---|---|---|
| Product wiki, first full set (README + 19 pages: overview, hub-and-spokes, personas-and-packs, pulse, modules + boards/crm/threads/chat/docs/books/rag, hub-agents-and-governance, security-and-data-boundaries, cost-management, memory, migration-and-onboarding, whats-new, product-wiki) written from the 2026-09-20/21 sources; `publish.yml` workflow (validate on PR: front matter, required sections, no hostnames or secret patterns; on `main`: `index.md` rendered, `wiki/**` synced to `documents/product-wiki/`) | `your-org/axle-docs` #1, #2 (front matter quoted for the Docs site; validator hardened) | merged |
| Control API: `DOCS_EXTRA_REPOS` (+ `GET /api/docs/list`), `RUNNER_REPO_POLICIES`, repo-scoped `REVIEW_ROUTINE_PATHS`, reviewer prompt with the PR body and cited sources (wiki PR without sources -> `request_changes`), `REVIEW_AUTO_MERGE` (wait for check runs, squash with the fleet App, `review.merged` / `review.merge-skipped`); chart `axle-hub` values `controlApi.docs.extraRepos`, `runners.repoPolicies`, `controlApi.reviewer.autoMerge`; this note, guide section 13, ADR-006 amendment, runbook additions |; image `control-api@sha256:6aa6563a…` (Cloud Build 5f01ea64, 80 tests, cosign-signed); chart `axle-hub 0.0.0-dev.20260921193007` | merged |
| Hub pack 0.1.3: skill `daily-digest` -> `wiki-upkeep` (fixture, pack.yaml, MEMORY seeds) | agent-packs #18; `packs/hub@sha256:b0838191…` (Cloud Build 2f2cd4fa) | merged |
| Fleet: `hub/values.yaml` (Control API image, `runners.allowedRepos += your-org/axle-docs`, `runners.repoPolicies`, `controlApi.docs.extraRepos`, `controlApi.reviewer.routinePaths += your-org/axle-docs:wiki/**`, `controlApi.reviewer.autoMerge`), `versions.yaml`/bootstrap chart pin, `hub/agents-values.yaml` pack 0.1.3 |; #201 enables the gateway RAG tools on the Brightwire spoke (`gateway.memory.rag.enabled`, the personas had no `rag` MCP server) | merged |
| Interim distribution: `sync product wiki` job in the Brightwire content repo workflow (checks out `axle-docs` with a read-only deploy key from an Actions secret, rsyncs `wiki/` to `documents/product-wiki/`); skipped with a notice until the secret exists | your-org-content #1 | merged |
| Cron on the hub gateway: `hub-daily-digest` removed, `hub-wiki-upkeep` added (`0 13 * * *` UTC, agent `main`, isolated, light context, 900 s, `--best-effort-deliver`: the first run did its work but was recorded `error` because an isolated cron's default `announce -> last` delivery has no chat route) | hub gateway (`openclaw cron`) | done |
| First automatic wiki PRs (live test, window 13:54Z..19:55Z): Carlos (`openclaw cron run`) -> runner `d284535d` -> `axle-docs` #3 "5 pages from 12 merged changes" (pulse, crm, product-wiki, hub-agents-and-governance, whats-new; 12 functional PRs named per page, 13 pins/CI/limits ignored, 5 pages deferred) -> Gabriela `request_changes` (whats-new listed deferred items) -> Carlos re-briefed runner `a167bee1` -> #4 -> `request_changes` (crm.md: one unsourced sentence, one source unresolved by the reviewer prompt's cap of eight, fixed in an earlier change) -> Carlos re-briefed runner `ee04f627` ("corrected v3": crm.md wording restored to the Pulse menu, sources kept) -> #5 -> Gabriela `approve` 20:05:25Z (`axle-reviewer[bot] APPROVED`) -> `review.merged` 20:06:02Z (squash `57dfa4bb`, 3 checks green, merged by the fleet App; the only merge the Control API makes) -> hand-synced to the Brightwire documents store 20:19Z, `docs-build-wiki3` and `rag-indexer-wiki3` green (17 documents re-indexed); #3 and #4 closed as superseded by the coordinator seat | `axle-docs` #3, #4, #5 | #5 merged |

## How upkeep decides and writes

Daily at 13:00 UTC Carlos runs `wiki-upkeep`: `GET /api/digest` for the window, `GET /api/docs/list`
and `GET /api/docs` for the current wiki pages, then a judgment call per merged change: functional
(new or changed capability, module, policy, product behaviour) -> the affected pages are rewritten in
full in the style guide, "Changed on" kept newest first, a dated `whats-new.md` entry added;
non-functional (refactor, pin, CI, tests, image rebuild) -> ignored. One runner PR against the docs
repo with `write` ops on `wiki/**` only (the repo policy refuses anything else), the body listing
the source PRs/ADRs per page. Gabriela reviews with the diff, the body and the cited sources in her
prompt; on approve the Control API waits for CI and squash-merges (the only merge it makes);
`publish.yml` syncs the wiki to the Brightwire documents store. The digest post to hub chat is gone
from the daily flow; `POST /api/digest/post` remains for ad-hoc use.

## Distribution and verification

- Publish path: `axle-docs` `publish.yml` -> `documents/product-wiki/` in the Brightwire docs bucket
  (and the hub docs bucket once it exists) via the content-publisher WIF pattern. The binding for
  `axle-docs` is not applied yet (needs-apply; the run on `main` failed at
  `iam.serviceAccounts.getAccessToken`), so the first publication (21 objects: 19 pages, README,
  generated `index.md`) was synced by hand by the coordinator seat from the merged `main` at 19:27Z
  and again at 19:31Z after #2 (an operator action, recorded here, not a persona's).
- Docs module: the first in-cluster build failed (`gray-matter` YAML: an unquoted `summary` with `: `),
  fixed by axle-docs #2; the rebuild (`docs-build-wiki2`) rendered 22 documents / 124 files into
  `site/product-wiki/*.html`. RAG: `rag-indexer-wiki2` indexed the 22 objects (CronJob otherwise daily).
- RAG check from the Brightwire spoke, "what is Axle's cost management?" (search against the tenant
  rag-api from inside `spoke-example`, top_k 5): `product-wiki/cost-management.md` 0.68,
  `product-wiki/index.md` 0.65, `product-wiki/product-wiki.md` 0.63, `overview.md` 0.61,
  `hub-agents-and-governance.md` 0.60. An agent turn on the Brightwire gateway answered "the RAG
  module is not enabled for this spoke": the gateway had no `rag` MCP server (`openclaw mcp status`:
  mempalace, mempalace-legacy), fixed by an earlier change; agent-turn result after #201 rolled (20:03Z): `status ok`, the persona called `rag_search` and answered "Axle manages costs by routing every model call through a central LLM proxy where each tenant is assigned a virtual key with a monthly budget, rate limits, and model allowlists ... soft alerts at 80% usage and hard stops ... as detailed in the document `product-wiki/cost-management.md`."

## Needs-apply / Casey items

- ** (needs-apply, open):** identities `content_publisher_extra_repositories = ["axle-docs"]`
  (Workload Identity principal for the docs repo; today only `<slug>-content` repos) and the hub docs
  bucket (`<project>-hub-docs`, CMEK `hub-docs`, `content-publisher@` objectAdmin, `hub-gateway@`
  read; guide appendix B item 1). A human applies with the live tfvars.
- Brightwire content repo: a read-only deploy key for `axle-docs` stored as the Actions secret the
  `sync product wiki` job expects (the GitHub App cannot set repository secrets). Removable once the
  WIF binding is applied.
- Branch protection on `axle-docs`: none exists. Proposal: required status check `validate`, 0
  required approvals (the reviewer's approval is advisory until the App identity counts), no admin
  bypass needed for the App merge; keep the auto-merge honouring whatever protection is set.
- Later: narrow the `your-org-agent` App (`administration: write` is not needed), then require one
  approving review on routine paths.

## Findings from the live run (2026-09-21)

- The reviewer loop works as designed and is strict: two `request_changes` on the first day, both
  justified (a `whats-new.md` entry for a page not rewritten; a `crm.md` sentence with no source).
- `DIGEST_REPOS` defaults to `RUNNER_ALLOWED_REPOS`, so adding the docs repo there made the docs
  proxy serve it unrestricted and the digest list its own wiki PRs: (explicit
  `DOCS_EXTRA_REPOS` globs win; digest default excludes those repos).
- The wiki reviewer prompt resolved only eight cited PRs; a five-page PR cites eleven:
  (`SOURCES_RESOLVE_CAP` 24).
- An isolated cron with the default delivery records `error` when no chat route exists although the
  turn succeeded: `--best-effort-deliver` on `hub-wiki-upkeep` (guide section 13 updated).
- The first in-cluster Docs build of the wiki failed on unquoted YAML front matter; axle-docs #2
  quotes `title`/`summary` and the validator enforces it (plus MDX-unsafe text).
- The Brightwire gateway had no `rag` MCP server although the module was enabled:.

## Not done / next

- A corrected runner PR supersedes the earlier one but the earlier PR stays open (a runner has no close op;
  the Control API could close the superseded PR when a later runner carries the same `ticket`).
- `openclaw cron run --wait` times out on the client after ten minutes while the turn continues; use `cron runs` /
  the Control API records to follow a manual run.

- Wiki distribution to customer spokes (off by design; a per-tenant enable is a fleet value to design).
- Pack-declared crons (the `hub-wiki-upkeep` job is still created by hand on the gateway).
- The reviewer checks sources by title and changed files; a deeper check (quoting the source text)
  waits on the hub RAG corpus (guide appendix B).
- Per-spoke wiki upkeep stays deferred until the migration is complete (`agent-memory.md` 9.5).
