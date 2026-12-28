# Pulse Website review plan: preview, publisher approval, content inventory and release history

| Field | Value |
|---|---|
| Status | Draft v0.3, ready for hand-off to an implementing agent once Casey accepts the decisions; nothing built. Covers PRD phase 1 (F1-F12) and the spoke self-sufficiency requirements S1-S10 (PRD section 6); PRD phase 2 (F13-F17 restore and pending previews) gets its own plan after the two-spoke gate |
| Date | 2026-09-28 |
| Author | Claude Code admin seat (this Mac) for Casey |
| Executor | an implementing agent (Claude Code, Opus) working from section 10, with this seat as reviewer; hub agents only for status mirroring. `charts/axle-hub` gateway and agent templates and the hub pack are off limits; fleet `hub/values.yaml` values are not |
| Brief | Casey 2026-09-28: the Pulse approval "makes sense" as a second `tenant-user` channel; "draft the implementation plan as well". Casey 2026-09-29: "spoke agents need all the skills, tools, and privileges to be able to create dev websites and deploy the website into production. There should be no hub tickets required." Later: keep it simple, PRs are fine and join the spoke agents' auto-merge set, "we do need the agent to be able to read the dev website and take screenshots" (visual inspection is part of the QC and review loop), the lifecycle skill and work topology must work end to end, then hand off to an Opus agent |
| Parent | `docs/prd/pulse-website-review-prd.md` v0.5 (D1-D14 proposed); `docs/runbooks/site-module.md` 4, 4a, 5; `docs/plan/site-module-plan.md` 3.3; `docs/plan/hub-pulse-plan.md` (queue row, HP02); `docs/plan/it-operator-plan.md` (OP11a confirmation, OP11b durability); `docs/prd/documentation-strategy-prd.md` (docs collection) |
| Patterns reused | tenant-user verification (`services/control-api/src/sitepublish.js`, `requests.js` `verifyTenantApproval`, `/verify` route); one-use confirmation store (`confirmations.js`); realm JWKS cache (`oidc.js` `JwksCache`); Pulse feature flags (`FEATURE_*`, `charts/axle-spoke/templates/pulse.yaml`), BFF routes with `requireRole` (`services/pulse/app/api/admin/_guard.ts`), admin tabs (`app/admin/admin-panel.tsx`); builder manifest (`services/site-builder/build.js`), kit `isPublished`; module chart tests; `ci/push-dev.sh` dev prerelease + fleet pin PR; canary = tenant-a-energy (ADR-007), pilots = brightwire (Threads, no Teams) and tenant-d (Teams publisher configured) |
| Sources read | everything listed in PRD section 10, plus `services/pulse/lib/auth.ts` (next-auth jwt/session callbacks, ID token kept), `app/api/admin/requests/route.ts`, `charts/axle-spoke/templates/pulse.yaml` (env rendering), `modules/site/chart/values.yaml` (`site.build.schedule`, `oauth2Proxy`, `sso`), `configmaps.yaml` (dev/prod nginx, oauth2-proxy cfg: `cookie_samesite=lax`, no `whitelist_domains`), `cronjob-build.yaml`, `services/site-builder/test/build.test.js`, `services/control-api/test/{sitepublish,confirmations,human_principal,requests}.test.js`, `src/gcp.js` (no object read), `src/github.js` (`compareStatus`, `getFile`, `listMergedPullRequests`, `pullRequestFiles`), `terraform/gcp/modules/identities/main.tf` 682-710 (control-api bucket IAM is bucket-level plus audit-object create; no object read on tenant buckets), fleet `hub/values.yaml` (`controlApi.sitePublish.tenant-d`), `spokes/example/pulse-values.yaml` |
| Cost estimate | dev WR00-WR19: **estimate 2 080 USD, cap 3 120 USD** (section 7: 1 340 for the Pulse page, 740 for spoke self-sufficiency); run: none beyond existing pods; a few GitHub and GCS calls per page view, cached |

## 0. Summary and execution rules

**What exists.** The site module builds dev on every merge and prod from a `site-v*` tag that only an approved `site-publish` creates. Approval is `HUMAN_ONLY`; two paths exist: the hub token with an approver record, and the tenant-user path where the Control API reads the publisher's Teams bot chat through Graph and approves as `tenant-user:<email>`. Spoke Pulse links to the site under More and has no website page. Brightwire (Threads) has no verified channel at all.

**What this plan delivers, in order.**

1. Site-module facts Pulse can trust: the builder writes the source commit, a readiness `checks` block and `nextScheduledAt` into the manifest and rebuilds when a scheduled date passes; dev nginx admits the Pulse origin as a frame ancestor and answers a credentialed manifest probe; oauth2-proxy can send the user back to Pulse after sign-in.
2. A Control API **site-review read model** per tenant (dev and prod build identity, pending request, changed routes, inventory, history, durable dev-build records) and a **Pulse publisher approval** that verifies the end user's fresh Keycloak ID token as evidence, exactly as the Teams path verifies a message, then applies through the existing release tag.
3. The Pulse **Website** page: flag, desktop and mobile frame with sign-in and new-tab fallbacks, review panel, two-step approval and request-changes, post-approval status that says "live" only when production serves the SHA.
4. Content inventory by collection and page group, the read-only timeline and compare, the readiness summary, then a pilot drill on Brightwire and Tenant D with the negative cases, and the flag enabled per spoke.
5. **Spoke self-sufficiency** (PRD section 6): every `site/**` PR merges on the spoke agents' path; the agents' browser reaches the dev site inside the cluster for screenshots and page reads; a runner `fetch` op for photos and PDFs; website provisioning by `module-optin` with no human step; `site-authoring` 2.0 with the visual inspection loop across main, engineering and reviewer; a drill from "no site" to verified production on a spoke that has none today, with zero hub tickets.

**Execution rules.** Keep it simple: no new services, no new credentials for agents, PRs in the content repo are the unit of change. The hub token is never on the happy path of any website step; where a card leaves a human step, it is named in section 5 and in the skill. Tests first on every card; the Control API suite (`node --test`), the Pulse suite (`vitest`), the builder test and the module chart tests must stay green. No new verifier: the Pulse channel is a second evidence type inside `sitepublish.js`, sharing publishers, `dailyLimit`, `windowHours` and `frozen`. The end user is **not** promoted to an operator `human` principal (that would require the operator group, MFA claims and hub audience); the tenant service token calls the route and the Control API verifies the user's token itself. No Brightwire human in the loop. Every image ships as a dev prerelease with a fleet pin PR; the flag flips per spoke only after the drill. Casey-only steps go on the EPIC card, not in PRs.

