# Status: site module P1/P2 on the canary and Tenant A (2026-09-22)

`docs/plan/site-module-plan.md` P1 (module MVP on canary) and P2 (Tenant A first tenant) built in one pass on
the `modules/docs` skeleton. Runbook: `docs/runbooks/site-module.md`. Hostnames per plan v0.2 (#167):
`www.<slug>.axle.example.com` (prod), `site-dev.<slug>.axle.example.com` (dev).

## Delivered

| Piece | Version | Result |
|---|---|---|
| `services/site-builder` (Node 24, Astro 7.3.3 kit derived from `agent-first-site-platform`) | `site-builder@sha256:6dd56c86…` (Cloud Build `a32a7975`, cosign `axle/cosign`) | blog index/pagination/tags/authors, `/rss.xml`, sitemap, per-target `SITE_URL`/`NOINDEX`, redirects, newsletter email render (HTML + text files, no send), brand palette; prod builds from the release snapshot named by `website/release.json`, placeholder before the first publish. First image (`7d1acb65`) failed the first real build (read-only image modes copied into the work dir; Vite/Astro caches under the read-only `node_modules`): fixed in #198, smoke now builds the shipped sample on a read-only root |
| `modules/site` chart | `module-site 0.0.0-dev.20260922024122` (#187, #197, #198;) | two targets from the tenant **docs bucket** `website/` prefix (no Terraform); build hooks + `*/15` CronJobs; verify hook with the per-target SEO contract; identity stopgap (existing bound KSA) until (needs-apply) is applied; hand-off/gate objects render only while `site.dev.enabled` (#197) |
| Control API `site-publish` | `control-api@sha256:3cbb79f6…` (Cloud Build `8c27afb9`), pinned in | human-only kind (any agent approval -> `needs-human`); human approval creates tag `site-v<date>-<sha8>` on the content repo, audits `site.published`, `applied`. 100/100 tests. **Not live yet** (hub sync, below) |
| Content | `canary-content#7/#10`, `tenant-a-content#2/#3` | `site/` template (home, about, one post, one issue, one author, redirects) + CI lane (`main` -> `website/src/main/`, `site-v*` tag -> `website/src/release/<tag>/` + `website/release.json`) |
| Fleet | #224, #225, #227, #230, #231 | realm client `site` (canary, tenant-a), runner + review paths `site/**`, tenant-a content repo for runners, opt-ins, Pulse `serviceUrls.site` |

## Live (verified from the internet, 2026-09-22 02:50Z)

| URL | Result |
|---|---|
| `https://www.canary.axle.example.com/` | 200, release `site-v20260922-2cefdf8c`; `<meta name="robots" content="index, follow">`, canonical `https://www.canary.axle.example.com/`, `robots.txt` `Allow: /` + `Sitemap: …/sitemap-index.xml`, 9 sitemap URLs all on the prod host, `/rss.xml` valid, HSTS `max-age=31536000`, CSP, no `X-Robots-Tag`; `/blog/`, `/blog/hello-canary/`, `/blog/tag/site-module/`, `/blog/author/canary-team/`, `/newsletter/issue-0001/`, `/about/`, `/rss/` (redirect page) 200; `/email/…` and unknown paths 404. Verify hook: 14/14 PASS |
| `https://www.tenant-a.axle.example.com/` | 200 placeholder ("nothing published yet"), noindex, HSTS; verify hook green (placeholder accepted) |
| `http://www.<slug>…` | 301 to HTTPS (platform route) |
| `https://site-dev.<slug>.axle.example.com/` | 404 at the edge: dev target **off** (`site.dev.enabled: false`) until the realm client exists (below) |
| `gs://example-project-b-canary-docs/website/email/issue-0001.{html,txt}` | rendered newsletter issue |

## Drills

- **Release mechanics (canary):** tag `site-v20260922-2cefdf8c` pushed by hand as a stand-in for the Control API step ->
  tag workflow published `website/src/release/<tag>/` (7 objects) + `website/release.json` -> `site-build-prod` built 20 files
  from the snapshot -> verify hook green on the SEO contract. **The human gate itself (Control API `site-publish` -> human
  approver -> tag) is not exercised yet:** the live Control API still runs the old image (`5254d76b`) and answers 400 for the
  kind; the new image pin waits on the hub sync. Tenant A stays on the placeholder until that drill runs.
- **Agent workflow (canary):** tenant-token runner brief on `site/pages/about.mdx` -> runner PR `canary-content#11`
  (placeholder body; reviewer `request_changes`, closed) and `#12` (proper edit) -> reviewer `approve` through
  `/api/tenants/canary/reviews/<id>/decision` -> merged at 02:53:31Z -> CI published `website/src/main/` (`.source.json`
  sha `330afef8`) at 02:54:41Z. The dev rebuild follows once the dev target is on. Note: the live Control API accepted
  `site/**` before the `RUNNER_TENANT_PATHS` change; the fleet change (#224) makes the allowance explicit.

## Blocked on one operator action (casey-actions)

The `hub` Application has held a sync operation `Running` since 2026-09-21T23:09:53Z (all hooks `Succeeded`, nothing
unhealthy). Until it is terminated, nothing from reaches the cluster: realm client `site` (dev gate),
`RUNNER_TENANT_PATHS`/`REVIEW_TENANT_AUTO_MERGE` `site/**`, tenant-a runner repo, and the Control API image with
`site-publish`. The classifier denied the termination from this seat. After it:
1. hub syncs (realm bootstrap creates client `site`; Control API rolls to `3cbb79f6`);
2. fleet PR: `site.dev.enabled: true` on canary and tenant-a -> dev targets up behind the gate;
3. Tenant A drill: `site-publish` request as the tenant, human approval (hub token approver record as the stand-in) ->
   `site-v*` tag -> `www.tenant-a.axle.example.com` serves the release; then the `tenanta.com` DNS hand-over (plan 3.8).

Needs-apply: (`tenant_module_names += site`). Follow-ups: plan 3.1 `site` bucket purpose, custom domains
(3.8), nginx 301 map, CDN policy, newsletter send (P7), Planka card mention as the approval record, `mcp-site`.
