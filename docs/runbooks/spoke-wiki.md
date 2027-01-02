# Runbook: the spoke wiki (per-tenant, kept current by the spoke's own personas)

Every Axle spoke, internal or customer, keeps a **spoke wiki**: an organized, functional overview of
the state of that company (strategy, go-to-market, customers, marketing, product and delivery,
operations, people, tools), written by the spoke's personas for the spoke's people and personas,
and kept true daily. It is the tenant's counterpart of the hub's product wiki (Fleet Operations
Guide section 13) and shares its mechanisms: coding runners, the reviewer flow, the one auto-merge,
the content repo publish workflow, the Docs module and the RAG index.

| Piece | Lives in | Owner |
|---|---|---|
| Template and style guide | `axle/docs/templates/spoke-wiki/` (`README.md` + 10 pages + `_category_.json`) | platform |
| The wiki itself | `brightwire-ai/<slug>-content` -> `wiki/**` (private repo) | the tenant |
| Upkeep skill | `agent-packs/spoke-base/skills/wiki-upkeep` (every spoke, 0.1.3) + plugin `control-api` | platform |
| Who does it | fleet `spokes/<slug>/values.yaml` `wiki.{enabled,repo,scribe,reviewer}` -> `ENVIRONMENT.md` `Wiki:` line | the tenant decides personas; fleet PR |
| Allowed target | fleet `hub/values.yaml` `runners.tenantContentRepos.<slug>` -> Control API `RUNNER_TENANT_REPOS` | hub (`hub/**`, human reviewer) |
| Transport | sidecar loopback proxy `http://127.0.0.1:9090/control-api/...` (tenant token stays in the sidecar) | chart `sidecar.controlProxy` |
| Review + merge | Control API tenant-scoped `reviews` routes; approve on `wiki/**` -> squash merge after CI | Control API |
| Distribution | content repo `publish` workflow -> `gs://<project>-<slug>-docs/documents/wiki/` -> Docs site (15 min rebuild) + RAG indexer (daily 08:00 UTC) + Pulse **Wiki** page (read on request, needs `pulse.config.docsBucket`) | content repo CI |
| Schedule | `wiki-upkeep` cron on the spoke gateway, 12:00 UTC, agent turn as the scribe | created once per spoke (section 6) |

## 1. Wiki structure

`docs/templates/spoke-wiki/README.md` is the style guide (state not history; functional and
organized; no transcripts; no secrets or PII beyond business contacts already in the CRM; business
facts only; sources per page; uncertainty marked; private lanes never sources; one PR a day, whole
pages). Pages, in sidebar order:

