# Runbook: the site module (tenant public website)

`modules/site` is the Astro + MDX replacement for Ghost (`docs/plan/site-module-plan.md`, P1/P2 as built
on 2026-09-22). Skeleton: `modules/docs` (bucket -> in-cluster build Job -> read-only nginx, oauth2-proxy gate
only when `sso.enabled: true`, rebuild when the publish marker changes, 15-minute full check as a backstop,
verify hook). Two targets per tenant, one human gate between them.

## 1. Shape as built

```
<slug>-content (GitHub)                 tenant docs bucket <project>-<slug>-docs          spoke-<slug> namespace
  site/                                   website/src/main/ ...   CI on main (+ site-preview)  Job module-site-build-dev  (Sync wave -1) + Deployment site-build-dev (marker every 30s)
    site.yaml  redirects.yaml             website/src/release/<tag>/ ...  CI on tag site-v*   Job module-site-build-prod (Sync wave -1) + Deployment site-build-prod (marker every 30s)
    pages/*.mdx  blog/*.mdx               website/release.json = {tag, sha, publishedAt}      Deployment site-dev  = sync + nginx (oauth2-proxy, realm client-<slug>, client `site`, only when sso.enabled)
    newsletter/*.mdx  authors/*.yaml      website/dev/  website/prod/  (+ .manifest.json)     Deployment site-prod = sync + nginx
    media/**                              website/email/<issue>.html|.txt (rendered, not sent) HTTPRoutes site-dev.<slug>.<domain>, www.<slug>.<domain>
```

| Piece | Where | Notes |
|---|---|---|
| Builder image | `services/site-builder` (`us-central1-docker.pkg.dev/<project>/axle-images/site-builder@sha256:...`, cosign `axle/cosign`) | Node 24, Astro 7.3.3 kit derived from `your-org/agent-first-site-platform`; collections `pages`, `blog`, `newsletter`, `authors`; blog index, pagination, tags, authors, `/rss.xml`; sitemap; `robots.txt` per target; email render of newsletter issues (HTML + text files only); redirects from `redirects.yaml` (Astro static redirects + `_redirects.json`); brand palette from `brand/brand.json`. README in the directory has the content contract |
| Chart | `modules/site/chart` (`module-site`) | values follow the axle-spoke contract; `site.bucket` (tenant docs bucket), `site.prefix: website/`, `site.dev.*`, `site.prod.*`, `serviceAccount.*`, `sso.clientId: site`, cookie secret `tenant--<slug>--SITE_OAUTH2_COOKIE_SECRET` |
| Bucket | the tenant **docs** bucket, prefix family `website/` | no new bucket for the MVP (no Terraform): `content-publisher@` and the tenant GSA already hold the rights. `documents/` and `site/` stay the docs module's. A dedicated `site` bucket purpose (plan 3.1) is a later needs-apply |
| Identity | `ServiceAccount/module-site` once Terraform `tenant_module_names` includes `site` (needs-apply PR: `terraform.example.tfvars`; Casey mirrors it into the gitignored `terraform.tfvars` and applies; the plan must show only `google_service_account_iam_member` additions `tenant-<slug>/module-site` per tenant) | stopgap in the fleet: `serviceAccount.create=false`, `serviceAccount.name=<bound KSA>` (`module-docs` where the docs module runs, else `pulse`) |
| Gate | oauth2-proxy on realm `client-<slug>`, client `site`, redirect `https://site-dev.<slug>.<domain>/oauth2/callback` | optional: rendered by the module only when `sso.enabled: true` (default false, dev public and noindex). When used: declared in fleet `hub/values.yaml` `tenantRealms`; the hub realm bootstrap hands the secret off as `tenant--<slug>--keycloak-client-site` |
| Promotion | Control API request kind `site-publish` | never delegated to hub agents; a human approver record creates tag `site-v<sha8>-<request-hash12>` on the content repo; CI publishes the snapshot and the marker; prod rebuilds (section 4) |
| Pulse preview (WR03) | `site.preview.frameAncestors`, `site.preview.probeOrigins`, `oauth2Proxy.whitelistDomains` (fleet: spoke `modules.yaml` site entry, the `https://<slug>-pulse.<domain>` origin / host) | dev only: CSP `frame-ancestors 'self' <origins>` replaces `X-Frame-Options SAMEORIGIN`; `/.manifest.json` answers credentialed CORS for the listed origins only (preflight skips the gate on that path); `whitelist_domains` lets `/oauth2/start?rd=https://<pulse>/website` return to Pulse. Entries must be https origins without path (hosts for `whitelistDomains`); wildcards fail the render. prod keeps `DENY`, never CORS |
| Agent path | tenant-scoped runners on `site/**` (`RUNNER_TENANT_PATHS`), tenant reviewer approve -> auto-merge (`REVIEW_TENANT_AUTO_MERGE` paths) | fleet `hub/values.yaml` `runners.tenantContentRepos`, `runners.tenantPaths`, `controlApi.reviewer.tenantAutoMerge.paths` |

Targets:

| Target | Hostname | Source | Indexing | Serving |
|---|---|---|---|---|
| dev | `site-dev.<slug>.<domain>` (tenant wildcard certificate) | `website/src/main/` (push to `main`; optional preview push to `site-preview/<slug>`, last push wins) | `NOINDEX=on`: robots meta `noindex, nofollow`, `X-Robots-Tag` header, `robots.txt Disallow: /`, a dev bar on standard content pages (the default landing has no chrome), `/email/<issue>/` previews | public and noindex by default: nginx straight behind the edge; oauth2-proxy (tenant SSO) only when `sso.enabled: true`; personas reach `site-dev-nginx.spoke-<slug>.svc:8080` in-namespace |
| prod | `www.<slug>.<domain>` | `website/src/release/<tag>/` named by `website/release.json` | `NOINDEX=off`, canonical and sitemap on `SITE_URL`, HSTS `max-age=31536000` (no `includeSubDomains`), CSP | nginx behind the edge; the noindex landscape “coming soon” placeholder until the first publish |

## 2. Enable on a spoke (by request)

An enabled `site` entry also installs the Website specialist through the spoke sidecar. Pin a spoke chart and
sidecar with module provisioning support, a Control API with `module-specialists/site`, and a composed tenant
pack containing `website-module` and `runtime-specialists/templates/website`. After reporting its mounted pack
catalog, the sidecar submits the shipped instructions. The Control API independently checks the fleet's enabled
module and the reported instructions digest, derives skills and connected document access from the template,
and applies the normal specialist entitlement checks. No extra tools, channel binding or Planka identity are
requested by this path. Missing templates are reported as blocked in sidecar `/status` `websiteModule`.

Provisioning is retryable and insert-only. An existing active or pending website specialist is reused without
changing its spec, name or proposal; a retired default id requires an explicit lifecycle decision. Disabling the
module stops automatic provisioning and does not retire an existing seat. Production publishing remains a
separate human approval. Create or reuse the spoke's Website board with the board-conventions workflow below.

A spoke asks for its website with one Control API request; nothing on this path needs a hub human except the
merges named below (plan WR17; `services/control-api/src/siteprovision.js`).

```
POST /api/tenants/<slug>/requests
{"kind": "module-optin", "summary": "Website for <tenant>", "payload": {"module": "site", "title": "<tenant name>", "idToken": "<the signed-in user's tenant-realm ID token>"}}
```

**Who asks.** The request needs a verified tenant human, who becomes the first site publisher: the signed-in user's
ID token from realm `client-<slug>` (audience `pulse`, signed in within 10 minutes; verified against the realm keys,
then dropped, never stored or logged), or a tenant-realm operator token. A spoke or agent token alone is refused
(422, with the reason). `title`/`description` go into `site/site.yaml`; `cardUrl` is optional.

**What it refuses.** 409 when `spokes/<slug>/modules.yaml` already lists `site`; 422 when the fleet files lack what the
edit needs (no realm entry, no edge address, list-form `tenantContentRepos` without `site/**`); `payload.domains`
answers 422 `domains: phase 2` (custom domains: section 8). The hub agent may approve it alone only when `site` is in
fleet `policies/delegation.yaml` `delegation.module-optin.modules`; otherwise it goes `needs-human` and a hub
admin approves it with an approver record.