## 1. Baseline (verified 2026-09-28)

| Fact | Where | Consequence |
|---|---|---|
| Dev and prod both serve `/.manifest.json`; the manifest carries `sourceHash` (content + config), `builtAt`, `target`, `url`, `noindex`, `release {tag, sha, publishedAt}` on prod; the git commit lives only in `website/src/main/.source.json` and `website/src/release/<tag>/.source.json` | `build.js` 362, `publish.yml` 216-226 | WR02 copies `.source.json` into the manifest |
| The builder skips when `previous.sourceHash === hash` unless `FORCE_BUILD`; the kit excludes drafts and future dates | `build.js` 339, `kit/src/lib/site.ts` 51 | a scheduled post never appears without a later change: WR02 |
| Dev nginx: `X-Frame-Options SAMEORIGIN`, no CSP; prod: `DENY`; oauth2-proxy cookie `_axle_site`, `SameSite=Lax`, no `whitelist_domains` | `configmaps.yaml` 29, 55, 87-99 | WR03 header, probe CORS and return redirect |
| `<slug>-pulse.<domain>` and `site-dev.<slug>.<domain>` are same-site; dev stays on the Axle host even for custom-domain spokes | fleet `pulse-values.yaml` 16-17, runbook 8 | the frame receives the cookie after a top-level sign-in; the Keycloak session is shared, so the sign-in round trip needs no password |
| `site-publish` is `HUMAN_ONLY`; `verifyTenantApproval` runs on create for tenant principals when `SITE_PUBLISH` lists the tenant, else the request waits for the hub token; `/verify` re-runs it | `requests.js` 34, 421, 430-450; `app.js` 211 | WR05 adds the Pulse evidence type and skips the Teams check for Pulse-filed requests |
| `SITE_PUBLISH` parser refuses unknown keys; publishers carry `identity` (email) and optional `msteamsAadObjectId`; only tenant-d is configured | `sitepublish.js` 38-63, fleet `hub/values.yaml` 282 | WR05 extends the schema; WR06 configures brightwire and tenant-a-energy |
| Confirmations are in-memory, one use, bound to subject, action, payload hash and resource; created only for `human` principals today | `confirmations.js`, `app.js` 233-288 | WR05 reuses the store with a publisher subject; durability is OP11b, out of scope |
| `OidcVerifier` accepts only configured realms with the operator audience and group roles; `JwksCache` is reusable on its own | `oidc.js` 72-230, `config.js` 388-440 | WR05 verifies the tenant realm ID token with `JwksCache`, not with `OidcVerifier` |
| Pulse keeps the ID token in the next-auth JWT, roles from groups; Control API calls use the tenant service token; BFF routes gate with `requireRole("viewer"\|"admin")` | `auth.ts` 72-90, `control-api.ts` 35, `_guard.ts` | WR08/WR09 add a step-up re-auth for a fresh ID token with `nonce` and `auth_time` |
| Feature flags render from `pulse.config.featureFlags` to `FEATURE_<SNAKE>`; nav has console and more groups; `serviceUrls.site` renders "Website" under More | `pulse.yaml` 71, `nav.ts` 50, 80-89 | WR07 |
| Control API GSA has bucket-level admin on tenant buckets and object create on `*-audit`; **no object read**; `gcp.js` has `putObject` only | `identities/main.tf` 682-710, `gcp.js` 39 | WR01 checks; WR04 needs a conditional `objectViewer` on `website/**` objects (Terraform, Casey applies) or the builder posts manifests; the plan takes the IAM route |
| GitHub App reaches tenant content repos (`RUNNER_TENANT_REPOS`); `compareStatus`, `getFile`, `listMergedPullRequests`, `pullRequestFiles` exist; repo routes are hub-only | `github.js`, `app.js` `HUMAN_ROUTES` | WR04 adds tenant-scoped site-review reads that use these, no new repo routes |
| Brightwire content: `site/blog/*.mdx` with `pubDate`, `draft`; 19 `site/pages/learn/*.astro` overrides without front matter | `your-org-content` | WR10 title extraction for `.astro` pages is a heuristic (first `<h1>` or `title=` prop), labelled |

## 2. Target design, as it lands in the repo

### 2.1 Site builder and module chart (WR02, WR03)

- `build.js`: read `<sourcePrefix>/.source.json` when present and write `source {sha, ref, publishedAt}` into the manifest; compute `nextScheduledAt` as the earliest future `pubDate` or `issueDate` across blog and newsletter front matter (UTC ISO) and store it; rebuild when `previous.nextScheduledAt` is set and `now >= previous.nextScheduledAt` even if `sourceHash` is unchanged; write `checks {internalLinks: {broken: [{route, href}]}, assets: {missing: [...]}, robots: {noindexRoutes: [...]}, canonical: {mismatches: [...]}, ranAt}` from the built HTML (pure functions, no network). `cronjob-build.yaml` comment updated. Tests: golden manifest for the sample tree, a scheduled fixture that is skipped before and built after its date, a broken-link fixture.
- Chart values `site.preview: {frameAncestors: [], probeOrigins: []}` and `oauth2Proxy.whitelistDomains: []`. Dev nginx renders `Content-Security-Policy: frame-ancestors 'self' <origins>` instead of `X-Frame-Options` when `frameAncestors` is non-empty; `/.manifest.json` on dev answers `Access-Control-Allow-Origin: <matching origin>` plus `Access-Control-Allow-Credentials: true` and `Vary: Origin` for listed probe origins only; oauth2-proxy `whitelist_domains` gains the Pulse host so `/oauth2/start?rd=https://<pulse>/website` returns to Pulse. Prod is untouched (`DENY`). `verify.sh` asserts the dev header and that prod still denies. Chart tests cover both renderings. Fleet: the spoke `modules.yaml` site entry sets the Pulse origin.

### 2.2 Control API read model (WR04)

New module `services/control-api/src/sitereview.js`, routes under `/api/tenants/:slug/site-review` for the tenant token (`requests:read`) and tenant-bound `human` reads (added to `HUMAN_ROUTES`):