`index.md` Overview & priorities · `go-to-market.md` Go-to-market & sales · `customers.md`
Customers & pipeline · `marketing.md` Marketing & brand · `product.md` Product & delivery · `projects.md` Projects & workflow (plan C51: waiting on a human, active projects, the Friday process line, from the Pulse `projects` dataset) ·
`operations.md` Operations & finance · `people.md` People & decisions · `tools.md` Tools we use
(functional, the spoke's own modules) · `what-changed.md` What changed (dated, newest first, 90 days).

Every page carries Docusaurus front matter (`title`, `sidebar_position`) and ends with `Sources`.
Wiki pages should stay Markdown or MDX content without code. The docs builder parses each `.mdx`
file and, in the default `audit` policy (`builder.mdxPolicy`), logs imports, exports, expressions
and JSX with file and line while still building. Set `builder.mdxPolicy: require` to fail that
build; the previous site keeps serving.
`_category_.json` makes `wiki/` one sidebar section on the Docs site. Seed a new tenant's pages from
what exists and cite it: the personas' `MEMORY.md` and relabelled legacy notes (business facts only),
Threads team/channel names and purposes (never content), Boards project names, CRM counts.

## 2. Sources the scribe uses (and does not)

| Source | How | Notes |
|---|---|---|
| Own daily notes, `MEMORY.md` | workspace files | always |
| Other personas' `memory/<date>.md`, `MEMORY.md` | workspace read where the gateway allows it; otherwise `sessions_send` "what changed since yesterday" (five lines) | private-lane personas (coaching, personal advisory) are never sources |
| Threads activity | `memory_search` over yesterday's sessions (`sources: [memory, sessions]`) | channel names and decisions, never conversation text. The tenant Mattermost is not an MCP server on the governed gateway and no admin token is exposed to the gateway; that is deliberate |
| Boards | `planka/*` MCP tools (read) | projects, boards, cards moved (names and states) |
| CRM | `twenty/*` / `crm/*` MCP tools (read) | objects created or moved, counts by stage |
| The wiki as published | `rag_search`, `rag_list_documents` (`wiki/` document names) | the current page text the scribe rewrites |

No Threads or Chat posts; the PR, the review and the audit trail are the record.

## 3. Review, merge and publish, per tenant

1. Scribe (`wiki.scribe`, the spoke's `main` seat) runs the spoke-base `wiki-upkeep` skill: gathers,
   decides which pages changed, rewrites them whole, and makes one card. BRIEF starts with the pull
   request title, then `Source:` lines and one line per page naming what changes and its sources.
   SCOPE names the content repo and owns the exact wiki pages; VERIFY has prose checks; BUDGET sets
   the run budget. The scribe dispatches
   `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}`. The plugin sends the
   call to the sidecar's loopback proxy with an `x-axle-persona` header; the sidecar adds the tenant
   token and forwards only `/api/tenants/<slug>/{runners,reviews,requests}`.
2. Control API (tenant token): the repo must be the tenant's own content repo
   (`RUNNER_TENANT_REPOS`, fleet `runners.tenantContentRepos`), and the card's OWNS must sit inside
   the entry's `paths` (`wiki/**`); otherwise 403 before a Job exists. The runner is recorded on
   the tenant slug with requester `tenant:<slug>/<persona>`; the Job clones the content repo with a
   repo-scoped GitHub App token (the `your-org-agent` App is installed on every `*-content` repo)
   and opens the PR as `your-org-agent[bot]`.
3. Review record: `routine: true` when every changed file is under `wiki/**`. **The hub reviewer
   (Gabriela) never auto-reviews a tenant runner**: tenant wikis are tenant content. The tenant's
   `wiki.reviewer` persona reads `GET /api/tenants/<slug>/reviews/<id>/diff`
   and posts `POST .../decision {event, body}`; the decision is posted on GitHub by the reviewer App
   when it is installed on the repo, else by the fleet App as a comment-review (`postedAs: comment`).
   By default Control API permits only the tenant's `reviewer` seat (`REVIEW_TENANT_REVIEWER_PERSONAS`)
   to `approve`. When a spoke sets `wiki.reviewer` to another persona, declare the same persona as
   `wikiReviewer` on the tenant's wiki repository entry in hub `runners.tenantContentRepos` (or
   `spokes/<slug>/hub-registration.yaml` `contentRepos`): Control API then permits that persona to
   `approve` strictly on `wiki/**`-only PRs in that repository while still enforcing no self-approval,
   independent model family checks, and locking non-wiki paths and other repositories to `reviewer`.
4. `approve` on a routine tenant review -> the Control API waits for the head commit's checks
   (content CI: gitleaks, schema validation, structure) and squash-merges (`review.merged`, tenant
   audit stream). Anything else leaves the PR open for a human (`review.merge-skipped`).
5. Merge to `main` runs the content repo's `publish` workflow: `wiki/**` -> `gs://<project>-<slug>-docs/documents/wiki/`
   (`--delete-unmatched-destination-objects` under that prefix only; the `docs/` sync excludes `wiki/`).
   The Docs module rebuilds within 15 minutes (`documents/` -> private site, SSO); the RAG indexer
   embeds the pages at 08:00 UTC (or a forced run: `kubectl -n spoke-<slug> create job --from=cronjob/rag-indexer rag-indexer-manual-<ts>`).
6. Verify from the spoke: a persona asked "what is our go-to-market strategy?" answers from the wiki
   with a `wiki/go-to-market.md` citation (`rag_search`), and the Docs site shows the page.

## 4. Privacy

A spoke wiki never leaves its tenant: private repository per tenant (`brightwire-ai/<slug>-content`),
per-tenant docs bucket, per-tenant RAG database, per-tenant Docs site behind the tenant realm. The
Control API scopes every wiki route to the token's own slug; the sidecar proxy refuses any other
tenant's path; the runner's GitHub token is scoped to that one repository; hub personas hold no
route to a tenant wiki (`GET /api/docs` serves platform repos only) and the hub reviewer is not
invoked for tenant runners. The product wiki (hub) is published to the internal tenant only
(`tenant-migration.md`, "Product wiki and customer spokes").

## 5. Provisioning defaults and what the customer decides

`tools/migrate/provision-spoke.sh` writes `wiki: {enabled: true, repo: <org>/<slug>-content, scribe: main, reviewer: main}`
into `spokes/<slug>/values.yaml` and lists the wiki steps in `provision-<slug>.md`. The customer
decides, at provisioning or at cutover:

- **scribe** and **reviewer**: two different personas (the admin seat is the natural scribe; a
  product, leadership or operations persona the natural reviewer). A persona holding both roles
  reviews nothing.
- which personas are **private lanes** (never sources), and any topic that must stay out of the wiki.
- who among the humans reads the PRs (the Docs site is the reading surface; GitHub is optional).

Platform steps per tenant (coordinator seat): `wiki/` in the content repo from the template (seeded,
sources cited), the `publish wiki` workflow step, `runners.tenantContentRepos.<slug>` in
`hub/values.yaml`, `pack.plugins` including `control-api` in the spoke values, and the cron (6). The
roster's canary spoke runs it too (the `canary` spoke ran it until the consolidation,
`docs/plan/canary-consolidation-plan.md`). Tenant A is the feature testbed for skill and Control API
changes (ADR-017); the roster canary on the GCP hub is the spoke ADR-017 names.