**What the approval does** (recorded on `request.application`, mode `site-provision`; each step idempotent):

1. Cookie secret `tenant--<slug>--SITE_OAUTH2_COOKIE_SECRET` through the allowlisted provision path: 32 random bytes,
   URL-safe base64 (`encoding: base64url`, the alphabet oauth2-proxy decodes), created once; an existing secret is a
   no-op. The value never leaves Secret Manager.
2. One fleet PR on `request/<slug>/<id>`: the `spokes/<slug>/modules.yaml` site entry (docs bucket, dashboards brand
   bucket, the Pulse origin under `preview` and `oauth2Proxy.whitelistDomains`, the stopgap `serviceAccount`
   `module-docs` where the docs module runs, else `pulse`, the edge CIDR and module-tools digest copied from the spoke's
   other modules), and in `hub/values.yaml` the realm client `site` (redirect `https://site-dev.<slug>.<domain>/oauth2/callback`),
   `runners.tenantContentRepos.<slug>: <org>/<slug>-content` when absent, `runners.allowedRepos` plus a
   `runners.repoPolicies` entry copied from `runners.hubPolicyDefaults` (draft, workflow paths, principals
   `human`, `hub-agent`, and `hub`; tenant paths unchanged), and `controlApi.sitePublish.<slug>` with the
   requester as first publisher (`identity`, `keycloakSub`) and the `pulse` block
   `{issuer: https://auth.<domain>/realms/client-<slug>, clientId: pulse, maxAuthAgeMinutes: 10}`. Existing entries
   are kept, not duplicated.
3. A tenant runner brief (edit task, `site/**` only, review on) seeding `site/site.yaml` and `site/redirects.yaml` from
   [`docs/templates/site`](../templates/site/README.md) with the tenant title; no homepage (the builder serves the
   “coming soon” landing). Skipped when `site/site.yaml` exists.
4. A content-repo PR with the section 3 standard: `.github/workflows/publish.yml` (push to `main` and
   `site-preview/<slug>`, `site-v*` tags, the embedded site check, main-only guards, dev publish from `main` and the
   preview branch, release publish on `site-v*`) and `.github/CODEOWNERS` (owner `@clean-casey` unless a real team is passed).
   Committed through the GitHub App (site provision still uses the App token; a runner token gains `workflows: write` only when the binding policy names a workflow glob). The Control API merges
   it itself when its checks are green and the changed files are still the set it generated; an edited or failing PR
   goes `needs-human`. Skipped when the workflow already publishes the site (existing spokes: section 3c, not a second opt-in).
5. The request poll follows the fleet PR, the seed PR and the CI PR, then Argo `spoke-<slug>-site` (Synced, Healthy, last
   operation including the PostSync verify hook Succeeded) and marks the request `applied` with the URLs in the note:
   dev `https://site-dev.<slug>.<domain>/` (200 noindex by default; 302 to Keycloak only when `sso.enabled: true`), prod `https://www.<slug>.<domain>/` (noindex placeholder),
   Pulse `https://<slug>-pulse.<domain>/website`. A closed fleet PR rejects the request; a failed seed runner, a closed
   PR or no verification 90 minutes after the fleet merge moves it to `needs-human` with the reason.

Merges: the fleet PR touches `hub/values.yaml` (a `hub/**` path) and follows the fleet merge rules; the seed PR merges
through the tenant reviewer when `tenantAutoMerge.paths` covers `site/site.yaml` (WR14 widens it to `site/**`).

Optional afterwards: Pulse `serviceUrls.site: https://www.<slug>.<domain>`; prod embeds (`site.prod.csp.extraSources`:
`{form-action: [https://formsubmit.co], script-src: [https://app.cal.com], frame-src: [https://app.cal.com]}`, widenable
`form-action`, `img-src`, `font-src`, `style-src`, `script-src`, `connect-src`, `frame-src`, https origins only; dev
sends no CSP, so an embed that works on dev can still fail on prod).

### Website enable acceptance checklist (WEB-U9)

After the module is healthy, complete the website workflow setup (website PRD B1–B5, D10).
Reuse existing resources; enabling the module does not authorize a production publish.

- [ ] On the person's ask, in the **spoke's** Planka, find or create one standing `Website` board under the department
  that owns the site, else `Cross-department`. Its lists, in order, are `Requested`, `In dev`,
  `Ready for review`, `Approved`, `Promoted`, `Blocked`. Record the board URL in the ownership overlay.
- [ ] Check the tenant's website-module ownership overlay in agent-packs: name the website seat,
  the front seat and the Website board. Main routes preview edits straight to the website seat;
  main or engineering calls `site-promote`, and engineering files publish or rollback requests
  without approving them.
  Preserve existing pack persona ids (EC uses `marketing`, Brightwire uses `sophia-marketing`);
  do not create a duplicate runtime seat when the pack already supplies one.