- `GET …/site-review`: `{dev: {url, manifest: {builtAt, sourceHash, source, checks, nextScheduledAt}, sourceJson}, prod: {url, manifest, release}, pending: request | null, live: {sha, tag}, candidate: {sha, changedRoutes, prs}, publishers: [identity], frozen, dailyRemaining, stale: boolean}`. Manifests come from the tenant docs bucket (`gcp.js` gains `getObject`), cached 30 s. `changedRoutes` = GitHub compare `live.sha...candidate.sha` filtered to `site/**` and mapped by the kit conventions (`site/blog/<id>.mdx` → `/blog/<id>/`, `site/newsletter/<id>.mdx` → `/newsletter/<id>/`, `site/pages/<path>.astro` → `/<path>/`, `site/media/**` → asset). Every observed new dev `sourceHash` appends audit `site.dev-built {sourceHash, source, builtAt, checks summary}` (idempotent on `sourceHash`).
- `GET …/site-review/inventory`: rows per collection and page group from the content repo tree at `main` plus front matter (`draft`, `pubDate`, `issueDate`, `title`), joined with open PRs touching `site/**` (`pending PR` rows), the dev manifest (`on dev`), and the live release snapshot `.source.json` (`live`). States: `live`, `dev`, `pending-pr`, `draft`, `scheduled`, `build-failed`. Page groups come from the query (`?groups=learn:site/pages/learn/**`). Cached 60 s per tenant.
- `GET …/site-review/history?env=dev|prod&route=`: merged `site.published`, `site.dev-built`, `request.*` audit rows with tags and PRs; `GET …/site-review/compare?a=<sha>&b=<sha>` returns changed routes between two SHAs.

### 2.3 Publisher approval through Pulse (WR05)

Evidence type `pulse` beside `msteams` in `sitepublish.js`:

- Config: `SITE_PUBLISH.<slug>.pulse: {issuer: "https://auth.<domain>/realms/client-<slug>", clientId: "pulse", maxAuthAgeMinutes: 10}` (parser extended; unknown keys still refused). Publishers keep `identity`; an optional `keycloakSub` pins a user beyond email.
- `POST /api/tenants/:slug/requests/:id/publisher-confirmation` (tenant token, `requests:create`): checks the request is `open` or `needs-human`, the tenant is listed and not frozen, the limit is not reached, `payload.sha` is on `main`, and the dev manifest `source.sha` equals `payload.sha`; creates a confirmation with `subject: publisher:<slug>`, `action: site-publish.pulse`, `payloadHash` over `{requestId, sha, dev.sourceHash, dev.builtAt, hostnames}` and a random `nonce`; returns `{confirmationId, nonce, expiresAt, summary: {host, sha, builtAt, changedRoutes}}`. TTL five minutes.
- `POST …/requests/:id/publisher-approve` `{confirmationId, idToken}` and `…/publisher-reject` `{confirmationId, idToken, note}` (tenant token): `PulseTokenVerifier` verifies the ID token signature against the tenant realm JWKS (`JwksCache`), `iss` and `aud` from config, `exp`, `nonce` equal to the confirmation's, `auth_time` within `maxAuthAgeMinutes`, `email_verified` or `email` present, and the email (case-insensitive) or `sub` on the publisher list; then consumes the confirmation, re-runs the state checks (request still pending, SHA on `main`, dev build identity unchanged, not frozen, limit), and approves as `tenant-user:<email>` with `approval {kind: tenant-user, channel: pulse, identity, sub, authTime, confirmationId, build: {sourceHash, builtAt}}`, applies the release tag as today, and audits `site.published` with the same approver shape (channel `pulse`). Reject records `approval {decision: rejected, note}` and sets `needs-human` with the note, so the agent sees the feedback on the request.
- Pulse-filed requests: `POST /api/tenants/:slug/requests` with `payload.channel: "pulse"` skips the immediate Teams verification and leaves the request `open`; the Teams path still resolves it if the user says "publish" in Teams first. A second approval of an already `approved` or `applied` request answers 409 `already approved via <channel>`, recorded as `approval.duplicate` in audit.
- `sitePublish.enabled` stays true when any tenant is configured; a tenant with `pulse` but no Teams publisher is valid.

### 2.4 Pulse (WR07-WR11)