## 6. The cron (pack-declared since spoke-base 0.4.30)

The job is declared in the spoke-base pack (agent-packs #205, 2026-10-08) and tenant packs inherit it;
nobody creates it by hand any more:

| Field | Value |
|---|---|
| declarationKey | `axle.spoke.wiki-upkeep` |
| agent / schedule | `main`, `0 12 * * *` UTC, isolated session, lightContext, no delivery |
| timeout | 1200 s (spoke runs took 30-600 s, 2026-10-02..10-08) |
| model | none in the declaration: the applier uses the spoke's `pack.crons.defaultModel` (`litellm/default`) |

- **Inheritance:** `packs/tools/compose-pack.sh` carries base crons into tenant packs, keyed by declarationKey
  (`inherit.crons`, default all; a tenant's own entry with the same key wins). A pack that must not run it sets
  `inherit.crons: none` (tenant-d, tenant-c, and the hub, which declares `axle.hub.wiki-upkeep`).
- **Wiki off:** the message tells `main` to read `ENVIRONMENT.md` first; when the `Wiki:` line says off it stops
  with no reply, so a spoke can switch the wiki off in fleet values without a pack change.
- **Scribe on another seat:** the declaration names `main`; when `wiki.scribe` is another persona, `main` hands
  the run to it (`sessions_spawn` or `sessions_send`).
- **Applier behaviour:** a pin of a pack that declares the job converges the gateway's job with the same key in
  place. A declared job that OpenClaw has disabled, including an auto-disable after failures, is enabled again
  (`openclaw cron enable <id>`). `cron edit` does not change that bit, and `openclaw cron list` without `--all`
  hides disabled jobs; the applier lists with `--all`. A job under another key (e.g. a tenant-specific
  `axle.<slug>.wiki.upkeep`) is not touched; remove it with `openclaw cron remove <id>` so the wiki does not run
  twice. Spoke values keep `crons.prune: false` because pruning would also delete other undeclared `axle.*` jobs.
- **Reviewer:** no pack cron. Brightwire runs an extra `axle.brightwire.wiki.review` job on `pedro-product` at
  12:30 UTC (`--message "Review today's wiki PR (wiki-upkeep reviewer procedure)."`); elsewhere the scribe's PR is
  reviewed on the reviewer's next turn.

`openclaw cron run <id>` enqueues a test run (asynchronous: follow it with `openclaw cron runs <id>`, the runner
Jobs in the hub `runners` namespace and the content repo PRs). Hand-made job creation (`openclaw cron add ...
--declaration-key axle.spoke.wiki-upkeep ... --no-deliver`) is only a stopgap for a spoke whose pack predates
spoke-base 0.4.30; without `--no-deliver` an isolated cron fails closed on delivery.

## 6a. Reading the wiki

Pulse shows the published wiki in **Other -> Wiki** : it reads `documents/wiki/*.md` from the tenant
docs bucket (`pulse.config.docsBucket`), renders sanitized markdown behind the Pulse sign-in, and lists
`index.md` first. The Docs site (where the Docs module runs) and `rag_search` still serve the same pages.

## 7. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `control_api_request` answers `status: 0`, "neither AXLE_CONTROL_PROXY_URL nor AXLE_CONTROL_API_URL is set" | spoke chart older than the proxy or `sidecar.controlProxy.enabled: false` | pin the chart; check `gateway-env` for `AXLE_CONTROL_PROXY_URL` |
| 403 "path is not this tenant's runners/reviews/requests tree" | the path names another tenant or a hub route | the skill only uses `/api/tenants/<slug>/...` |
| 403 "repo ... is not this tenant's content repository" | `runners.tenantContentRepos.<slug>` missing in `hub/values.yaml` | fleet PR (`hub/**`) |
| 400 `dispatch carries only a card` | the request sent inline runner fields | put those fields on the card and dispatch only `card` or `cardId` |
| 403 `card OWNS ... outside the runner path policy` | the card owns a path outside the tenant entry's `wiki/**` policy | own only the wiki pages this run changes |
| Runner `failed` "no changes produced" | the rewritten pages equal the current ones | nothing to do; the scribe should have skipped the PR |
| Review `postedAs: comment` | the reviewer App is not installed on the content repo | install `axle-reviewer` on the repo (human) or accept comment-reviews; the merge does not depend on it |
| `review.merge-skipped` "checks failed" | content CI red (gitleaks hit, structure) | read the PR checks; the scribe fixes the page tomorrow; never bypass |
| Page not on the Docs site after 20 min | publish run failed or the docs build CronJob suspended | `gh run list --repo brightwire-ai/<slug>-content`; `kubectl -n spoke-<slug> get cronjob docs-build` |
| `rag_search` finds no `wiki/` document | indexer has not run since the publish | force the indexer Job (section 3.5) |
| Cron run ends `error: <last tool error>` (e.g. `Ls failed`), no runner, no PR | the scribe explored (filesystem, non-existent routes `/boards`, `/crm/*` -> 403) and stopped before step 5; the run status takes the last tool error | make the cron message name the steps and the three routes: "Run the wiki-upkeep skill as the scribe for the last 24 hours: read the pages with rag_search (they are not on the filesystem), gather, rewrite, then exactly one control_api_request POST /api/tenants/<slug>/runners; the only routes are /runners, /reviews, /requests." A one-off `openclaw agent --agent <scribe> --message ...` with the brief spelled out recovers the day |
| `ENVIRONMENT.md` says the wiki is `off` | `wiki.enabled: false` in the spoke values | fleet PR |

## 8. Per-tenant state (2026-10-08)

| Spoke | Wiki job | Pack | Pulse Wiki page |
|---|---|---|---|
| tenant-a | `bd0466a9` pack-declared | tenants/tenant-a 0.3.6 | live (pulse dev-2c298ca) |
| brightwire | `56500e53` pack-declared; plus `wiki-review` `f01dee82` (pedro-product, 12:30) | tenants/example 0.1.43 | live |
| tenant-b | `05ecf4fa` pack-declared | tenants/tenant-b 0.1.11 | pending (Pulse held for the model-sign-in rollout) |
| tenant-e | `dfc5bc49` pack-declared | tenants/tenant-e 0.1.12 | pending (same) |
| tenant-f | `5e21825f` pack-declared | tenants/tenant-f 0.1.14 | pending (same) |
| tenant-d | none (`inherit.crons: none`; wiki edited by people, by decision) | unchanged | live (empty state until pages are published) |
| tenant-c | none (`inherit.crons: none`; wiki off since the overhaul) | unchanged | live (empty state) |

The table below is the original 2026-09-22 provisioning record (canary has since been decommissioned).

### Provisioning record (2026-09-22)

| Spoke | Wiki repo (`wiki/` seeded) | Scribe / reviewer | Fleet values PR | Cron `wiki-upkeep` (12:00 UTC) | Pack on spoke-base 0.1.3 | First upkeep cycle |
|---|---|---|---|---|---|---|
| brightwire | `your-org-content` (#2, 2026-09-21) | `main` (Antonio) / `pedro-product` (Pedro) | earlier change | yes (56500e53) | tenant-example 0.1.2 | your-org-content #3 approved by Pedro, auto-merged, indexed (2026-09-21) |
| canary | `canary-content` (#6) | `main` / `main` (human merge) | earlier change | yes | spoke-base 0.1.3 | pending (key budget) |
| tenant-a | `tenant-a-content` (#1) | `main` (Antonio-Admin) / `proto-ops-1720` (Proto Ops) | earlier change | yes (bd0466a9) | **pending**: agent-packs tenants/tenant-a 0.1.1 | blocked on the pack |
| tenant-c | `tenant-c-content` (#1) | `main` (Antonio-Admin) / `registry-gm` (Isabella) | earlier change | yes (6724ae21) | **pending**: tenants/tenant-c 0.1.1 | blocked on the pack |
| tenant-f | `tenant-f-content` (#1) | `main` (Andreas-Admin) / `lex-counsel` (Lex) | earlier change | yes (5e21825f) | **pending**: tenants/tenant-f 0.1.1 | blocked on the pack |
| tenant-b | `tenant-b-content` (#1, lighter set) | `main` / `main` (one persona; human merge) | earlier change | yes (05ecf4fa) | **pending**: tenants/tenant-b 0.1.1 | blocked on the pack |
| tenant-d | `tenant-d-content` (#1) | `main` (Antonio-Admin) / `elena-chief` (Elena) | earlier change | yes (8d98d99d) | **pending**: tenants/tenant-d 0.1.1 | blocked on the pack |
| tenant-e | `tenant-e-content` (#1, household edition) | `main` (Antonio-Admin) / `hector-finance` (Hector) | earlier change | yes (dfc5bc49) | **pending**: tenants/tenant-e 0.1.1 | blocked on the pack |

Seeded wikis are published (`documents/wiki/`, 11 objects per tenant) and indexed (forced `rag-indexer` runs,
2026-09-22); `rag_search` from each gateway returns `wiki/` pages for "what is our go-to-market strategy?" every tenant returns `wiki/go-to-market.md` in the top three (scores 0.52-0.56) and for "which personas work on this spoke?" `wiki/people.md` (0.61-0.67); `wiki/README.md` and `wiki/_category_.json` rank alongside them, so a later publish step may exclude those two from the index.

**What the six customer packs still need** (one agent-packs PR, then one Cloud Build per pack, then a fleet pin PR per
spoke; the coordinator seat's edits to `agent-packs/tenants/*` were denied by the operator-seat policy on 2026-09-22, so
this is a human or a differently-scoped seat): in `tenants/<slug>/pack.yaml` bump `version: 0.1.1`, add
`- control_api_request` to the `tools.allow` list of the scribe and of the reviewer persona named above (as
agent-packs #19 did for Brightwire's `main` and `pedro-product`); for tenant-a the reviewer `proto-ops-1720` has
`byTier.write: ask`, which would hold the review decision for a human, so either set `write: allow` for that persona or
pick another reviewer. Build: `gcloud builds submit --project example-project-b --config cloudbuild.yaml
--service-account projects/example-project-b/serviceAccounts/cloud-build@example-project-b.iam.gserviceaccount.com
--substitutions=_PACK=tenants/<slug>,_IMAGE=packs/tenants/<slug>,_TAG=0.1.1,_REVISION=$(git rev-parse HEAD),_KMS_KEY=gcpkms://projects/example-project-b/locations/us-central1/keyRings/axle/cryptoKeys/cosign/cryptoKeyVersions/1 .`
(the pack composes the current spoke-base 0.1.3, so it gains the `wiki-upkeep` skill, the `control-api` plugin and the
`ENVIRONMENT.md` Wiki line). Then in `spokes/<slug>/values.yaml`: `pack.version: 0.1.1`, `pack.image: <digest>`,
`pack.plugins: [litellm-end-user, outbound-identity-guard, deployment-profile, control-api]` (as `spokes/example`).
After the sync: `ENVIRONMENT.md` shows the `Wiki:` line, and the cron's first run (or a one-off `openclaw agent --agent
main --message "<the cron message>"`) produces the runner PR; the reviewer persona's next turn decides it.