- [ ] On the person's explicit ask, main creates or reconciles the runtime seat using the pinned,
  versioned `spoke-base/skills/runtime-specialists/templates/website/` in agent-packs (#332),
  through `runtime-specialists` 1.2.0 or later. Record the pack/template version used; read
  `template.json`, `AGENTS.md`, `SOUL.md` (sent inside instructions) and the memory seed rather
  than reconstructing the fields from prose. Fill id, name and `requestedBy`, derive connected
  document sources, and run the skill's gap check before creating. Extra tools and a channel
  remain approval proposals; report pending approval rather than saying the seat is ready.
- [ ] Verify the live seat against that template: skills, connected document tools, spawn rights,
  memory and routing; confirm `site_preview_push` and site-review are usable and check one
  authorized SharePoint, Drive or RAG read where connected. Check board access and card moves;
  report missing write access as a gap. A channel rollout also requires the security ordering
  and acceptance checks in the [website plan](../plan/website-module-and-website-specialist-plan.md).

This checklist does not enable `actorPassthrough`. It stays default off until the separately
approved P10/#1267 + agent-packs #333 rollout satisfies source read guards, audit and canary
conditions. See [runtime-specialists document access](../plan/runtime-specialists-plan.md#document-access-reconciliation-website-prd-d11).

### 2a. Manual fallback

Only when the request path is unavailable: the cookie secret with
`openssl rand -base64 32 | tr '+/' '-_' | tr -d '\n' | gcloud secrets create tenant--<slug>--SITE_OAUTH2_COOKIE_SECRET --replication-policy=automatic --data-file=- --labels=axle-managed-by=bootstrap,axle-tenant=<slug>,axle-module=site`
(never echo it; a plain base64 value fails oauth2-proxy with `cookie_secret must be 16, 24, or 32 bytes`); then the
same fleet entries as step 2 by hand, the seed of step 3 and the CI steps of section 3 in the content repo, and the
Argo check of step 5.

## 3. Content repo contract (`<slug>-content/site/`)

See `services/site-builder/README.md` for the frontmatter tables. A new website opt-in writes two files. The bytes are `services/control-api/templates/content-repo/`; [`docs/templates/content-repo/README.md`](../templates/content-repo/README.md) is the checklist. Auth (Workload Identity provider and `content-publisher` service account) stays the values already in that repo's `publish.yml`. They are not copied from Brightwire.

- `.github/workflows/publish.yml` triggers: `pull_request`, and `push` to `main` and `site-preview/<slug>`, plus tags `site-v*`. The heavy publish job runs on a push to `main` or a `site-v*` tag and still waits on gitleaks and the npm schema. A push to `site-preview/<slug>` runs the `publish-preview` job only: the embedded site check and the dev publish, with no `needs` on those jobs. Brand, dashboards, kiosk, docs and wiki run only on `main`.
- The site step is the Brightwire check, embedded (the content structure check refuses `.sh` outside `kiosk/`, so the script is not a file in the content repo). `site/site.yaml` is required when `site/` exists. Frontmatter is required on the files from Brightwire's loop, `git ls-files 'site/pages/*.md*' 'site/blog/*.md*' 'site/newsletter/*.md*'` (on current git that pathspec matches nested files under those directories). No package manifest, lockfile, `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs` or `.cjs` under `site/`. `.astro` only under `site/pages/` or `site/components/`. A `site/pages` `.astro` other than `blog/index.astro` is refused when it matches `blog`, `newsletter`, `email`, `rss.xml` or `[param]`; `index.astro`, `404.astro` and other pages are allowed. `.css` only under `site/components/` or `site/media/`. If any `.astro` is committed, CODEOWNERS must match `^/site/pages/[^ ]*astro` and `^/site/components/`. A file under `site/media/` over 5 MB fails. A top-level `site/components/<KitName>.astro` (`Button`, `Section`, `PostList`, `Prose`, `Hero`, `FeatureGrid`) also fails, because the builder would replace the platform component; put tenant components under `site/components/<name>/`.
- `.github/CODEOWNERS` owner defaults to `@clean-casey`. Pass `@org/team` only when that team already exists; a line that names a missing team is ignored and nobody is required. Paths: `/site/pages/**/*.astro`, `/site/components/`, `/site/site.yaml`, `/site/redirects.yaml`, `/.github/`. Never self-approve. Never merge while checks are red. Owning `site.yaml` does not block auto-merge unless code-owner reviews are required.
- `publish site (dev source)` on the heavy job runs on `main`. The same rsync, `.source.json` `{sha, ref, publishedAt}`, and `.published` run on `site-preview/<slug>` in `publish-preview`. Both write `gs://<docs bucket>/website/src/main` (last push wins). The `.published` object is the last write. A merge to `main` replaces whatever the preview branch last published. A site-publish needs a commit on `main`, so the build you hand to a publisher is a `main` commit.
- `publish site release` runs only on a `site-v*` tag: rsync to `website/src/release/<tag>`, write that directory's `.source.json`, write `website/release.json` `{tag, sha, publishedAt}`, then `website/release.published` with `{sha, ref, publishedAt}`. `release.published` is the last write. Production still needs a `site-publish` request, which creates the tag.
- Azure hub (`AXLE_CLOUD_PROVIDER=azure`, plan unit A3): the same two steps are generated with the az CLI. `DOCS_BUCKET` in the workflow's `env` must be the tenant docs container as an object URL, `az://<account>/<slug>-docs`; the opt-in fills it from the hub's `SITE_BUCKET_TEMPLATE` when it still holds a bare bucket name and refuses (422) when it cannot. The publish job gains `azure/login` (pinned by commit sha) after its checkout, reading the repository variables `AZURE_CONTENT_PUBLISHER_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` (GitHub OIDC -> federated credential on the Terraform `content-publisher` identity, Storage Blob Data Contributor on that container; no secret). The opt-in writes those variables when the hub knows them (`cloud.azure.clientIds.contentPublisher`, `cloud.azure.subscriptionId`; the GitHub App needs "Variables: write") and records in the request which ones a human still has to set. `publish` and `publish-preview` route through `${{ vars.AZURE_PUBLISH_RUNNER || 'ubuntu-latest' }}` so Azure installations whose storage stays `defaultAction: Deny` can run publish jobs on an isolated VNet-attached runner ([azure-publish-runner.md](azure-publish-runner.md)) while keeping `secrets` and `validate` on `ubuntu-latest`; setting `cloud.azure.publishRunner` causes opt-in to write `AZURE_PUBLISH_RUNNER` too. Dev: `az storage blob sync --auth-mode login ... --destination website/src/main --delete-destination true`, then `.source.json` and `.published` with `az storage blob upload`; release: sync to `website/src/release/<tag>` without deletes, then `.source.json`, `release.json`, `release.published`. The other steps of the content repo's workflow (brand, dashboards, docs, wiki) are the repo's own; `docs/templates/hub-content/.github/workflows/publish.yml` shows the az form behind `vars.AXLE_CLOUD_PROVIDER`. The gcp output is unchanged.

The spoke builder does not list the source tree to decide that a publish happened. It stats that one `.published` object's GCS generation (`site.build.watchSeconds`, default 30) with the module service account it already uses. rsync deletes `website/src/main/.published` while a dev upload is in progress, and the object returns only after the upload, so a missing marker does not start a build. The generation has to stay the same for `site.build.debounceSeconds` (default 10) before a build starts, so a burst of publishes is one build. The watch process runs one build at a time; the Sync hook takes the same bucket lock (`website/.build-lock-dev` or `website/.build-lock-prod`, outside the served tree) so the two do not publish over each other.

Every `site.build.fullCheckSeconds` (default 900, the old CronJob interval) the same process does a full source check even if the marker did not change. That is what publishes a scheduled post, and what keeps working for a content repo that has not started writing `.published`. `site.build.watchSeconds: 0` turns the watch off and restores CronJobs `site-build-dev` / `site-build-prod` at `site.build.schedule` (`*/15 * * * *`). Spokes that set none of these keep the watch; the full check stays 15 minutes.

After the build writes `.manifest.json`, the sync sidecar swaps the served tree within `site.refreshSeconds` (default 60). A dev preview is therefore at most one watch interval, plus the debounce, plus the Astro build, plus one refresh. With a build of about a minute that is about one to two minutes. Lower `site.refreshSeconds` if the remaining lag is the sidecar. `kubectl -n spoke-<slug> logs deploy/site-build-dev` shows the watch; `site.build.watchSeconds: 0` still uses `kubectl logs job/...` on the CronJob.

Roll the chart and the `site-builder` image together. `Deployment/site-build-*` uses `restartPolicy: Always`. An image that does not understand `SITE_WATCH_SECONDS` runs one build and exits, and the kubelet starts another immediately. Rebuild `services/site-builder`, pin `builder.image` in `modules/site/chart/values.yaml` (and `module.yaml` `spec.images`), publish `module-site`, then pin that chart in the fleet. Until a content repo writes `.published`, its spoke stays on the 15-minute full check even after the image and chart land. `node tools/site/apply-content-standard.mjs` adds the marker lines to a standard site step (tenant-d). Brightwire's hand-edited workflow needs the two writes from section 3 added by hand. Each watch pod keeps the builder requests (500m CPU, 1Gi memory) because the Astro build runs in that container.

`site.yaml` and `redirects.yaml` are validated in the build Job (`services/site-builder/build.js`, before `astro build`: schema, `/` paths, https-only external URLs, redirect codes, duplicates and loops). Do not add a content-CI step that curls `build.js` from the private axle repository. That fetch fails, and a failing step blocks the Control API from merging the generated CI PR. In the build Job a config failure keeps the served tree, writes `checks.config.errors` and `failed {at, sourceHash, reason}` on the existing manifest, and skips that same source until it changes. Each problem is `site/<file> <path>: <reason>`.

Reviewed `.astro` overrides (plan 3.2): `site/pages/**/*.astro` and `site/components/` when CODEOWNERS still has `/site/pages/**/*.astro` and `/site/components/`. Builder rules are in `services/site-builder/README.md`. Without those lines the site step rejects every `.astro`.

Page chrome is frontmatter on a pages-collection entry, validated by the kit schema. `chrome: false` hides the kit header, footer, title band and dev bar on that page. `chrome: {header, footer, title, devbar}` hides only the keys set to `false`; a key left out stays visible. `hero` is an object (`eyebrow`, `title`, `subtitle`, CTAs). `hero: false` fails the build; the message names `chrome.title: false` or `chrome: false`. Do not hide the kit with CSS.

### Spoke agent rules

Overrides go through the content repo, not a fork of the kit. Add `.astro` pages and `site/components/<name>/` only when `.github/CODEOWNERS` still has `/site/pages/**/*.astro` and `/site/components/`. The site step in `publish.yml` and the builder refuse package manifests, `.ts`/`.js`/`.tsx`/`.jsx`, dynamic `[param]` routes, and a component that would replace a kit file.

Read the current file before a composition edit. The runner ops `write`, `replace`, `append-line` and `fetch` do not return source, and `GET /api/repos/:repo/file` is a hub route the spoke proxy does not forward. The spoke reads its own content repository through the sidecar, GET only:

```
GET http://127.0.0.1:9090/control-api/api/tenants/<slug>/source?path=site/pages/index.astro
```

The response is `{repo, ref: "main", sha, path, blob, size, encoding, redactions, redactedRules, content}`. `sha` is the commit on `main` that `content` was read from. `content` is the file text. Default allowlist: `site/**` and `.github/CODEOWNERS` (so `site/pages/how-we-work.astro`, `site/pages/consultation.astro` and `.github/CODEOWNERS` are the same call with a different `path`). A fleet `sourcePaths` list on the content repo replaces that default; it cannot name `**` or `.github/**`. Another tenant, another repository, a ref other than `main`, a secret-shaped path and a binary are refused. POST is refused. When `redactions` is greater than zero, do not write that response back: the hidden text is not in `content`. The read does not push, merge, or publish. The change is still one reviewed runner brief. Cite `sha` in the PR body. No fleet change is required for the default allowlist. A spoke whose `sidecar.controlProxy.resources` list is pinned in fleet values gets `source` from the sidecar image anyway (the image appends it). Roll the Control API image so the route exists, then the spoke sidecar image so the proxy forwards it.

Dev site edits commit straight to `site-preview/<slug>` (`pullRequest: false`, and only on that branch of that tenant's content repo). The spoke tool `site_preview_push` posts that narrow cardless exception to `POST /api/tenants/<slug>/runners`:

```json
{
  "pullRequest": false, "branch": "site-preview/example",
  "title": "site: update home hero copy", "reason": "preview site copy edit on dev branch",
  "task": {"kind": "edit", "ops": [{"op": "write", "path": "site/pages/index.mdx", "content": "---\ntitle: Home\n---\n\nWelcome to Example.\n"}]}
}
```

Requirements for `site_preview_push`: no `card`, `cardId`, `pull`, or `task.draft: true`; `pullRequest` must be `false`, `branch` exactly `"site-preview/<slug>"`, `base` omitted or `"main"`, `repo` omitted or the tenant's primary content repo, `title` (3–120 chars), `reason` (3–500 chars), optional commit-note `body` (<= 8 KiB `MAX_BODY`; card-dispatched `BRIEF` sections are separately capped at 7,500 UTF-8 bytes), optional `review: false`, optional `owns` (1–20 normalized globs strictly under `site/`), and `task.kind` `"edit"` with 1–20 `task.ops` (<= 64 KiB total text content, every op path strictly under `site/`). It is the only cardless tenant dispatch, and is refused on `POST /api/runners` and `POST /api/hub/runners`. A wiki card, a promote, and `POST /api/runners` always require a card reference only (`{"cardId": "123456"}` where `cardId` is 1–32 decimal digits as a string, or `{"card": "https://boards.example.com/cards/123456"}`). Besides `write`, `replace`, `append-line` and `fetch`, that push takes `{op: "delete", path: "site/..."}`. It removes one existing file from `site-preview/<slug>`. A missing path or a folder fails the run. The tenant policy's `write` op authorizes it, so a fleet policy does not need a new op. A card brief, a hub brief, a pull-request brief, or a path outside `site/` refuses `delete`. The spoke tool's op list in agent-packs (`spoke-base/plugins/control-api`) has to add `delete` before an agent can send it. Before a runner exists, the Control API checks the pushed files against the site builder's copy rules (`services/control-api/src/site-push-check.js`). A file under `site/components/` other than `.astro` or `.css`, or a file under `site/pages/` the builder does not copy, is refused. So is an `.astro` or `.css` import (relative, or `@kit/components/...`) of a file the builder does not copy, of `site/media/` (use the `/media/...` URL), of a path outside `site/`, or without an extension. The 400 names each problem the way Vite would (`Could not resolve "./review-set.json" from "site/components/home/Nav.astro"`), and nothing is committed. The check does not run Astro, so other compile errors still show up after the build as `dev.status` `failed`.

A card-only tenant dispatch (`POST /api/tenants/<slug>/runners` with `{"cardId": "123456"}` or `{"card": "https://boards.example.com/cards/123456"}` only) applies preview delivery automatically (`pullRequest: false`, `review: false`, branch `site-preview/<slug>`) when `SCOPE` has no `pr:`, the card's owns stay under `site/` or the card text names a `site/` path (or `site-preview/<slug>`), the repo is the tenant's primary content repo, and `publish.yml` has a `publish-preview` job. `SCOPE` `promote: true`, `pullRequest: true`, or `pr:` keeps the pull request, and an explicit `SCOPE` `pullRequest: false` that fails those preconditions is refused with HTTP 400 (never a silent pull request). A heading inside BRIEF (`## GOAL`, `## OWNS`) does not end the section. Follow-ups commit on that same branch. Do not open a pull request per tweak, and do not restart from `main` when a review or a screenshot is wrong. After the push, GET site-review and wait until `dev.manifest.source.sha` is the pushed sha and `failed` is absent. That read is the manifest, not the audit timestamp. Open a pull request into `main` only when a person asks to promote. The sanctioned promote is `POST /api/tenants/<slug>/site-promote` with `{"sha": "<40-character commit on site-preview/<slug>>"}`, through the sidecar loopback proxy (`http://127.0.0.1:9090/control-api/...`) with `control_api_request`. It needs no card. The Control API refuses a sha that is not on the preview branch or is already on `main`. Otherwise it creates `site-promote/<slug>-<sha10>` at exactly that commit, so later preview commits are excluded, and opens one non-draft pull request into `main`. It stops there: it never merges and files no `site-publish`. The normal checks, CODEOWNERS and an independent review decide the merge, and the publish stays the spoke admin's decision on a sha on `main`. A second call returns the same pull request. A preview that diverged from `main` still gets the pull request, and its body says so. A runtime specialist persona is refused (main or engineering promotes). Through the proxy, only that `{sha}` body is accepted. The body-less promote-current-dev form (exact dev sha, merge on green checks plus review, then a needs-human `site-publish`) stays a Pulse and hub path. File `site-publish` only for a sha on `main`, and leave the approve step to the spoke admin or the hub admin. Preview and `main` publish into the same GCS prefix `website/src/main/`. While a card is in progress, the preview branch should be the only writer. A merge to `main` replaces dev with `main`.

A failed build keeps the last good tree, so the live site can look unchanged while the new commit never rendered. Read the reason with the spoke's own tenant, GET only, through the sidecar loopback proxy (the gateway does not hold the Control API token):

```
GET http://127.0.0.1:9090/control-api/api/tenants/<slug>/site-review
GET http://127.0.0.1:9090/control-api/api/tenants/<slug>/site-review/inventory
GET http://127.0.0.1:9090/control-api/api/tenants/<slug>/site-review/history
GET http://127.0.0.1:9090/control-api/api/tenants/<slug>/site-review/compare
```

POST to `site-review` is refused. Another tenant's slug is refused. A same-tenant persona reads one dev or prod raster the same way, GET only:

```
GET http://127.0.0.1:9090/control-api/api/tenants/<slug>/site-render?env=dev&path=/&width=1280
```

`quinton-quality` and the other personas of this tenant use that call (widths such as 1280 and 390, paths such as `/`, `/ai-roadmap/`, `/the-two-layers/`, `/infrastructure-or-adoption/`). The response carries `image.base64`. POST is refused. Another tenant's slug is refused. The Control API route already admits the tenant token; a 403 whose body lists `runners/reviews/requests/...` and omits `site-render` is the sidecar allowlist. The sidecar image appends `site-render` when a pinned `controlProxy.resources` list omits it. The raster is not a content write and does not publish.

site-review returns `dev.status`: `built`, `failed`, or `none`. When the last dev build attempt failed, `dev.status` is `failed`, `dev.manifest.failed` is `{status, at, sourceHash, sha, ref, reason, errorTail}`, and `warnings` names the attempted and the served sha. `sha` and `ref` are the commit the build tried (the `.source.json` content CI published), not the one being served. `errorTail` is the last 40 lines of the build output (4000 characters at most, secrets redacted by the builder and again by the Control API). Fix the code that `errorTail` names and push again. Re-pushing the same files fails the same way, and the builder does not retry an unchanged source. A manifest from a builder before this change has `failed` without `sha` or `errorTail`; it still reads as `failed`. `checks.config.errors` lists config problems. This build is the one on the manifest when `failed` is absent and `source.sha` is the pushed sha. When `failed` is set, or `source.sha` is still an older commit, the pages being served are the previous good tree. The history event `site.dev-built` uses the manifest `builtAt`. The control API also records it on a timer (`SITE_DEV_WATCH_SECONDS`, default 60, floor 15) by reading the dev manifest, so the row exists without anyone opening site-review. History reports that same `builtAt`, plus `ref` and `publishedAt` from the source snapshot. Opening the page does not move the clock. "Dev live" is this same event: the build time is when the site is live after the refresh sidecar.

Never merge with red or pending checks. A red check leaves `merge.status` skipped; do not merge, retry the merge, or bypass the check. Never self-approve. The tenant reviewer persona approves `site/**`. The author of the PR does not approve it.

The spoke skill text lives in `your-org/packs-repo` at `spoke-base/skills/website-module/SKILL.md` (1.0.4 has the direct-preview rules in this section). `coder-dispatch` defers a `site/**` dev edit to that skill: `pullRequest: false` on `site-preview/<slug>` only when `publish.yml` has a `publish-preview` job, a pull request into `main` only when a person asks to promote, and `site-publish` only for a sha on `main`. This repository cannot change that pack. A running tenant image picks the skill up only after the tenant pack is recomposed on that spoke-base and the fleet pins the new digest. CODEOWNERS overrides, `chrome` frontmatter, never merge on red checks, and never self-approve stay in `website-module`. `spoke-base/skills/site-authoring/SKILL.md` is the authoring skill `sophia-marketing` and `diana-designer` follow: it must tell them to GET `/api/tenants/<slug>/source?path=` for each existing page before a `write` or `replace`, and keep imports, layouts and reviewed behaviour from `content`. It must also tell `quinton-quality` to GET `/api/tenants/<slug>/site-render` for a dev raster. If website authoring has moved into `website-module` and that file is what those personas load, put the same two reads there.

### 3c. Existing site spokes

Opt-in skips a workflow that already publishes the site, so spokes that received the website module before this standard do not pick it up on their own. The first cut of this standard (2026-10-06) published dev only from `site-preview/<slug>`. A later cut put dev publish for both `main` and that branch on the heavy job. This cut keeps the heavy job on `main` and `site-v*`, widens a preview-only dev step back to `main`, and adds a `publish-preview` job for `site-preview/<slug>` that skips gitleaks and the npm schema. Apply it from a checkout with `node tools/site/apply-content-standard.mjs` (dry-run by default). A standard site step that is missing the `.published` lines gets those lines; a hand-edited site step, including Brightwire's, is left unchanged and needs the two marker writes and the fast job from section 3 added by hand. The spoke table is in [`docs/templates/content-repo/README.md`](../templates/content-repo/README.md).

Drafts (`draft: true`) and future `pubDate`/`issueDate` are excluded per build. The full check (default 15 minutes; the CronJob only when `site.build.watchSeconds` is 0) rebuilds when `nextScheduledAt` has passed even if the publish marker did not change, so a scheduled post appears within that interval of its date. The manifest also carries `source {sha, ref, publishedAt}` from `.source.json`, `publishGeneration` of the marker last built, and a `checks` block (broken internal links, missing assets, noindex routes, canonical mismatches); field shapes in `services/site-builder/README.md`.

### 3a. Binary media: the runner `fetch` op (plan WR15, PRD S4)

Text files go through `write`/`replace` ops (64 KiB of UTF-8 total text content across 1–20 ops in a `site_preview_push` edit task; distinct from the 7,500 UTF-8-byte `BRIEF` cap on card-dispatched runs). Photos, PDFs and fonts go through a `fetch` op in the same cardless `site_preview_push` brief (`POST /api/tenants/<slug>/runners`, `pullRequest: false`, `branch: "site-preview/<slug>"`, `task.kind: "edit"`):

```json
{"op": "fetch", "path": "site/media/team/casey.jpg", "url": "https://…", "sha256": "<optional 64 hex>"}
```

- **Enable**: the tenant's `RUNNER_TENANT_REPOS` entry for the content repo must list `fetch` in its `ops` (fleet `hub/values.yaml` `runners.tenantContentRepos.<slug>[].ops`, or `runners.tenantOps` for the legacy one-repo shape); `fetch` is never a default. A `RUNNER_REPO_POLICIES` entry without `ops` does not get it either.
- **Path**: under `site/media/` only, normalised (no `..`), with a media extension: `png jpg jpeg gif webp avif ico bmp tif tiff heic heif pdf woff woff2 ttf otf ttc`. SVG is refused (script-capable markup): send it as text with a `write` op so the reviewer reads it.
- **URL**: `https` on the default port, no credentials in the URL. The Control API downloads it from the platform namespace, whose egress is the public internet on 443 minus private, link-local and CGNAT ranges (the hub has no FQDN proxy); the same rule is applied before connecting and on each redirect (at most 5): cluster-internal names (`*.svc`, `*.internal`, `localhost`, single-label) and hosts that resolve to a private address are refused. The URL must be fetchable without a sign-in: a Drive, SharePoint or Teams file needs a download link the agent already holds (a pre-signed or shared link), not a page that asks for a login.
- **Type**: the response `Content-Type` must be `image/*` (not SVG), `application/pdf` or `font/*`; PNG, JPEG, GIF, WebP, AVIF, HEIC, ICO, BMP, TIFF, PDF, WOFF, WOFF2, TTF, OTF and TTC are checked against their magic bytes, and `application/octet-stream` is accepted only when the magic bytes name one of them. The type must fit the path's extension.
- **Size**: 10 MiB per file and 30 MiB per brief (at most 20 ops); the download is streamed and cut as soon as it passes the cap.
- **sha256** (optional): the digest of the downloaded bytes must match.
- **What happens**: every file is downloaded and checked before anything is recorded (a refusal answers the brief with the reason and leaves no record, Job or blob); each file is then uploaded to the content repo as a git blob (GitHub blob API, base64), and the stored op becomes `{op, path, blob, size, contentType, sha256, host}`. The runner reads the blob by sha and commits it, so the PR tree holds that exact blob. The URL (it can carry a token) and the bytes never reach the runner record, the claim, the audit or a log; audit `runner.created` carries `media: [{path, host, bytes, contentType}]`.
- **Refusals**: 400 (shape: not https, port, credentials, path, extension, sha256 format), 403 (op not allowed for the repo, cluster-internal or private address), 413 (size), 415 (type, magic bytes, extension mismatch, markup), 422 (sha256 mismatch, HTTP error or unreachable host), 502 (blob upload failed: the repo is not in the GitHub App installation).
- **Use it in a page**: reference the file by its site path, e.g. `![Casey](/media/team/casey.jpg)` or a front-matter `image: /media/team/casey.jpg` (the builder copies `site/media/**` to `public/media/`, `services/site-builder/README.md`).

## 4. Promotion: the tenant's end user, or a human operator

For a person's approved preview, main or engineering uses the sanctioned exact-SHA
`site-promote {sha}` path in [section 3](#3-content-repo-contract-slug-contentsite).
Use the full preview commit SHA the person approved. The specialist hands it off; promotion opens
one PR and stops for checks and independent review. The existing section 3 rules are authoritative;
production approval below is a separate gate on a SHA on `main`.

Workflow PRD D2(b): production publish is customer-facing and needs a human. Today the gate is the Control API
request; the card mention in Planka (plan 3.3 step 1) is the future path.

1. A persona (or an operator) raises the request with the tenant token:
   `POST /api/tenants/<slug>/requests {"kind":"site-publish","summary":"Publish <what>","payload":{"sha":"<content repo commit on main>","hostnames":["www.<slug>.<domain>"],"cardUrl":"<card>"}}`.
2. Without a tenant-user approval (4a), any hub-agent approval (hub token without an approver record, or a persona token) answers 409 and moves the request to `needs-human` (`delegation.site-publish.humanOnly`).
3. A human approves through the hub token with an approver record:
   `POST /api/requests/<id>/approve {"approver":{"kind":"human","identity":"<email>","ticket":"<card or thread>"},"note":"publish"}`.
   The Control API creates the lightweight tag `site-v<sha8>-<request-hash12>` at `payload.sha` on the tenant content repository, audits `site.published {repo, tag, sha, approvedBy, hostnames}` and marks the request `applied`. The request suffix is the first 12 hex digits of SHA-256 of the full request ID (48 bits); the full ID stays in the request and audit record. Tags are at most 27 ASCII bytes and remain deterministic across retries; recorded legacy tags are preserved. A hash collision fails closed if the tag already targets another SHA (same-SHA collisions can reuse an event). GitHub OIDC subjects include repository names and may include immutable owner/repository IDs: this tag fits EC at 107 bytes, but arbitrarily long names or customized subjects still need a bounded WIF subject mapping; shortening tags alone cannot guarantee every possible repository subject fits GCP's 127-byte limit.
4. Content CI (tag workflow) publishes `website/src/release/<tag>/`, `website/release.json`, then `website/release.published`. `site-build-prod` builds when that marker's generation changes (within about a watch interval plus the debounce and the build; the 15-minute full check is the backstop). With `site.build.watchSeconds: 0`, or to force one now, `kubectl -n spoke-<slug> create job --from=cronjob/site-build-prod site-build-prod-now` (the CronJob exists only when the watch is off; otherwise delete the watch pod and let it rebuild, or wait for the full check). The sync sidecar swaps the tree; the verify hook (next sync) asserts canonical, robots, sitemap, RSS, HSTS on `www.<slug>.<domain>`.
5. Rollback: approve a new `site-publish` for the previous sha. Every intentional release uses a distinct request ID and tag, even when that commit was published earlier the same day; retrying the same request reuses its tag. Verify the production marker and served content after the build. Closing a PR or reverting dev alone does not restore production.

### 4a. Tenant-user approval (option B, 2026-09-26)

The spoke's own end user approves by telling the spoke agent to publish in Microsoft Teams; no Brightwire human is
needed. `controlApi.sitePublish` in the fleet `hub/values.yaml` lists, per tenant, the publishers
(`identity` email + `msteamsAadObjectId`) plus `dailyLimit` (default 10 / 24 h), `windowHours` (48) and `frozen`.

1. The persona files `site-publish` with the tenant token as in step 1 (`payload.sha` = the merge commit on main,
   skill `site-authoring`); `approvalRef` (the Teams message id) is optional.
2. The Control API verifies before anything is approved (`services/control-api/src/sitepublish.js`): tenant listed and
   not frozen, daily limit not reached, `sha` on `main` of the content repository, and an explicit approval ("publish",
   "go live", "ship it", ...; no negation) from a listed publisher in their 1:1 chat with the tenant's Teams bot, after
   the commit, inside the window, not withdrawn by a later message. It reads that chat through Microsoft Graph with the
   tenant's bot application (`tenant--<slug>--TENANT_MSTEAMS_*`) and the resource-specific permission
   `ChatMessage.Read.Chat` that the Teams app package grants where the app is installed: no tenant-wide Graph consent.
3. Verified: the request is approved as `tenant-user:<email>` and applied (tag, as in step 3); `site.published` carries
   `approver {kind: tenant-user, identity, channel, messageId, messageAt}`; the hub chat gets the notice.
   Not verified: `needs-human` with the reason in `decisionNote`. After the user answers, the persona calls
   `POST /api/tenants/<slug>/requests/<id>/verify`; a human can still approve as in step 3.
4. Freeze a tenant: `controlApi.sitePublish.<slug>.frozen: true` (fleet PR, `hub/**`). Rollback is a new
   `site-publish` for the previous release sha through the same path.

Operator shape from the coordinator seat (token in a shell variable, never printed):
```
kubectl -n platform port-forward svc/control-api 18080:8080 &
HUB=$(gcloud secrets versions access latest --secret platform--control-api--HUB_TOKEN --project <project>)
curl -s -X POST localhost:18080/api/requests/<id>/approve -H "Authorization: Bearer $HUB" -H 'content-type: application/json' -d '{"approver":{"kind":"human","identity":"<email>","ticket":"<ref>"}}'
```

### 4b. Approve in Pulse (plan pulse-website-review 2.3, WR05)

Who may approve is a Keycloak role on the caller's token, not the email list below. See
[Production publish roles](site-publish-roles.md). `hub-admin` (hub realm) approves any spoke. `spoke-admin`
(group `spoke-admins` in that spoke's realm) approves that spoke only. `spoke-user` may request and cannot approve.
The `publishers` list remains a transitional fallback for tokens that carry neither spoke group, and for the Teams
channel, which has no Keycloak token. The gate value stays `tenant-user` (approval required) or `open` (persona
attestation). Fleet PR your-org-fleet#770 setting
tenant-d to `tenant-user` is still the right switch.

A publisher reviews the dev site on the Pulse **Website** page and approves or asks for changes there. It shares
`dailyLimit` and `frozen` with 4a; a tenant may have Pulse and no Teams publisher. Pulse's server calls the Control
API with the tenant service token and passes the user's own fresh ID token, which the Control API verifies itself.

Configuration (fleet `hub/values.yaml`, next to 4a):
```yaml
controlApi:
  sitePublish:
    <slug>:
      publishers:
        - identity: owner@customer.example        # email in the tenant realm (case-insensitive)
          keycloakSub: <sub>                       # optional: pins the realm account, email alone no longer matches
      pulse:
        issuer: https://auth.<domain>/realms/client-<slug>   # https only
        clientId: pulse                                      # the Pulse OIDC client (ID token audience)
        maxAuthAgeMinutes: 10                                # default 10: how fresh the step-up sign-in must be
```
Unknown keys are refused by the chart schema and by the Control API at start.

Flow:
1. The persona files `site-publish` with `payload.channel: "pulse"` (plus `sha`, `hostnames`). The request stays
   `open`; the Teams check does not run (a "publish" in Teams can still resolve it through `/verify`). A request filed
   without the channel that cannot be verified in Teams goes `needs-human` with a note that names Pulse (Website page)
   and, where configured, Teams; the Pulse approval works from `needs-human` too.
2. Pulse asks for a confirmation: `POST /api/tenants/<slug>/requests/<id>/publisher-confirmation` (tenant token, empty
   body). The Control API checks the request is `open` or `needs-human`, the tenant has a `pulse` block and is not
   frozen, the daily limit, `payload.sha` on `main`, and that the dev manifest serves that commit (`source.sha`). It
   answers `{confirmationId, nonce, expiresAt, summary: {host, sha, builtAt, sourceHash, changedRoutes, mainAdvanced}}`.
   The confirmation lives five minutes, is used once, and is bound to the request, the sha, the dev build
   (`sourceHash`, `builtAt`) and the hostnames. `mainAdvanced: true` means main has newer commits than the one
   under review while dev still serves it; that is allowed and shown as a warning.
3. Pulse runs a step-up sign-in (`prompt=login` or `max_age`) with that `nonce` and posts the resulting ID token:
   `POST .../requests/<id>/publisher-approve {"confirmationId","idToken"}` or
   `POST .../requests/<id>/publisher-reject {"confirmationId","idToken","note"}` (note 3-1000 chars).
4. The Control API verifies the ID token against the realm keys: signature, `iss` and `aud`/`azp` from the `pulse`
   block, `exp`, `typ: ID` (access tokens are refused), `nonce` equal to the confirmation's, `auth_time` within
   `maxAuthAgeMinutes`, a verified email, and the email or pinned `keycloakSub` on the publisher list. It then
   consumes the confirmation (a later refusal still uses it up) and re-runs the checks: request still pending, sha on
   `main`, dev build unchanged since the confirmation, not frozen, limit.
5. Approve: the request is approved as `tenant-user:<email>` with
   `approval {kind: tenant-user, channel: pulse, identity, sub, authTime, confirmationId, build: {sourceHash, builtAt}}`
   and applied through the release tag exactly as in step 3; `site.published` carries the same approver shape.
   Reject: `needs-human` with the user's note in `decisionNote` and `approval.decision: rejected`, so the agent picks
   up the feedback from the request.
   Withdraw (rollout RO01): a request that a newer preview or build superseded can never pass the dev-build match in
   step 2, and while it waits no new request can be filed. The publisher closes it from the Website page instead:
   `POST .../requests/<id>/publisher-withdraw-confirmation` (empty body; checks only that the request is `open` or
   `needs-human`; answers `{confirmationId, nonce, expiresAt, summary: {sha, status, intent: withdraw}}`), the same
   step-up sign-in, then `POST .../requests/<id>/publisher-withdraw {"confirmationId","idToken","note"?}`. The request
   becomes `rejected` (terminal) with `approval.decision: withdrawn`, `decidedBy tenant-user:<email>`; nothing is
   published. A withdraw confirmation cannot be spent on an approve and vice versa (distinct confirmation actions).
   Cancel (distinct from withdraw and from hub reject): a pending publish (`open`, `needs-human`, or `approved`
   with no release tag) can move to `cancelled` with a reason. `applied`, or any row that already has a release
   tag, is refused and production is not touched. Cancelling the same request again is a no-op (no second audit).
   Who may cancel:
   - a human hub admin (Keycloak group `hub-admins` on the hub realm, any tenant), including Axle MCP
     `requests_cancel` (request id and reason; the tool never approves and is refused for hub-agent and
     spoke-agent sessions). A hub admin is a human account, not a persona;
   - a hub agent (kind `hub-agent` on the hub gateway) whose persona token carries `requests:cancel`. Every
     hub-agent role includes that scope: reliability, deployment, modelops, support, governance, and reviewer.
     `requests:approve` does not imply it, and cancel does not depend on a persona admin role. Re-mint those
     hub-agent persona tokens after this ships so the new scope is on the token. There is no hub-admin persona
     token to re-mint;
   - a human spoke admin of that tenant only, from a token on realm `client-<slug>` in group `spoke-admins`
     (Keycloak group from a pull request; until that chart is applied the group is absent and this caller is 403).
     A spoke admin is a human account, not an agent;
   - from Pulse, the same human spoke admin or a human hub admin whose step-up ID token carries `spoke-admins`
     or `hub-admins`, plus today's listed publisher and the original requester email. That publisher/requester
     path is `PULSE_LEGACY_PUBLISHER_CANCEL` in `services/control-api/src/publishcancel.js` (the only check is
     `legacyPublisherOrRequester`). Set the constant to false, or delete that function, to drop it. Pulse shows
     Cancel with a reason and the same step-up sign-in as Withdraw. A hub admin whose group lives only on the
     hub realm uses MCP `requests_cancel` (Pulse step-up is the tenant realm).
   Direct route: `POST /api/requests/<id>/cancel {"reason"}`. The tenant is the request row; a slug in the body is
   ignored. Pulse route: `POST /api/tenants/<slug>/requests/<id>/publisher-cancel-confirmation` then
   `publisher-cancel` with `{confirmationId, idToken, reason}`. The audit event is `request.cancelled` with actor,
   tenant, request id and reason only (no payload). Spoke agents and tenant workloads cannot cancel on the
   direct route. MCP `requests_approve` and `requests_reject` exist for other request kinds, and they refuse
   `site-publish`. Production publish and rollback stay on this Pulse path. Agents never approve a publish.
   Every create or state change of a site-publish request drops the tenant's cached `site-review` status (RO02), so
   the page shows the waiting request, the withdraw or the applied release without waiting for the 30 s cache.
6. A second approval of an `approved` or `applied` request (any channel) answers 409 `already approved via <channel>`
   and is audited as `approval.duplicate`.

Refusals the user can fix: 401 `auth_time older than ... sign in again` (sign in again), 409 `the dev build changed
since the confirmation` (review the new build, confirm again), 409 `the dev site serves <sha>` (wait for the dev build),
403 `... is not a publisher` (add the person to the list by fleet PR). 503 on the confirmation means the site-review
read model (WR04) is not deployed yet.

## 5. Verify hook and checks

`modules/site/verify/verify.sh` (PostSync): dev nginx `/healthz` and `/` 200 with noindex meta, `X-Robots-Tag`,
`robots.txt Disallow: /` (a 200, not a 302: dev is public and noindex by default), unknown path 404; with
`sso.enabled: true` the gate 302 to `<issuer>/protocol/openid-connect/auth` and `/healthz` through the gate;
prod `/healthz` and `/` 200; placeholder accepted before the first publish (must be noindex); after a release: no
`X-Robots-Tag`, robots meta `index, follow`, canonical `https://www.<slug>.<domain>/`, `robots.txt` `Sitemap:` on that
host, every `sitemap-0.xml` URL on that host, `/rss.xml` valid, HSTS header, first declared redirect resolves.
Frame and probe headers (WR03): dev sends `X-Frame-Options SAMEORIGIN`, or CSP `frame-ancestors 'self' <origins>` when
`site.preview.frameAncestors` is set; with `probeOrigins`, `/.manifest.json` answers CORS for the first listed origin and
not for an unlisted one or on `/`; prod always sends `X-Frame-Options DENY` and no CORS.
From outside: `curl -sI https://www.<slug>.<domain>/` (200, `strict-transport-security`), `curl -s https://www.<slug>.<domain>/robots.txt`,
`curl -sI https://site-dev.<slug>.<domain>/` (200 with `x-robots-tag: noindex`; 302 to Keycloak only when `sso.enabled: true`).

## 6. Troubleshooting

`Service/site-dev` is the edge backend, and its port is the GKE NEG port. With `sso.enabled` it is **4180**, name `proxy`, targetPort `proxy` (oauth2-proxy `/ping`). With SSO off it is **8080**, name `nginx`, targetPort `http` (nginx `/healthz`). The names are different on purpose. Apply merges Service ports by port number, so a true→false flip that kept the name `http` on both the old port and the new one is rejected with `spec.ports[1].name: Duplicate value: "http"` when the live Service was client-side applied and the module Application server-side applies. `Replace=true` would also replace the port list, and it replaces the whole object, which drops the `cloud.google.com/neg` annotation the gateway controller owns. The distinct name leaves that annotation and `clusterIP` in place, and the old port is removed.

That Service syncs at wave **-2** and its HealthCheckPolicy at wave **-1**, both before `Deployment/site-dev` (wave 0). The pod's `cloud.google.com/load-balancer-neg-ready` gate stays false until the pod is in the NEG for the Service port the policy health-checks. Left at wave 5, the new pod (nginx only, once the proxy container is gone) never becomes Ready, and Argo never reaches the Service. The HTTPRoute stays at wave 5, so a first install does not attach that NEG before the pod can pass its own probes. `site-dev-nginx` and the prod Service stay at wave 5; they are not the NEG port that changes.

| Symptom | Cause | Fix |
|---|---|---|
| `site-dev` sync fails `spec.ports[1].name: Duplicate value: "http"`, or the new pod stays unready on `cloud.google.com/load-balancer-neg-ready` after `sso.enabled` goes from true to false | the edge Service was still port 4180 named `http` while the rendered Service is port 8080, and the Deployment rolled before that Service and its health check | confirm the module chart includes the `proxy` / `nginx` port names and waves -2 / -1 (this section), then sync `spoke-<slug>-site` again |
| `site-dev` pod init `waiting for gs://.../website/dev/.manifest.json` then fails | first build hook did not run or failed | `kubectl -n spoke-<slug> logs job/module-site-build-dev`; a missing `website/src/main/` means the content CI has not published (`site/` absent, or the workflow lacks the step) |
| Build hook `FATAL: release <tag> has no published snapshot` | the tag workflow has not finished or failed | `gh run list --repo <org>/<slug>-content --event push`; re-run; the full check retries every `site.build.fullCheckSeconds` (default 15 min) |
| prod serves the placeholder after an approved publish | `website/release.json` or `website/release.published` not written yet, or the watch has not observed it | `gcloud storage objects describe gs://<bucket>/website/release.published`; `kubectl -n spoke-<slug> logs deploy/site-build-prod`. A content repo that does not write `.published` waits for the full check |
| dev preview is still the previous commit a few minutes after a push to `main` or `site-preview/<slug>` | the workflow did not write `website/src/main/.published` after the rsync | add the marker step (section 3). Until then the full check is the trigger. `kubectl logs deploy/site-build-dev` |
| Gate loops / `invalid redirect_uri` | realm client `site` missing or wrong redirect | fleet `hub/values.yaml` `tenantRealms`; the hub Application must have synced (realm bootstrap hook) |
| Pods `Forbidden` on the bucket | KSA not bound (Workload Identity) | stopgap `serviceAccount.name` to a bound KSA; needs-apply adds `site` to `tenant_module_names` |
| Request approve 503 `RUNNER_TENANT_REPOS` | the tenant has no content repo in `runners.tenantContentRepos` | fleet `hub/values.yaml`; the request sits in `needs-human`, approve again after the hub syncs |
| Runner brief 403 on `site/**` | `RUNNER_TENANT_PATHS` still `wiki/**` | fleet `hub/values.yaml` `runners.tenantPaths` |
| Source read 403 on `site/pages/index.astro` | the content repo's `sourcePaths` replaced the default and does not cover that file, or the tenant has no content repo | fleet `runners.tenantContentRepos.<slug>[0].sourcePaths` (omit it to keep `site/**` and `.github/CODEOWNERS`) |
| Source read 403 from the spoke proxy | the sidecar image is older than the `source` resource | roll the spoke sidecar; the image appends `source` even when the chart list omits it |

## 7. Not in the MVP (follow-ups)

Terraform `site` bucket purpose (needs-apply); the fleet-side `spokes/<slug>/site.yaml` values file for domains (today the
domains sit in the module entry's `values`, section 8); nginx 301 map for redirects (needs a reload on tree swap; today Astro static
redirect pages); Cloud CDN `GCPBackendPolicy`; newsletter send (P7: Mailgun lists, `newsletter-send` request); Planka
card mention as the approval record; `mcp-site` read-only tools; per-PR previews; Lighthouse budget in the verify hook.

## 8. Custom domains (plan 3.8; Tenant A first)

The builder's `site/redirects.yaml` creates static HTML fallback pages and `_redirects.json`;
nginx serves those pages with HTTP 200. For a retired public path that requires an HTTP 301,
declare the same `{from, to}` pair in the fleet module's `site.prod.pathRedirects` values.
The site chart then renders an exact path `RequestRedirect` route on the serving production
hostnames. Keep the two lists aligned when editing redirects and verify the public response
status after the module sync. Targets must be same-site absolute paths.

Three declarations, one needs-apply, one customer DNS change. Nothing touches the shared or tenant certificates.

| Where | What |
|---|---|
| installation GCP environment root `site-domains.auto.tfvars.json` | `site_custom_domains["<slug>"] = { domains = ["<apex>", "www.<apex>"], authorization = "dns" | "lb" }` -> `terraform/gcp/modules/edge/custom_domains.tf`: certificate `axle-edge-site-<slug>-<hash>`, one map entry per hostname in `axle-edge-certmap`, and (dns) the authorization whose CNAME `terraform output edge_site_dns_authorization_records` prints. Needs-apply PR; `plan -target=module.edge` shows only `site[...]` / `site_host[...]` additions |
| fleet `spokes/<slug>/modules.yaml` site `values.site.prod` | `domains: [<apex>, www.<apex>]`, `canonical: www.<apex>` (default: the first `www.` domain), `defaultHostname: serve` (keep `www.<slug>.<domain>` serving) or `redirect` (301 it to the canonical host once the customer domain is live). The chart renders `HTTPRoute site-prod` on the canonical host (+ the default while `serve`) and `HTTPRoute site-prod-redirect` (RequestRedirect 301 to the canonical host, path and query kept) for the apex and every other non-canonical name; `SITE_URL`, canonical links, `robots.txt` Sitemap and the sitemap follow the canonical host on the next prod build |
| content repo `site/site.yaml` | `domains: [...]` is informational for authors (the kit ignores it); merge together with the fleet change |

Order for a domain with no live site (`dns` authorization, zero-downtime):

1. Terraform apply (Casey); `terraform output edge_site_dns_authorization_records` -> `_acme-challenge.<apex> CNAME <id>.<n>.authorize.certificatemanager.goog.` (the certificate is issued for `<apex>` and `*.<apex>` under that one authorization, so `www` needs no second record; an explicitly listed `www` would need its own authorization).
2. Customer zone: the `_acme-challenge` CNAME (unproxied, TTL 300; keep it permanently for renewals). Poll `gcloud certificate-manager certificates describe axle-edge-site-<slug>-<hash> --format='value(managed.state)'` -> `ACTIVE` (minutes to an hour). Until then HTTPS on the custom hostnames presents another certificate: do not move traffic.
3. Merge the fleet change (routes appear; harmless before DNS) and the content `site.yaml`; wait for the module Application to sync. The Sync hook rebuilds prod with the canonical `SITE_URL` (the source hash includes `SITE_URL`). If the hook is skipped, the full check does it within `site.build.fullCheckSeconds` (default 15 minutes). With `site.build.watchSeconds: 0`, `kubectl -n spoke-<slug> create job --from=cronjob/site-build-prod site-build-prod-domains` still forces one.
4. Customer zone: `www.<apex> CNAME www.<slug>.<domain>.` and apex `<apex> A <edge address>` (both **unproxied**: TLS terminates at the Axle edge, and a proxied CNAME would put Cloudflare in front of Certificate Manager). No AAAA (the edge has no IPv6 address). Leave MX, SPF/TXT, autodiscover and every other record alone. CAA only if the zone publishes CAA already (must permit `pki.goog`).
5. Verify from outside: `curl -sI https://www.<apex>/` 200 with `strict-transport-security` and the release in `/.manifest.json`; `curl -sI https://<apex>/x?y` 301 `location: https://www.<apex>/x?y`; `http://<apex>/` 301 to HTTPS (platform route); `curl -s https://www.<apex>/robots.txt` `Sitemap: https://www.<apex>/sitemap-index.xml`; every `sitemap-0.xml` URL on `https://www.<apex>/`; `<link rel="canonical" href="https://www.<apex>/">`; `kubectl -n spoke-<slug> get httproute site-prod site-prod-redirect -o yaml` shows `Accepted=True` and no conflict; `openssl s_client -servername <apex> -connect <edge address>:443` presents the customer certificate.
6. Later: `defaultHostname: redirect` so `www.<slug>.<domain>` 301s to the customer host (search engines see one host).

Rollback: DNS back (TTL 300); the default hostname keeps serving. Removal order: customer DNS away -> fleet `domains: []` -> needs-apply removes the certificate and entries (destroys only `site[...]`).


### Azure (plan unit A4)

On AKS the certificate comes from cert-manager through the Gateway listener, so there is no Terraform step and
the request is not refused: `module-optin site` with `payload.domains` (e.g. `["www.acme.example"]`) is accepted
when the Control API runs with `AXLE_CLOUD_PROVIDER=azure`.

1. Customer zone first: `www.<apex> CNAME <edge_hostname>.` (the AGC frontend FQDN, Terraform `edge_hostname`;
   unproxied, TTL 300). On ngf: `A <edge_public_ip>`. The bare apex cannot CNAME: serve it only where the
   customer's DNS can flatten (ALIAS/ANAME to the frontend FQDN) or on ngf with an A record; otherwise leave the
   apex at the customer's registrar redirect.
2. Approve the request. The Control API resolves each domain and refuses with HTTP 409 and the exact missing
   record until it reaches the edge (a CNAME to `controlApi.siteEdge.hostname`, or only edge addresses). Then the
   one fleet PR also adds the names to `edge.siteCustomDomains` in `bootstrap/values/axle-platform.yaml` and to
   the site entry's `site.prod.domains`.
3. After the merge the platform Gateway gets a listener per name, cert-manager solves HTTP-01 through `:80` and
   writes `edge-tls-h-<name>` in `platform` (minutes; `kubectl -n platform get certificate`), and the site chart
   serves the canonical host and redirects the others as above.
4. Verify as in step 5 above, with `openssl s_client -servername www.<apex> -connect <edge>:443` presenting a
   Let's Encrypt certificate for that name.

Removal: customer DNS away, then remove the name from `site.prod.domains` and `edge.siteCustomDomains` in one
fleet PR; then delete the leftover Certificate and Secret `edge-tls-h-<name>` in `platform` if they remain.
An existing site that adds a domain later is a fleet PR with the same two edits (the request flow only covers
new sites).

## New website default

New sites start with a full-bleed dawn landscape and centered serif “coming soon”, using the shared unbranded artwork approved for Tenant D. The site-builder kit owns this default; tenant agents do not need to generate an image, upload a binary through a text runner, or hide the standard navigation with CSS.

With no `site/pages/home.mdx`, `home.md`, or `index.astro`, the builder supplies this homepage. A tenant-authored homepage takes precedence. Hide the kit header, footer and title band with `chrome: false` (or `chrome.title: false` for the title band alone), not with CSS and not with `hero: false`. Before the first approved production release, the same landing is served as a noindex placeholder. This does not publish tenant content or change the approval gate. Use the normal dev-preview and SHA-specific approval workflow when replacing it with the tenant’s website. The builder README and `kit/defaults/README.md` describe the asset and precedence rules.
