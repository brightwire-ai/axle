# Pulse Website review: implementation status

| Field | Value |
|---|---|
| Plan | `docs/plan/pulse-website-review-plan.md` v0.3 (merged in #481) |
| PRD | `docs/prd/pulse-website-review-prd.md` v0.5 |
| Board | Planka "Pulse Website review" (EPIC card 1874950619874199032) |
| Started | 2026-09-29 |
| Executor | Claude Code admin seat |

Decisions D1-D14 and WR-D1..WR-D5 are taken as their proposed defaults. This note records the WR01 spikes and is extended card by card until the closeout (WR13).

## WR01 spikes

| Spike | Answer | Evidence | Consequence |
|---|---|---|---|
| (a) The same-site dev cookie reaches a frame from Pulse | Expected yes; confirmed in the WR08 browser matrix | `<slug>-pulse.<domain>` and `site-dev.<slug>.<domain>` share the registrable domain, so `_axle_site` (`SameSite=Lax`) is a first-party cookie inside the frame; neither Chrome's third-party cookie blocking nor Safari ITP applies to same-site subresources. The only blocker is dev's `X-Frame-Options: SAMEORIGIN` | WR-D1 stays "frame with probe and fallbacks"; WR08 repeats the check in Safari and Chrome with a signed-in session |
| (b) next-auth step-up with a caller-chosen `nonce` | **No**, not through next-auth | `@auth/core` 0.41.2 passes its own nonce cookie as `expectedNonce` to `oauth4webapi` `processAuthorizationCodeResponse`; the Keycloak provider's checks are `pkce` and `state`, so the expected nonce is empty and any ID token carrying a `nonce` is refused ("unexpected ID Token nonce claim value") | WR09 runs the step-up as a small Pulse-owned authorization-code flow (`/api/website/stepup/start` and `/callback`, PKCE, state, `prompt=login`, `max_age=0`, `nonce` = the confirmation nonce), with the ID token held in a short-lived sealed cookie until the explicit approve. The `pulse` client's redirect URIs are `https://<slug>-pulse.<domain>/*`, so no realm change is needed. The Control API contract (plan 2.3) is unchanged |
| (c) oauth2-proxy returns to Pulse after sign-in | Expected yes with `whitelist_domains`; confirmed on the canary in WR03 | oauth2-proxy only follows an `rd` to another host when that host is in `whitelist_domains`; the site chart sets none today | WR03 renders the exact Pulse host, never a wildcard |
| (d) The Control API service account cannot read tenant `website/**` objects | Confirmed: no read | `gs://example-project-b-brightwire-docs` IAM has no binding for the control-api GSA (only `content-publisher` and `tenant-example` as object admins, `mail-inbound` as creator) | WR04 adds a conditional `roles/storage.objectViewer` on `website/` objects in `terraform/gcp/modules/identities` |

Observed on brightwire dev at 2026-09-29: the dev manifest (`website/dev/.manifest.json`) carries `builtAt`, `sourceHash`, `target`, `url`, `counts`, `sourcePrefix` and `release: null`, and no git commit, as the plan's baseline states.

Found while surveying for WR16: the tenant-a and brightwire tenant packs deny the `browser` tool to every persona, and only tenant-d allows it (main and engineering). WR16 therefore includes a pack change that allows it for main, engineering and reviewer on the site spokes.

**Correction (2026-10-01).** The WR04 row first said brightwire dev and `main` had "identical files, diverged history". They did not: dev served `site-preview/brightwire` at `165805d0`, a content pull request (a new Learning Hub article and layout changes, 10 files), one commit ahead of and one behind `main`. The dev-preview workflow from content #20 publishes that branch to dev, so dev can show unmerged work; site-publish refuses such a SHA by design.

## Card log

Verified on 2026-09-29 unless marked. "Casey" marks a step this seat could not take; the exact change is on the EPIC card.

| Card | State | PRs | Evidence and notes |
|---|---|---|---|
| WR00 | done | none | Board "Pulse Website review" with the EPIC and WR01-WR19 cards |
| WR01 | done | #516 | (c) re-checked live under WR03; (a) waits for the WR08 browser matrix |
| WR02 | done | #519, #537; pins #533, #538 | Builder dev-5ee7461. tenant-a dev manifest `source.sha` 559b73e equals content `main`; prod keeps `release` and gains `source`. #537 rebuilds once when a manifest predates `checks`: on the canary an unchanged source had skipped the build |
| WR03 | done | #517, #539 | tenant-a: a preflight from the Pulse origin answers 204 with that origin and credentials allowed; another origin gets no CORS headers; a signed-out GET still goes to sign-in; `/oauth2/start?rd=<pulse>/website` is accepted; dev sends `frame-ancestors 'self' <pulse>`; prod still sends `DENY` and `frame-ancestors 'none'`. #539: tenant-d's longer origin overflowed the nginx map bucket (`could not build map_hash`) while the old pod kept serving; fixed and checked with the pinned nginx image |
| WR04 | done | #526, #536; Terraform applied | Eight conditional `objectViewer` bindings on `website/` objects, one per tenant docs bucket. `GET …/site-review` works for tenant-a, brightwire and tenant-d from each tenant token: real dev and prod manifests, live tag, candidate routes and PRs, publishers. Another tenant's token gets 403. Warm call 68 ms, cold 5.3 s. `prod.verify` fetches the public manifest and passes on all three. brightwire reported `stale` because its dev build came from 165805d on `site-preview/brightwire`, not on content `main` (see the correction above) |
| WR05 | done | #520, #548, #551, #583 | Live on 2026-09-30: request `d5bb88a7` was approved by `casey@brightwire.ai` through the Pulse step-up (`request.publisher-confirmation` 17:12:58Z, `request.approved` 17:13:12Z with `kind: tenant-user, channel: pulse`, build `5ef94bb24275`), then `site.published` and the tag `site-v9292445e-…` |
| WR06 | done | earlier change | `controlApi.sitePublish` for brightwire and tenant-a (casey@brightwire.ai) and the `pulse` block on all three; control-api dev-5ee7461; site preview values and the Pulse flag on the three spokes. The ADR-008 session then pinned control-api dev-cb40168, which includes all of this plus `sitePublishGate: open` |
| WR07-WR11 | done | #522, #532, #536, #541, #548, #551, #583; | Casey used the page in the browser on 2026-09-30 and published from it. #548: the page explains a dev preview that is not on main and stops offering to publish it; #551: a stuck request for an older commit no longer blocks a new one; #583: withdraw a stale request, 15 s poll while one waits. Pulse dev-96edf41 on all three spokes (2026-10-01) |
| WR12 | brightwire done; tenant-d and negative cases open | | **brightwire:** after content #22 merged, release `9292445e` approved in Pulse and live on brightwire.ai at 17:15Z 2026-09-30 (prod manifest `release.tag` matches). **Negative case seen live:** the first attempt (request `24bc0ebe`, 11:26Z) asked to publish `165805d0`, which dev served from `site-preview/brightwire` (content #22, unmerged at the time); the Control API set `needs-human` ("not on main … diverged") and no approval ran. The request was rejected as superseded at 15:36Z. **Open:** the same approval on tenant-d (publisher `Casey@tenant-d.com`), and a non-publisher and an expired sign-in tried live (unit tests in #520 cover both) |
| WR13 | open | | Closes after WR12 and WR19 |
| WR14 | builder and fleet halves done; content CODEOWNERS Casey | #523 | `controlApi.reviewer.tenantAutoMerge.paths` is `["wiki/**", "site/**"]` (Casey, 2026-09-30). your-org-content `.github/CODEOWNERS` still lists the four `/site/...` lines, which only matter once branch protection requires code-owner reviews |
| WR15 | deployed; media drill moves to WR19 | #521; | control-api and runner dev-393793d; `runners.tenantOps` includes `fetch`. The spoke agents run the drill in WR19 |
| WR16 | done except the EC reviewer overlay | #525; agent-packs #116; | Browser on brightwire; the bypass is scoped to the tenant namespace; `browser.ssrfPolicy` names only the dev host. From each gateway pod the browser sidecar screenshots dev in-cluster at 1280 and 390 px on tenant-a, brightwire and tenant-d with no console errors, reads `/.manifest.json`, and cannot reach `site-prod` (timeout). The public dev hosts still redirect to sign-in; tenant-d's dev is public by Casey's earlier choice. The live EC reviewer overlay still lacks `browser` because the overlay seed only applies on a fresh volume; this seat was refused editing it in the running gateway |
| WR17 | deployed; waits for the delegation entry and a drill spoke | #528 | `module-optin` site provisions end to end once `site` is in fleet `policies/delegation.yaml` |
| WR18 | done | #520 | Every site spoke (tenant-a, brightwire, tenant-d) lists a publisher and the `pulse` block; the needs-human note points to Pulse |
| WR19 | skill done; drill waits for WR17 | agent-packs #128; | site-authoring 2.0.0 (12 eval cases) on tenant-a 0.1.12, brightwire 0.1.22 and tenant-d 0.2.22 |

## Incidents during the rollout

- tenant-a dev returned 503 for about 15 minutes after its site pod was replaced at 18:47Z. The load balancer never health-checked the new endpoint (`failed_to_connect_to_backend`); a second rollout re-attached it. The chart was not the cause: the network policies match brightwire's.
- tenant-d's site Application had been stuck in one sync since 2026-09-28 22:09Z, with no wave after -10 ever running. It was terminated; the next sync hit the #539 nginx error on the new pod and was terminated again after the fix.
- Homebrew `node@22` on the admin Mac broke mid-session (missing `libsimdjson.29.dylib`); local tests ran on node 26.