- Flag `featureFlags.websiteReview` → `features.websiteReview`; nav console item **Website** (`/website`, icon `web`) when the flag and the `site` module are on; More item label becomes **Public site**. Config gains `website: {pageGroups: [{id, label, glob}]}` from `WEBSITE_PAGE_GROUPS` (JSON) rendered from `pulse.config.website.pageGroups`.
- BFF routes under `app/api/website/*` (viewer for reads, publisher checks server-side by the Control API): `status`, `inventory`, `history`, `compare`, `publish/prepare`, `publish/approve`, `publish/reject`, `request` (files a `site-publish` with `channel: pulse` for the served dev SHA). The approve route forwards the fresh ID token obtained by the step-up sign-in; Pulse never stores it beyond the request.
- Step-up: `/website/publish/confirm?c=<confirmationId>` starts a Keycloak authorization with `prompt=login`, `max_age=0`, `nonce=<confirmation nonce>` through next-auth's Keycloak provider (custom `authorization.params`), lands back on the confirmation page with a fresh ID token in the session callback, shows the summary the Control API returned (host, SHA, build time, routes), and the second explicit action posts `approve`. A viewer who is not a listed publisher never sees the button; a publisher whose token fails verification sees the Control API reason.
- Frame: `PreviewFrame` client component with Desktop (1280) and Mobile (390) widths, credentialed probe of `<dev>/.manifest.json` before mounting the iframe; on failure it shows **Sign in to dev** (top-level link to `<dev>/oauth2/start?rd=<pulse>/website`) and **Open dev site**; on success it renders the frame and the manifest identity (SHA, built at) next to it; a 10 s load timeout shows the fallback. Keyboard focus order: mode, frame, panel, actions.
- Status after approval: poll `status` every 10 s for five minutes, then every minute; badges `approved` (request applied, tag exists), `building` (release snapshot present, prod manifest not yet at the SHA), `live` (prod manifest `source.sha` or `release.sha` equals the request SHA and the verify hook's last result is pass), `failed` (request failed, CI failed, or 30 minutes without progress) with links to the request, the tag and the runbook.
- Inventory tabs: Pages, Blog, Newsletter, Docs (rendered only if the collection exists in the tree), then each page group. Timeline: environment filter, route filter, compare two entries. Readiness panel: builder `checks` for changed routes plus the last prod verify result; hard failures disable the approve button with the reason.

### 2.5 Fleet and identity (WR06)

- `controlApi.sitePublish.brightwire` and `.tenant-a-energy` with `pulse` blocks and Casey's tenant-realm emails as publishers; `tenant-d` gains its `pulse` block beside the Teams identity. Hub chart test renders `SITE_PUBLISH` with the new keys.
- Spoke `modules.yaml` site entry: `preview.frameAncestors: [https://<slug>-pulse.<domain>]`, `probeOrigins` the same, `oauth2Proxy.whitelistDomains: [<slug>-pulse.<domain>]`. `pulse-values.yaml`: `featureFlags.websiteReview: true` (after the drill), `website.pageGroups` for brightwire (`learn`), corrected `serviceUrls.site` for brightwire.
- Terraform: conditional `roles/storage.objectViewer` for the control-api GSA on objects under `website/` in tenant buckets (`identities/main.tf`, next to the audit grant). Casey applies.

### 2.6 Agent visual inspection path (WR16)

- Spoke chart: the browser container gets `--proxy-bypass-list=*.svc.cluster.local;<local>` (values `gateway.browser.proxyBypass`, default that list) so in-cluster page loads go direct from the gateway pod instead of through Squid, which refuses private addresses by design. `gateway-egress` gains one rule: to pods in the same namespace labelled `axle.dev/agent-reachable: "true"`, any TCP port. Chart test asserts both renderings and that the public allowlist is unchanged.
- Site chart: `agentTools.enabled: true` (default true when SSO is on) adds that label to the dev nginx pod; the existing ingress rule from `axle.dev/component: gateway` already admits the gateway pod on the nginx port. Prod nginx is not labelled. `ENVIRONMENT.md`'s Website line (spoke chart configmap) gains `preview (agents): http://site-dev-nginx.spoke-<slug>.svc.cluster.local:8080/`.
- Fleet: gateway browser on every site spoke (brightwire and canary lack it; both have the egress proxy now), `browser` in the reviewer persona's `tools.allow` as well as main and engineering.
- The public dev host keeps oauth2-proxy; nothing bypasses SSO on the edge. The agent path exists only inside the tenant namespace and is bounded by the two network policies.

### 2.7 Lifecycle topology (S10, WR19)

| Step | Who | Tool | Output |
|---|---|---|---|
| 1 Request | end user → main | chat | restated change, card |
| 2 Change | engineering | tenant runner brief (`edit`, `fetch` for media) | PR under `site/**` |
| 3 Source review | reviewer | review verdict | approve → auto-merge (all of `site/**`) |
| 4 Build | site module | CronJob / hook | dev manifest with `source.sha`, `checks` |
| 5 Inspect | engineering | browser (in-cluster dev), manifest | screenshots 1280/390, text, console errors, `checks`; fix-forward PRs until clean |
| 6 Visual QA | reviewer | browser (in-cluster dev) | verdict + screenshots on the card or thread |
| 7 Hand-off | main | chat | dev link + screenshots + "approve in Pulse or here" |
| 8 Approve | end user | Pulse (or Teams) | `site-publish` approved as tenant-user |
| 9 Verify | engineering | browser on the public prod host, manifest | live confirmation to the user |

Phase 1 inspects dev after the merge (D14); phase 2 per-PR previews move steps 5 and 6 before step 3's merge.

## 3. TDD implementation plan

Estimates in the house convention (USD, hours; budget or premium; risk R0 none, R1 recoverable, R2 tenant visible).

### 3.1 P0: decisions and spikes (WR00-WR01)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| WR00 | **EPIC + decisions + Casey checklist** on a new board "Pulse Website review" | Planka | PRD D1-D10 and WR-D1..WR-D4 (section 9) on the card; section 5 as a checklist; plan and PRD linked | 10 USD, 1 h; budget; R0 |
| WR01 | **Spikes**, recorded in `docs/status/2026-09-xx-pulse-website-review.md`: (a) same-site frame: sign in to `site-dev.brightwire…` top-level, then load it in an iframe from `brightwire-pulse…` in Safari 26 and Chrome with third-party cookies blocked, with the header temporarily relaxed on a dev copy; (b) next-auth step-up: `prompt=login`, `max_age=0`, custom `nonce` through the Keycloak provider returns an ID token with `auth_time` and the nonce; (c) oauth2-proxy `rd` to another host with `whitelist_domains`; (d) `curl` the dev manifest from the hub with the control-api GSA to confirm the missing object read | status note | Each spike has a yes/no with evidence; a "no" on (a) switches WR08 to new-tab only and is recorded as WR-D1; a "no" on (b) switches WR09 to a re-login redirect flow | 60 USD, 6 h; premium; R0 |

### 3.2 Phase 1: site module and Control API (WR02-WR06)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| WR02 | **Builder manifest `source`, `checks`, `nextScheduledAt` and scheduled rebuild** | `services/site-builder/build.js`, `test/build.test.js` (+ fixtures), `README.md`, `modules/site/chart/templates/cronjob-build.yaml` comment, image build (`cloudbuild.yaml`) and `versions.yaml` pin | (1) Tests first: manifest golden includes `source` from a fixture `.source.json`; a post dated one hour ahead is excluded, `nextScheduledAt` set; a second run with a clock past that time builds although `sourceHash` is unchanged; a fixture with a dead internal link and a missing image lists both under `checks` (2) Canary dev manifest shows `source.sha` equal to the content repo `main` (3) Prod unaffected: the prod manifest keeps `release` and gains `source` | 120 USD, 12 h; premium; R1 |
| WR03 | **Dev frame policy, manifest probe CORS, return redirect** | `modules/site/chart/values.yaml`, `templates/configmaps.yaml`, `templates/_helpers.tpl`, chart tests, `modules/site/verify/verify.sh`, `docs/runbooks/site-module.md` 1 and 5 | (1) Chart tests first: default renders `X-Frame-Options SAMEORIGIN` and no CORS; with `preview.frameAncestors` set, dev renders `frame-ancestors 'self' <origin>` and the CORS block on `/.manifest.json` only; prod always `DENY`, never CORS (2) `verify.sh` asserts both on the canary (3) From the Pulse origin a credentialed fetch of the dev manifest returns JSON when signed in and fails when not | 60 USD, 6 h; premium; R1 |
| WR04 | **Site-review read model**: `gcp.js getObject`, `sitereview.js`, routes, `HUMAN_ROUTES` entries, `site.dev-built` records, inventory, history, compare | `services/control-api/src/{gcp,sitereview,app,audit}.js`, `test/sitereview.test.js` (fakes for GCS, GitHub), `test/handler.test.js`, `schema.sql` only if an index is needed, Terraform grant in `identities/main.tf` + `terraform.example.tfvars` (plan output in the PR) | (1) Tests first with `fakes.js`: status joins manifest, `.source.json`, pending request and compare; `stale` true when `main` head differs from dev `source.sha`; changed-route mapping golden for blog, newsletter, page, media; `site.dev-built` appended once per `sourceHash`; inventory states for live, dev-only, pending PR, draft, scheduled; history merges and sorts; a tenant token of another slug gets 403 (2) On the canary `GET …/site-review` answers with the real dev and prod manifests after Casey applies the grant (3) Route latency under 1 s warm, cache honoured | 160 USD, 16 h; premium; R1 |
| WR05 | **Pulse evidence type and publisher routes** (2.3) | `services/control-api/src/{sitepublish,requests,app,config}.js`, `test/sitepublish.test.js`, `test/requests.test.js`, `test/confirmations.test.js`, `docs/runbooks/site-module.md` new 4b | (1) Tests first with a signed test JWKS: happy path approve → `applied`, tag created, `site.published` approver channel `pulse`; wrong `nonce`, expired `auth_time`, wrong `aud`, unlisted email, other realm, reused confirmation, changed dev build, newer `main` with dev unchanged (allowed with warning flag), frozen, limit reached, already approved via Teams (409), Pulse-filed request stays `open` (no Teams check) (2) Parser refuses `pulse` with a non-https issuer or unknown key (3) Hub chart test renders the extended `SITE_PUBLISH` | 180 USD, 18 h; premium; R1 |
| WR06 | **Fleet and identity values**: `controlApi.sitePublish` blocks, spoke `modules.yaml` site preview values, Pulse flag off, page groups, corrected brightwire site URL; Terraform apply by Casey | fleet `hub/values.yaml`, `spokes/{brightwire,tenant-d,tenant-a-energy}/{modules,pulse-values}.yaml` | (1) Fleet CI green; hub Application Synced; control-api log lists the three tenants in `SITE_PUBLISH` (2) Dev header on the three spokes shows `frame-ancestors` with the Pulse origin (3) `GET …/site-review` works from each tenant token | 30 USD, 3 h; budget; R1 |

**Phase 1 exit**: on the canary an agent-filed `site-publish` can be approved from a curl that presents a real Pulse ID token, and the read model answers for three spokes. No UI yet.

### 3.3 Phase 2: Pulse experience (WR07-WR09)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| WR07 | **Website route, flag, nav, BFF reads** | `services/pulse/lib/{config,nav,control-api,control-api-types}.ts`, `app/website/page.tsx`, `app/api/website/{status,inventory,history,compare}/route.ts`, `lib/__tests__/{config,nav,control-api,website}.test.ts`, `charts/axle-spoke/templates/pulse.yaml` (`WEBSITE_PAGE_GROUPS`), chart test | (1) Tests first: flag parsing, nav shows Website in the console group only with the flag and site module, More label Public site, BFF returns 404 when the flag is off, viewer role required, page groups parsed (2) On the canary the page renders dev and prod identity, changed routes and PR links from the read model (3) `typecheck`, `lint`, `vitest` green | 60 USD, 6 h; premium; R1 |
| WR08 | **Preview frame** with widths, probe, sign-in return, new-tab fallback, copy link, accessibility | `app/website/preview-frame.tsx`, `lib/website/probe.ts`, tests (probe state machine, timeout), `app/website/website.css` | (1) Tests first: probe states signed-in / needs-sign-in / blocked / timeout drive the rendered controls; width toggle changes the frame width, not a scale (2) Browser matrix from WR01 repeated on brightwire and tenant-d dev with the real header: signed-out shows Sign in and returns to Pulse; signed-in shows the build (3) Keyboard-only walk through mode, frame and actions; labels present | 120 USD, 12 h; premium; R1 |
| WR09 | **Review panel, approval and request-changes, post-approval status** | `app/website/review-panel.tsx`, `app/website/publish/confirm/page.tsx`, `app/api/website/publish/{prepare,approve,reject}/route.ts`, `app/api/website/request/route.ts`, `lib/auth.ts` (step-up params, transient ID token), tests | (1) Tests first: prepare returns the summary and hides the button for non-publishers; approve forwards the fresh token and never persists it; the status badge is `live` only when prod `source.sha` equals the request SHA and verify passed; a stale build disables approve with the Control API reason (2) On the canary: Pulse files a request for the served dev SHA, the publisher confirms after a step-up sign-in, the tag appears, prod builds, the page reaches `live` (3) Negative drill on the canary: duplicate click, second tab, a merge between prepare and approve, a non-publisher session | 160 USD, 16 h; premium; R2 |

**Phase 2 exit**: a Pulse approval published the canary from PR to verified live without any curl.

### 3.4 Phase 3: content, history, pilot (WR10-WR12)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| WR10 | **Inventory views**: collections, page groups, states, links, `.astro` title heuristic | `app/website/inventory.tsx`, `lib/website/inventory.ts`, tests; Control API inventory fixes found on the way | (1) Tests first: state precedence (live > dev > pending-pr > draft > scheduled), links only for states that have a URL, `not in the current dev build` label on draft and pending rows (2) On brightwire the Learning Hub group lists 19 pages with live/dev states; a draft blog PR appears as pending without a preview link | 120 USD, 12 h; premium; R1 |
| WR11 | **Timeline, compare, readiness summary** | `app/website/timeline.tsx`, `app/website/readiness.tsx`, `app/api/website/{history,compare}` (from WR07), tests | (1) Tests first: entries mark "currently served" per target; rollback appears as a new entry; compare lists changed routes; hard failures (build failed, broken route) block, advisory checks label as advisory (2) The brightwire blog promotion and a canary rollback show as distinct entries with the right served SHA | 140 USD, 14 h; premium; R1 |
| WR12 | **Pilot drill and enablement**: brightwire blog change and tenant-d page change from PR to dev review to verified live through Pulse; Tenant D also approves once via Teams to prove the two channels resolve one request; flags on for the pilots, then the remaining site spokes | fleet `pulse-values.yaml` per spoke, `docs/status/…` | (1) Both drills recorded with request ids, tags and timings (dev build to approval, approval to live) (2) Negative cases recorded: stale build, wrong user, duplicate, second channel, frozen, limit (3) Casey confirms the brightwire release in the browser | 80 USD, 8 h; premium; R2 |

### 3.5 Phase 4: spoke self-sufficiency (WR14-WR19)

Closes the hub dependencies in PRD section 6. WR14-WR16 are independent of the Pulse phases and run beside phase 2; WR17 is the largest and waits for D11-D14 and the delegation entry.

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| WR14 | **All of `site/**` on the spoke agent path** (S2): `tenantAutoMerge.paths: site/**`; CODEOWNERS entries for `site/**` removed in every content repo that has them; a `site.yaml` + `redirects.yaml` validator as a builder step (build failed with reasons in the manifest) and as a content-CI check | fleet `hub/values.yaml`, content repos `.github/CODEOWNERS`, `services/site-builder/build.js` + `test/build.test.js`, content-CI step in `docs/runbooks/site-module.md` 3 | (1) Tests first: an invalid `site.yaml` and a redirect loop fail with the path and reason (2) On the canary a reviewer-persona approve on a nav change and on an `.astro` override merges and dev rebuilds without a human (3) No content repo names a human owner under `site/**` | 60 USD, 6 h; budget; R1 |
| WR15 | **Runner `fetch` op for binary media** (S4): `{op: "fetch", path: "site/media/…", url, sha256?}`; https only through the hub's egress allowlist, types image/*, application/pdf, font/*; 10 MiB per file, 30 MiB per brief; committed through the GitHub blob API; audit carries url host and size, never bytes | `services/control-api/src/{runners,github}.js`, `test/runners.test.js`, `docs/runbooks/site-module.md` 3 | (1) Tests first with a fake fetch and fake GitHub: type and size refusals, sha mismatch, path outside `site/media/**`, happy path creates a binary blob in the PR tree (2) On the canary a Drive photo referenced by a persona lands in a PR and renders on dev | 120 USD, 12 h; premium; R1 |
| WR16 | **Agent visual inspection path** (S5, section 2.6): browser proxy bypass, gateway egress rule, dev nginx label, ENVIRONMENT.md line, browser on every site spoke, reviewer `browser` tool | `charts/axle-spoke/{values.yaml,templates/deployment-gateway.yaml,templates/networkpolicies.yaml,templates/configmaps.yaml}` + chart tests, `modules/site/chart/{values.yaml,templates/deployment.yaml,templates/networkpolicies.yaml}` + tests, fleet `spokes/{brightwire,canary}/values.yaml` (browser image), `agent-packs/tenants/*` (reviewer tools.allow) | (1) Chart tests first: bypass list rendered, egress rule present only with the browser on, label present on dev and absent on prod (2) On the canary the engineering persona screenshots `/` and a blog post at 1280 and 390 from the in-cluster URL and reads `/.manifest.json`; the public dev host still answers 302 to Keycloak; a persona on another spoke cannot reach this namespace (policy test) (3) Brightwire's gateway runs 3/3 with the browser | 120 USD, 12 h; premium; R1 |
| WR17 | **Website provisioning by request** (S1, S7): `module-optin site` creates the cookie secret (allowlisted provision), opens one fleet PR with `modules.yaml` + hub values entries (realm client `site`, `tenantContentRepos`, `controlApi.sitePublish.<slug>` with the requesting human as first publisher), briefs a tenant runner to seed `site/` from the template and adds the CI steps through the App-token workflow push, then polls Argo and the verify hook and reports the URLs; `payload.domains` opens the delegated domains PR and reports the certificate step as the one remaining human action | `services/control-api/src/{requests,fleet,secrets,runners}.js`, `test/requests.test.js`, `test/fleet.test.js`, fleet `hub/values.yaml` (`delegation.module-optin.modules += site`; reviewer routine paths already include `spokes/*/modules.yaml`), chart test for the rendered hub values, `docs/runbooks/site-module.md` 2 rewritten as "what the request does" | (1) Tests first with fakes: the fleet PR diff golden for a new spoke; secret created once and idempotent; runner brief content from the template; a spoke that already has the module answers 409; delegation refused when `site` is not listed (2) Drill on a spoke without a site (Casey names it): request to placeholder on dev and prod without a human touch; time recorded | 240 USD, 24 h; premium; R2 |
| WR18 | **Channel coverage** (S6): `controlApi.sitePublish` entries for every site spoke (publishers named by Casey); `needs-human` note text tells the user to approve in Pulse; skill text matches | fleet `hub/values.yaml`, `services/control-api/src/requests.js` (note text), `docs/runbooks/site-module.md` 4 | (1) Every site spoke lists at least one publisher and the `pulse` block (2) A `needs-human` request on brightwire shows the Pulse approve path in Pulse and in the agent's message, and the hub queue is not needed | 40 USD, 4 h; budget; R1 |
| WR19 | **`site-authoring` 2.0 and the zero-ticket drill** (S9, S10): skill rewrite around the topology of section 2.7 (plan and scaffold, pages, media fetch, configuration and redirects, layout overrides when needed, inspect dev in-cluster with screenshots before the hand-off, reviewer visual QA, Pulse and Teams approval, prod verification, rollback, domain request, failures without `support`), eval fixtures per journey, spoke-base bump, tenant packs recomposed; drill: the WR17 spoke goes from no site to a verified production release with home, about, contact, one post and one photo, screenshots in the thread, zero hub tickets, timings recorded | `agent-packs/spoke-base/skills/site-authoring/*`, `fixtures/site-authoring.eval.yaml`, `spoke-base/pack.yaml`, `agent-packs/tenants/*`, `docs/status/…` | (1) `validate-pack.py` and evals green; every journey names the persona and tool sequence (2) Drill recorded with request ids, PRs, tags, screenshots, and the list of human touches (must be empty except customer DNS) (3) Casey opens the new site | 160 USD, 16 h; premium; R2 |

**Phase 4 exit**: a spoke that had no website reaches verified production through its own agents and end user, with screenshots in the loop and zero hub tickets.

### 3.6 Closeout (required)

| # | Unit | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| WR13 | **Runbook, wiki, status note, phase 2 cards, retro** | `docs/runbooks/site-module.md` (1, 2, 3, 4b, 5, 6 rows), `docs/prd/pulse-website-review-prd.md` (status to implemented phase 1 + S1-S9), product wiki page via `wiki-upkeep`, `docs/status/…`, Planka cards for F13-F17 (not started) | Runbook steps carry "verified on" dates and no step is a hub action; the status note links every PR, image digest and pin; the retro names what the next spoke needs and what the phase 2 plan must answer first | 40 USD, 4 h; budget; R0 |

## 4. Phase summary (execution lock)

| Phase | Cards | Gate |
|---|---|---|
| P0 | WR00-WR01 | Casey accepts the decisions; spikes answered |
| 1 | WR02-WR06 | Curl-level Pulse approval on the canary; read model on three spokes; Casey applied the grant |
| 2 | WR07-WR09 | Canary published end to end from Pulse |
| 3 | WR10-WR12 | Two pilot drills recorded; flags on |
| 4 | WR14-WR19 | Zero-ticket drill from no site to verified production on a spoke that had none, with agent screenshots in the loop |
| Closeout | WR13 | Runbook, wiki, status note merged |

Order: WR01 first. WR02, WR03 and WR05 are independent and can run in parallel after WR01; WR04 needs the grant from Casey for its live check but its tests do not. WR07 can start during phase 1 against fakes. WR09 needs WR05 and WR08. WR12 needs everything before it. WR14, WR15 and WR16 can run beside phase 2 (WR16 first: it unblocks visual inspection on the canary for every later drill); WR17 waits for D11-D14 and the delegation entry; WR18 and WR19 close phase 4 and WR19 is the last drill.

## 5. Casey-only steps (names only; commands go on the EPIC card)

1. Decide PRD D1-D14 and WR-D1..WR-D5 on the card (or accept the defaults); name the spoke for the zero-ticket drill (tenant-c or tenant-f) and the publishers per site spoke.
2. Apply the WR04 Terraform (object read on `website/**` in tenant buckets for the control-api GSA).
3. Merge the fleet `hub/**` PR (WR06: `controlApi.sitePublish` blocks) and confirm the publisher emails for brightwire and tenant-a-energy are the tenant-realm identities Casey signs in with.
4. Sign in to Pulse and the dev site on brightwire in Safari and Chrome for the WR08 browser matrix (this seat cannot hold Casey's session).
5. Approve the WR12 brightwire release in Pulse and confirm the public site.
6. Merge the fleet `hub/**` PRs that widen the auto-merge paths to `site/**` (WR14), add `site` to the delegated module list (WR17) and list publishers (WR18); after that, no website step needs a hub human.
7. Open the drill spoke's new site (WR19) once its agent reports it live.

## 6. Risks

| Risk | Mitigation |
|---|---|
| A forwarded ID token is a bearer credential | Five-minute confirmation, `nonce` bound to it, `auth_time` under ten minutes, audience `pulse`, verified only inside the publisher route, never logged or stored; the Control API still re-checks build identity, so a replayed token cannot release another SHA |
| Confirmation store is in-memory (single replica) | Same limit the operator path has today; a lost confirmation only means "prepare again"; durability arrives with OP11b |
| `whitelist_domains` on oauth2-proxy widens the redirect target | Exact Pulse host only, rendered from values; chart test asserts no wildcard |
| CORS on the dev manifest exposes build metadata | To the listed Pulse origin only, credentialed, on one path; the manifest holds no content |
| Scheduled rebuild loops or misses a date | `nextScheduledAt` is recomputed each build; a rebuild is triggered once per passed date; the CronJob cadence (15 min) bounds the delay; test covers both sides of the boundary |
| Inventory reads hit GitHub rate limits on a busy tenant | Tree and front matter cached per tenant for 60 s; PR list bounded to open PRs touching `site/**`; the page shows "inventory unavailable" rather than partial data |
| `.astro` overrides have no front matter | Title heuristic labelled "from page markup"; states still exact because they come from the tree and the manifests |
| Two channels approve the same request at once | The first `setState` to `approved` wins in the transaction; the second answers 409 and is audited as duplicate |
| All of `site/**` on the auto-merge path lets a persona change navigation, redirects or build-time layout code | The build runs in the tenant namespace without egress and cannot add dependencies (plan 6.2); a validator covers `site.yaml` and redirects; production still waits for the tenant-user approval, so a bad merge reaches dev only, and rollback is a PR |
| The in-cluster dev URL bypasses SSO | Only inside the tenant namespace, only from the gateway pod, only to the labelled dev nginx; no credential exists; the public host is unchanged; a chart test proves prod is never labelled |
| A `fetch` op pulls arbitrary bytes into a customer repo | https only through the hub egress allowlist, type and size caps, `site/media/**` only, audit of host and size; the reviewer persona sees the PR |
| Provisioning by request opens fleet PRs the tenant does not understand | The request answers with the three URLs and the polled state; failures land on the request, not in a hub ticket; the fleet PR is a golden-tested template |
| The hub gateway rebuild changes hub templates under this plan | This plan touches `charts/axle-hub` only for the `SITE_PUBLISH` env test; stop and card it if a template change becomes necessary |

## 7. Cost

| Phase | Cards | Dev USD | Hours |
|---|---|---|---|
| P0 | WR00-WR01 | 70 | 7 |
| 1 | WR02-WR06 | 550 | 55 |
| 2 | WR07-WR09 | 340 | 34 |
| 3 | WR10-WR12 | 340 | 34 |
| 4 | WR14-WR19 | 740 | 74 |
| Closeout | WR13 | 40 | 4 |
| **Total** | | **2 080** (cap 3 120) | 208 |

Run cost: none beyond existing pods. The read model adds a handful of GCS and GitHub calls per page view, cached; a `fetch` op costs one egress download. PRD phase 2 (restore and pending previews) is estimated in its own plan.

## 8. Sources

- PRD section 11 in full.
- `services/pulse/lib/auth.ts`, `app/api/admin/{_guard,requests/route}.ts`, `lib/__tests__/nav.test.ts`, `package.json` scripts; `charts/axle-spoke/templates/pulse.yaml` 55-80.
- `services/control-api/src/{app,requests,sitepublish,confirmations,oidc,config,gcp,github,sweep}.js`; `test/{sitepublish,confirmations,human_principal,requests,handler}.test.js`, `test/fakes.js`.
- `modules/site/chart/{values.yaml,templates/configmaps.yaml,templates/cronjob-build.yaml}`, `modules/site/verify/verify.sh`; `services/site-builder/{build.js,test/build.test.js,kit/src/lib/site.ts,kit/src/content.config.ts}`.
- `terraform/gcp/modules/identities/main.tf` 682-710; `charts/axle-spoke/templates/{networkpolicies,egress-proxy,deployment-gateway}.yaml` (gateway egress, Squid `denied_dst`, browser `--proxy-server`); `modules/site/chart/templates/networkpolicies.yaml` (ingress from component gateway); agent-packs `tenants/tenant-d/pack.yaml` (browser in main + engineering tools.allow).
- Fleet `hub/values.yaml` (`controlApi.sitePublish`), `spokes/example/pulse-values.yaml`; `your-org-content/.github/workflows/publish.yml`, `site/pages/learn/`.

## 9. Plan decisions (WR-D1..WR-D5, defaults proposed)

| # | Decision | Default | Alternative |
|---|---|---|---|
| WR-D1 | Frame or new tab only? | Frame with probe and fallbacks, if spike (a) passes | New tab only (spike fails); the rest of the plan is unchanged |
| WR-D2 | How is the publisher's identity proven to the Control API? | Fresh tenant-realm ID token (step-up sign-in, `nonce`, `auth_time`), verified by the Control API; user stays a tenant end user | Promote publishers to operator `human` principals; rejected: needs operator group, MFA claims and the hub audience for ordinary customers |
| WR-D3 | Who reads the manifests? | Control API with an object-read grant on `website/**` (Terraform, one apply) | Builder posts manifests to the Control API; rejected: adds a credential to the spoke build job |
| WR-D4 | When do flags flip fleet-wide? | After both pilot drills (WR12), spoke by spoke | With the pin; rejected until the drill has run |
| WR-D5 | Does phase 4 run beside phase 2 or after phase 3? | Beside: WR14-WR16 start with phase 2 so the drill spoke is ready when the Pulse page is; WR17 after D11-D13 | Strictly after phase 3; rejected, it delays the customer-facing spokes that have no site today |

## 10. Hand-off brief for the implementing agent

Read the PRD (`docs/prd/pulse-website-review-prd.md`) and this plan first; the decisions in PRD section 10 and section 9 here are accepted as written unless the EPIC card says otherwise. Work card by card in the order of section 4; open one PR per card, tests first, and report on the card.

**Repositories and worktrees.** `brightwire-ai/axle` (services, charts, modules, docs), `your-org/fleet-repo` (values and pins), `your-org/packs-repo` (skills and packs), `brightwire-ai/<slug>-content` (tenant content). Use a detached worktree per PR from `origin/main` (`git worktree add ~/axle-wt-<card> origin/main`); never commit to `main`. Commit and PR attribution lines follow the session's system reminder.

**Tests and checks.** Control API: `cd services/control-api && npm test` (`node --test test/*.test.js`; fakes in `test/fakes.js`, signed-JWT helpers in `test/oidc_helpers.js`). Pulse: `cd services/pulse && npm run typecheck && npm run lint && npm test` (vitest, `lib/__tests__`). Site builder: `cd services/site-builder && node --test test/build.test.js`. Charts: the chart test scripts under `charts/axle-spoke/tests/`, `charts/axle-hub/tests/` and `modules/site/chart/tests/` (bash 5, GNU tools; on a Mac use the Homebrew Cellar binaries). Packs: `tools/validate-pack.py <pack>` and `tools/build-pack.sh --check <pack>`. Axle CI does not run the Node service tests, so a green PR check is not proof; run them locally and paste the summary in the PR.

**Images and pins.** Service images build with Cloud Build from a detached worktree at the merged commit: `gcloud builds submit --project example-project-b --service-account=projects/example-project-b/serviceAccounts/cloud-build@example-project-b.iam.gserviceaccount.com --config services/<svc>/cloudbuild.yaml --substitutions=_TAG=dev-<short>,_REVISION=<sha>,_KMS_KEY=gcpkms://projects/example-project-b/locations/us-central1/keyRings/axle/cryptoKeys/cosign/cryptoKeyVersions/1 .` for `control-api`, `pulse` and `site-builder`; the build's test step runs the service tests first. Charts publish as a timestamped dev prerelease with `ci/push-dev.sh` (`VERSION=0.0.0-dev.<UTC ts> REGISTRY=<oci> FLEET_DIR=<fleet worktree> ci/push-dev.sh axle-spoke site`), which edits the fleet pins; open the fleet PR from that. Digest pins: Control API image in fleet `hub/values.yaml`, Pulse and browser images in `spokes/<slug>/values.yaml`, site-builder digest in `modules/site/chart/values.yaml` (`builder.image`) and the module chart version in fleet `versions.yaml` `modules.site`. Packs: bump `pack.yaml` version, `tools/build-pack.sh`, PR; Cloud Build signs; pin in `spokes/<slug>/values.yaml` `pack`.

**Canary and pilots.** Canary is `tenant-a-energy` (ADR-007): every chart, image and pack change lands there first, then the pilots brightwire (Threads, no Teams, no browser yet) and tenant-d (Teams publisher configured, browser on), then the rest. Argo sync state: `KUBECONFIG=~/.kube/axle-config kubectl -n argocd get applications | grep <slug>`.

**Off limits.** `charts/axle-hub` gateway and agent templates and the hub pack (the hub gateway is being rebuilt); Terraform applies, Secret Manager writes, IAM, DNS, fleet `hub/**` merges and merges of another session's PRs (Casey or the reviewer seat does those; put the exact command on the EPIC card comment for the step and stop). Never put a token in a file, a PR or chat.

**Reporting.** Each card: PR link, test summary, image digest or chart version and fleet PR when applicable, the canary verification evidence named in the card's definition of done, and any deviation from the plan with the reason. Casey-only steps go on the EPIC card as a comment, split into before-merge and after-merge, not into PR descriptions or repo docs. When a card's definition of done cannot be met, say so on the card with what was verified and what was not; do not mark it done.

**Definition of done for the plan.** Phase gates in section 4 all recorded; the WR12 and WR19 drills have request ids, tags, screenshots and timings; the runbook has no step that requires a hub human on the website path; PRD status updated to implemented for phase 1 and S1-S10.
