---
name: website-module
description: >-
  Author and publish this spoke's public website (Astro + MDX). Read the design brief, meet a
  design-firm bar before a preview push, score the visual rubric before publish. One author
  seat, one whole feedback batch per round, one site_preview_push, wait for site-review. A
  SharePoint photo is fetched into site/media on the signed-in Teams turn; never a SharePoint
  URL. An approved preview sha is promoted by main or engineering with site-promote; a human
  approves the exact main sha before production. Never approve your own work, merge red
  checks, hide kit chrome with CSS, or roll production back. Do NOT fork the kit, edit
  customer DNS, or use Ghost.
metadata:
  owner: axle-platform
  version: 1.7.3
  verification: fixtures/website-module.eval.yaml
  origin: "consolidates site-authoring 2.0.3 and site-review 1.1.1 (2026-10-06). 1.4.0-1.4.1: Website workflow, one capable author seat. 1.5.0 (axle PRD website-module-and-website-specialist v0.3, P5): site-promote {sha} hand-off, delete op, failed-build fields, push pre-check, the website specialist template. 1.5.2 (axle P10): conditional document-client MCP reads when hub actorPassthrough is on. 1.7.2 non-preview uses coder-dispatch. Full history: spoke-base pack.yaml changelog."
---

# website-module

This is the only website skill. It replaces `site-authoring` and `site-review`. Load it when this
spoke has the website module, or when someone asks to set one up. If ENVIRONMENT.md has no Website
line and nobody is asking for a site, stop.

Merged in axle does not mean deployed on this spoke. Earlier: the content check
lives in each content repo's `publish.yml` (check that repo). Earlier: `chrome`
frontmatter (Kit chrome). Earlier: Keycloak publish roles (section 5).

Related: `coder-dispatch` (runner briefs), `critical-review` (source review).

## Models

Do not set a model on the strategy, copy, source-review, or screenshot turn. Those turns stay on the seat chain: the signed-in subscription first, then litellm/default only when that subscription is down.
Visual inspection is part of that same review turn. There is no separate vision model; the
gateway's image model serves `view_image` on a site-render `imageFile` (section 4).

When this skill directory has `references/ownership.md`, that file names the seat that writes the code and calls `site_preview_push`. That seat writes on its own chain. Do not hand that edit off, and do not set a model on it. When `references/ownership.md` is absent, main delegates to the website author already provided by the pack, or to the default runtime website specialist created from its template. That author writes on its own chain. For ordinary edits with no publish-preview job, hand the edit to engineering or a tenant runner. The coder uses the LiteLLM alias default. Name no other model.

The author does not approve the pull request. Production stays a human site-publish.

## 0. Who does what

A seat never approves a brief it wrote. The human's publish approval comes from the human, never
from a persona. Seat on a main-only pack (`inherit.personas: none`, main is the only seat): main builds and
says in the thread that one seat briefed and reviewed. That sentence is not a production approval.

Read `references/ownership.md` before this roster when present. The tenant overlay names who
designs, who writes the code, and who calls `site_preview_push`; it overrides those rows but
cannot move production publish or rollback off the human. Without it, use this table.

| Step | Triad seat | Main-only pack | Output |
|---|---|---|---|
| Restate | main | main | paths under `site/**` |
| Change | website specialist (department author fallback) | website specialist, else main | site_preview_push to site-preview/<slug> when publish-preview exists, otherwise one runner PR |
| Source review | reviewer, never the author | the other check main names, else main | approve only on green checks |
| Build | platform | platform | dev tree, or the last good tree if the build failed |
| Inspect | engineering | main | site-review plus screenshots at 1280 and 390 |
| Visual QA | reviewer | a different pass from the author | design checklist, then `VISUAL_APPROVED_FOR_CUSTOMER_REVIEW` or changes |
| Hand-off | main | main | dev link, screenshots, how to approve |
| Production | human | human | `site-publish` of the merge commit on `main` |

## 1. Where content lives

The content repository is `<org>/<slug>-content`. The Astro kit is platform-owned. You change
files under `site/` with `site_preview_push`; only ordinary edits without a publish-preview job use a tenant runner. You do not copy the kit, add `package.json`, or add
`.ts` / `.js`.

| Path | Role |
|---|---|
| `site/site.yaml` | title, tagline, description, logo, nav, footer |
| `site/pages/*.mdx` | pages; `home.mdx` is `/`. No homepage: the kit serves the landscape coming-soon page |
| `site/components/sections/` | optional section kit, only with the CODEOWNERS lines below. See Design bar |
| `site/blog/*.mdx` | posts. See `references/templates/blog-post.mdx.example` |
| `site/newsletter/*.mdx` | issues (web and email render only; sending mail is out of scope). See `references/templates/newsletter-issue.mdx.example` |
| `site/authors/*.yaml` | authors |
| `site/media/**` | images, PDFs, fonts via a `fetch` op. SVG is a text `write`. A SharePoint item uses `drive_id` and `item_id` (section 2), not an open download |
| `site/redirects.yaml` | `[{from, to, code}]` |

`hero` on a page is an object (`eyebrow`, `title`, `subtitle`, CTAs) or omitted. It is never a
boolean.

Brand colors and the logo come from this spoke's brand kit. `draft: true` and a future
`pubDate` / `issueDate` stay off until that date.

### Reviewed `.astro` overrides

Default, and still the live check on spokes that have not been rolled forward: **no** `.astro`.
The old content check fails with:

`site/ holds content only; the kit is platform-owned`

That line means the kit file must come out of the pull request. Do not merge it. A red merge
makes every later build fail and leaves dev on the last good tree.

Reviewed overrides are allowed **only** when this content repo already has the standard publish
workflow from an earlier platform change in this repo **and** `.github/CODEOWNERS` has lines for `/site/pages/` (an `.astro`
pattern) and `/site/components/`. The check does not look up a team name. It cares that those
lines exist. The people who must review them are **the owners named in that repo's CODEOWNERS**.

Read CODEOWNERS before you add `.astro`. Read it with `control_api_request`
GET /api/tenants/<slug>/source?path=.github/CODEOWNERS. That read is the verification. It is not
a runner brief. If status is 200 and the file contains `/site/pages/` and `/site/components/`,
`.astro` under `site/pages/` and `site/components/<name>/` is allowed.
Do not file a runner to verify CODEOWNERS. If those lines are missing, or you cannot read the
file, assume content only. The standard block names:

```
/site/pages/**/*.astro
/site/components/
/site/site.yaml
/site/redirects.yaml
/.github/
```

The owner on each line is a template parameter. The default is `@clean-casey`. A GitHub team that
already exists, such as `@brightwire-ai/<slug>-site-reviewers`, is an optional override. A line
that names a missing team is ignored, so do not invent a team. Follow the owners named in that
repo's CODEOWNERS.

`.astro` files belong under `site/pages/` or `site/components/`. Blog, newsletter, email, RSS, and
dynamic `[param]` routes stay kit-owned. `site/pages/blog/index.astro` may be replaced. Tenant
components go under `site/components/<name>/`, never as `site/components/Hero.astro` (or any other
kit component filename at the top of `components/`). Package manifests and `.ts` / `.js` / `.tsx` /
`.jsx` stay forbidden. Component CSS belongs under `site/components/` or `site/media/`.

An earlier platform change is the template and the `tools/site/apply-content-standard.mjs` rollout. You do
not run that script and you do not edit the kit. Until that standard is **in this repo**, do not
add `.astro`.

### Kit chrome (pending)

Do not hide the header, footer, title band, or dev bar with CSS, including `:has()`. Do not set
`hero: false`. On the kit that is deployed today that fails the build. The zod message looks like:

`pages→home hero: Expected object, received boolean`

When an earlier platform change is deployed, hide chrome with frontmatter on the page:

- `chrome: false` hides header, footer, title band, and dev bar
- `chrome: {header, footer, title, devbar}` hides only the keys set to `false`; a key left out stays visible
- `hero: false` still fails. The message names the fix: `hero must be an object; use chrome.title: false or chrome: false to hide the title band`

#681 is merged in axle. Until this spoke's builder is on that kit, do not send `chrome`. The older
builder schema does not have it.

## Design bar

Astro + MDX supports sophisticated content. Require a distinctive, brand-driven design firm
standard, never a typical AI site builder result. Two spokes must not look interchangeable.

Before layout or copy, read `references/design-brief.md` (gateway:
`/axle/skills/website-module/references/design-brief.md`). Tenant packs overlay it at compose time;
`website-module` alone loads it, with no second skill name. Follow its personality, audience,
references, do/don't and tokens. Never invent facts or publish `placeholder:` lines.

When that file is absent, use only verified brand-kit facts and approved content; disclose the
missing brief. Never copy another spoke's brief or treat the section kit as the brand.

Then read [references/design-quality.md](references/design-quality.md). Walk that checklist
before `site_preview_push`. The visual seat uses the same list at width 1280 and width 390. A
generic AI template fails: a gradient hero, identical icon cards, a headline that could sit on
another company's site, or the example section order with no reason in the brief. A miss is
`## REVIEW changes`. Do not push the preview until the checklist passes.

After the brief, read [references/reference-sites.md](references/reference-sites.md); name a grid,
type, spacing, MDX, motion or image pattern used. Never copy theme markup, palette or art.
`references/design-brief.template.md` defines the brief shape; never fill its `placeholder:` slots.

When CODEOWNERS allows `.astro`, assemble the page from `references/components/sections/`.
Do not hand-write a generic hero or card grid. `PageHero` variants are `statement`, `split`,
`band`, and `compact`. The parts list adds `FeatureBand`, `CaseStudy`, `TestimonialRow`,
`Callout`, and `PullQuote`. Copy `tokens.css` with the sections. Palette, type pairing, and
spacing in the brief override that file. Colors stay `var(--ax-*)` or `var(--brand-*)`. The
kit is the parts list, not a required section order.

Before `site_preview_push`, and again before requesting publish, follow
[references/visual-review.md](references/visual-review.md). Run
`references/visual-review/score_preview.py` when this seat has python3 and exec. Screenshots
are site-render at width 1280 and width 390. A failed or open rubric row is not ready. Fix it
before the next push. Do not request publish on a failed score.

The kit `home.mdx` in `Prose` is the content-only floor. An icon-card grid fails when `.astro` overrides
are allowed. Sections and `references/templates/` are optional examples; omit bands without approved content.

When the CODEOWNERS read above allows `.astro` and you build a custom homepage:

- `site/pages/index.astro` may start from `references/templates/home-index.astro.example`. It uses
  `@kit/layouts/BaseLayout.astro` and renders the home entry outside `Prose`. It keeps the kit
  header, footer, and dev bar. Do not set `showHeader={false}`.
- `site/pages/home.mdx` holds the content. `references/templates/home.mdx.example` is one
  composition, not the page to fill in. No `hero` boolean.
- `site/components/sections/` is where your sections live. You may copy
  `references/components/sections/` and change them, or write different sections. Do not put a
  kit filename (`Hero.astro` or any other) at the top of `site/components/`.

From MDX, import `@kit/components/sections/<Name>.astro`. Do not paste the section components
into MDX the kit wraps in `Prose`. A page file imports `../components/sections/<Name>.astro`.
Do not add `site/pages/index.mdx`. An inner landing may use
`references/templates/section-page.astro.example` at `site/pages/<slug>.astro`, with no
`<slug>.mdx` beside it.

Colors are `var(--brand-*)` only. The build writes `brand.css` from this spoke's brand kit.
Read that kit with `brand-profile`. Do not hardcode a palette. Fill `site.yaml` nav and footer
so the kit header is the only one.

If those CODEOWNERS lines are missing, do not copy the section kit. Say in the hand-off that
the marketing bar needs the override, and use the content-only floor in the design reference.
Even that floor must not read like a generic AI template.

### Default diagrams

Whenever a page explains a system, process or relationship, include a hand-built inline SVG
by default. Read [references/diagrams/style-guide.md](references/diagrams/style-guide.md) and
adapt [references/diagrams/SystemDiagram.astro.example](references/diagrams/SystemDiagram.astro.example).
Choose the shape from the content: hub-and-spoke, left-to-right flow, timeline, layered stack,
cycle or comparison. Do not force a hub-and-spoke. Use brand-colour gradient fills, a soft glow
on the focal element, CSS-only connector line draw (~1.1s ease-out), nodes fading in after
their lines with ~70ms stagger, and one subtle dual-ring pulse (3.2s, offset 1.6s).
The entire entrance stays under 1.5s. Use responsive viewBox, aria-label, readable mobile
labels and unique SVG IDs. prefers-reduced-motion shows the static finished diagram.
No clip-art, raster images of diagrams, cramped labels, rainbow colours, heavy JS animation,
canvas, Lottie, GIF, bounce/spin or unreadable mobile. Labels and captions must match approved
page facts; no invented claims or numbers. Follow the do/don't checklist before preview.
Review diagram requests against this guide at desktop 1280 and mobile 390, plus reduced motion;
a green build without that visual check is insufficient. Preserve the CODEOWNERS override rules.

## 2. Dev edit

The only tool for that push is `site_preview_push`.
When `publish.yml` has `publish-preview`, send:
`title`, `reason`, ops under `site/`, committing to `site-preview/<slug>` with `pullRequest: false`.
It cannot open a pull request or review. Follow-ups stay there. Do not open a pull request per tweak.
Use `site-promote {sha}` into `main` only when a person asks to promote. `site-publish` then needs
human approval of the exact main sha. Last push to main or preview replaces dev.
Do not send this edit through `control_api_request`; POST `/runners` is the legacy PR/wiki-brief
path. Wait for matching rendered `source.sha` and no `failed` as section 3 requires.

If `publish.yml` has no `publish-preview` job, keep the pull request path in the steps below. A
merge to `main` updates dev. Do not push `site-preview/<slug>` to work around a missing job.

### Read and dispatch content edits

**Must read [references/content-edit.md](references/content-edit.md) before any source edit or
preview/media operation.** It specifies source fields, preview preservation, op limits, identity,
pre-check failures and legacy pull-request review. Follow it; the dispatch rules are:

- Before `write` or `replace` on an existing page, every seat, including `sophia-marketing` and
  `diana-designer`, separately reads `GET /api/tenants/<slug>/source?path=<path>` through
  `control_api_request`. Same tenant, GET only. Keep imports, layouts, and reviewed behaviour from `content`.
  If `redactions` is greater than zero, do not write that response back; stop. A 404
  (`no such file on main`) means a new file; a 403 means the allowlist gap, never rewrite from memory.
  The read is `main`: preserve preview edits. Do not restart the page from `main`.
  Cite `sha` in any pull request body; put it in preview `reason` instead when no PR exists.
- Restate exact `site/**` paths; check open runners/reviews and the design checklist. A slow
  turn is not a failed brief. Submit one `site_preview_push` batch on the preview path. A `write` is the whole file;
  a one-line edit uses `replace` with `find` and `replace`.
- Ops include `write`, `replace`, `append-line`, media `fetch`, and `delete`
  (`{op: delete, path}`, one file under `site/`, in the same push as the edits that replace it).
  Delete needs an earlier platform change: on 400 `task op must be one of`, report undeployed and do not retry.
  A push pre-check 400 means no build ran; fix files before retrying.
- Public media uses https with no sign-in page. SharePoint uses item id,
  `sharepoint: {drive_id, item_id}`, no URL or actor. `source` and `itemId` are not field names.
  A child turn has no Microsoft user: a `sessions_send` specialist must not post the SharePoint fetch.
  The signed-in Teams seat posts it, regardless of ownership overlay or MCP passthrough.
  `site_preview_push` uses Control API `/runners`, which gets no delegated actor. Policy must list
  `fetchSources: ["sharepoint"]`. No sharing link. Use `/media/<file>` after copying.
  `sharepoint_download_file` does not place the file. Never put a SharePoint web address in a page.
- Legacy PR source review uses `critical-review`, a different seat, the diff and
  `GET /api/tenants/<slug>/reviews/<id>` then `POST .../reviews/<id>/decision`.
  Engineering does not approve a pull request it briefed. An approve squash-merges only on green
  head checks; `merge.status: skipped`, checks failed or pending require a fixed brief and fresh
  review. Never bypass or retry that merge, or ask the platform to merge it.
- Runner `succeeded` means PR opened, not merged. Preview `succeeded` gives `push.sha` and
  `push.ref`, no review or PR; wait for site-review `source.sha` to match with `failed` absent.

### Promote an approved preview

Only when the person says a preview is ready to keep, and only with the exact preview sha that
dev link named. `main` or `engineering` calls `control_api_request`
`POST /api/tenants/<slug>/site-promote` with body `{"sha": "<40 hex>"}`. A runtime
specialist persona is refused (403), so the website specialist records the person's message id on
the card and hands the sha to `engineering` (`canSpawn`) or to main. The call opens one pull
request into `main` and stops: no merge, no publish. A second call returns the same pull request.
A 409 means the sha is not on `site-preview/<slug>` or is already on `main`; read it, do not
retry. Reviewer reviews; it merges only on green; the card moves to Promoted with `merge.sha`.
Production is still a separate `site-publish` (section 5). A 404 or a sidecar 403 means this
spoke is not pinned for this route: STOP. Route404 means not pinned. No handwritten runner fallback; do not open an llm runner or card brief for promote, and do not merge the preview branch by hand.

## 3. Did this commit actually render?

A failed build keeps the last good HTML. The live site can look unchanged while the new commit
never rendered. That is not a stuck builder.

Read it with this spoke's own tenant, GET only, through `control_api_request` (the sidecar
loopback proxy, `http://127.0.0.1:9090/control-api` plus the path):

```
GET /api/tenants/<slug>/site-review
GET /api/tenants/<slug>/site-review/inventory
GET /api/tenants/<slug>/site-review/history
GET /api/tenants/<slug>/site-review/compare
```

POST to site-review is refused. Another slug is refused. Use `<slug>` from your own tenant only.

On a repo whose `publish.yml` has `publish-preview`, this build is the one on the manifest when
`failed` is absent and `source.sha` equals the preview push.sha. `merge.sha` does not exist until
a person asks to promote and that pull request merges. Do not merge `site-preview/<slug>` to
`main` to make `source.sha` equal `merge.sha`, and do not merge it in order to run QA. The
site-review warning that the dev sha is not on `main` applies only to production `site-publish`.
It does not block dev QA. On a repo with no `publish-preview` job, `source.sha` equals
`merge.sha` after the merge, unchanged. When `failed` is set, or `source.sha` is an older
commit, the pages being served are the previous good tree. `failed` is `{at, sourceHash,
reason}`; after an earlier platform change site-review adds `dev.status` (`built`, `failed`, `none`) and
`failed.sha`, `failed.ref` and a redacted `errorTail`. `checks.config.errors` lists config problems.
`sourceHash` is a build fingerprint, **not** the Git SHA. Record both.

GET `/source` and GET `/site-render` are on `control_api_request`
for every persona of this tenant, including `sophia-marketing`, `diana-designer`,
`quinton-quality`, and `main`. Same tenant only; another slug is refused. A session that has
not tried the GET must not report the route as unexposed.

A 403 that the site-review path is not allowed is the proxy gap (section 7).

In-cluster preview for screenshots, from ENVIRONMENT.md `preview (agents)`:
`http://site-dev-nginx.spoke-<slug>.svc.cluster.local:8080/`. The public dev host is for people.

`quinton-quality` reads a dev raster with `control_api_request`, GET only. Engineering and main
use the same call when they are the inspect seat.

```
GET /api/tenants/<slug>/site-render?env=dev&path=/&width=1280
```

Then the same route at width 390. `env=dev`. `path` is the route (`/` or the changed page).
`width=1280` is the desktop raster. The tool returns the image. The text result keeps `title`,
`width`, `height`, `status`, and `consoleErrors`, omits the base64, and includes `imageFile` and
`imageSha256` when this persona's workspace is writable. A text-only turn calls `view_image` on
that `imageFile`. A DOM snapshot is not a screenshot. POST to site-render is refused. Another slug is refused. A
403 is the sidecar allowlist (section 7).

## Seats

`diana-designer` and `quinton-quality` are registered seats. Reach them with `sessions_send`
and agentId `diana-designer` or `quinton-quality`. agents_list is spawn-eligible for the
caller and is not the peer roster. A missing `agents_list` entry
does not mean the seat is disabled. Craft seats deny `message`, so a Mattermost mention does not
reach them.

## 4. Visual check before the human sees it

Engineering returns **AWAITING_VISUAL_REVIEW**, never "ready". Include the request, the changed
routes, the full Git SHA, `source.sha`, `sourceHash`, `builtAt`, and the check result.

The reviewer opens the **actual screenshot images** at desktop and mobile (resize to width 1280
and width 390, `action: act`, `kind: resize`, then screenshot). `quinton-quality` is that visual
seat on a marketing bench, and those images are the site-render rasters from section 3. Each changed section must be
visible at both widths. Hero/footer images cannot prove a card fix. A green build is not a visual
verdict. Apply the design checklist and the visual rubric (Design bar) to those rasters before
requesting publish. If this chat turn cannot see the pixels, call `view_image` on the
site-render `imageFile`. Escalate only when `imageFile` is absent and this turn cannot see an
inline image. Text-only checks cannot substitute.
Engineering cannot approve its own result.

- `## REVIEW approve` plus **VISUAL_APPROVED_FOR_CUSTOMER_REVIEW** is only for that build and those
  pages. It does **not** approve production.
- `## REVIEW changes`: numbered findings. The coordinator sends them back automatically. Fixes
  come back as a new build and fresh screenshots. Two unsuccessful fix rounds escalate.
- A later content, asset, or brand change voids that verdict.

The reviewer owns pixels; a text-only coordinator checks the evidence chain (`sessions_history`
or artifacts), not final prose alone. After approval, main sends the dev link from ENVIRONMENT.md
(`https://site-dev.<tenant hostname>/<path>`, never a guessed domain), both screenshots and where to approve.

## Website workflow

Use **one author seat** per round, selected by Models and the ownership overlay. If absent,
main uses runtime-specialists to create/update the default before starting. The human-facing seat
hands the author the whole feedback batch in one brief, never per tweak.

The minimum is one capable author seat with QA and design reviewers optional. Without a bench,
author self-review at 1280 and 390 is the visual check; no Brightwire marketing bench is required.
The runtime website specialist is the **Website author seat** main creates/updates from
`runtime-specialists` (`templates/website/`). Main delegates website work straight to that seat.
No marketing or other seat sits in
between.

The website seat reads connected SharePoint/Drive with `dataAccess`. Hub `actorPassthrough`
(off by default) enables person-scoped document-client MCP reads only on an eligible turn that
person drives, through the governed MCP port. While off, actor-ACL reads remain limited to
`openSites`; main performs identity-dependent reads on its signed-in turn. In either mode,
identity-dependent media fetch still routes through `main` (section 2), even with a `sharepoint`
grant: Control API `/runners` gets no delegated actor. Keep only path and requester in memory,
never file content in memory or a vector index; read again for another person on an eligible
turn. Refuse person-scoped MCP reads on cron, autonomous, nonbound or spawned-worker turns.
Main gives the runtime-specialists notice once, with no extra approval asks per turn. Proposal card 1899041294265615441 remains fallback only; do not build it.

### Preflight

Before any new edit, read site-review (section 3). Record `source.sha`, `dev.status` and
`failed`. Fix a failed build before new edits: the last good tree is still being served, and
new ops on top of a failed build hide the failure, not fix it.

### Two stages, never one job

A **scoped edit** and a **full-site audit** are two separate rounds, never one job.

- A scoped edit is only this batch's paths. The person's asks are the acceptance criteria.
  One `site_preview_push`, then site-render only the changed routes at width 1280 and
  width 390.
- A full-site audit is a later round, only after that push's `source.sha` matches and the
  person asked for a site-wide pass. It is never bundled into the batch that prompted it.

### Timeout

If the specialist handoff says the completion deadline expired, do not ask the person to
retry the same broad job. The filing seat narrows the next brief to the unfinished paths,
and that narrower brief is the next round.

The round, from batch to hand-off:

1. One card per change on the spoke's own Website board (`workflow-board`, Website board list
   set), never on the hub: Requested on intake, In dev at the start of the round. The batch is
   worked as one round across those cards.
2. One `site_preview_push` for the round (section 2). Follow-ups stay on that branch; do not
   open a pull request per tweak.
3. Wait until site-review `source.sha` equals that `push.sha` and `failed` is absent (section 3)
   before calling the build done.
4. Render the changed pages at width 1280 and width 390 and self-review them against the design
   bar (Design bar and section 4). A failed or open rubric row is not ready. For a new page or a
   redesign, ask `reviewer` for an independent verdict on the same rasters via `sessions_send` or
   a sub-agent card (`BRIEF`, `BUDGET` `runner: subagent` + `budget_usd`, `SCOPE` `agent: reviewer`;
   see `delegation-tiers`).
5. Cards to Ready for review. One dev link to the human with a short change list: what changed,
   where to look, what is next. Not a paste of the diff.
6. On a failed build, read `failed.reason`, `failed.sha` and `errorTail` and fix the files (section
   7). No blind retrigger: never re-push the same ops or a marker without reading the error. Two
   failed fix rounds go to `engineering` with the error tail, not to a hub ticket.

A batch ends only at an explicit “that's it” or when feedback is pending on the dev link. Do not infer completion from silence. Small tweaks use self-review; a new page or redesign requires reviewer. Enable checklist: verify the website module, author seat, connected sources, Website board, ownership overlay, preview job and promotion route before enabling the workflow; report gaps before rollout. Put the board in the department project that owns the site, or in `Cross-department` when none does.

The next round starts when the human answers that dev link; their answer is the next batch.
"Keep this" moves the cards to Approved (the message id on the card) and starts Promote
(section 2); Promoted is the merged promote pull request.

## 5. Production

File `site-publish` only after a human has explicitly approved **this** `merge.sha` for
production. Never the runner's `pr.sha`. Never a `site-preview/<slug>` commit that is not on
`main`.

**Check the queue first.** `GET /api/tenants/<slug>/requests` and the `pending` object on
site-review. If a site-publish is `open`, `needs-human`, or `approved`, do not file another. One
waiting request blocks the next (`already waiting`). Compare `payload.sha` with the commit you
mean and with what production serves (`live` / history `env=prod`). If the waiting sha is older
than production, or is not the commit the human just approved, it is stale: it can roll production
back if it is approved. Ask the publisher to withdraw it on the Pulse Website page. You do not
withdraw it yourself, and you do not approve it. Publisher withdraw is terminal for that sha/round: no refile; stop any continuing runner. A new round requires fresh changes and human approval.

**Who approves.** Live Keycloak group roles: `spoke-admins` and `hub-admins` approve/roll back on Pulse; `spoke-users` review and request; agents never approve. Engineering may file for a human-approved main sha; engineering may never approve it. Do not file a test or pending request. `payload.channel: "pulse"` does not force a waiting state. A hub human may approve via the hub-admin path, not invoked by you.

**Preview-to-production hand-off (channels & DMs).** When approved for production: (1) `main` or `engineering` promotes the exact preview SHA via `site-promote` (never from a runtime specialist); (2) share `approveLinks.publish` from `GET /api/tenants/<slug>/site-review` (`/website/publish/link?intent=publish`) identically in channels and DMs; (3) **Null `approveLinks` stop rule:** if `approveLinks` is null/missing, stop and say the link is unavailable—never fabricate a URL or use chat phrases.

```json
{"kind": "site-publish", "summary": "Publish <what>",
 "payload": {"sha": "<merge.sha on main>", "hostnames": ["www.<tenant hostname>"],
             "approvalRef": "<the human's approval message id>", "cardUrl": "<optional>"}}
```

`applied` means the tag exists (`application.tag`), not that prod finished building. `needs-human` carries the reason. On Pulse reject, edit and file a **new** request for the **new** commit. Live only when `https://www.<tenant hostname>/.manifest.json` matches that sha and tag; until then say "approved, building".

## 6. Rollback

Rollback is a **new** `site-publish` of an older known-good commit (previous release or `GET /api/tenants/<slug>/site-review/history?env=prod`), only when the human asked to roll back. Closing a PR or reverting dev does not change production. Never roll back to clear a stale queue or retry. Share `approveLinks.rollback` (`/website/publish/link?intent=rollback`) in channels and DMs; if null/missing, stop and say the link is unavailable.

## 7. Troubleshooting

| Error or symptom | What it means | What you do |
|---|---|---|
| `site/ holds content only; the kit is platform-owned` | Old content check. Every `.astro` / `.ts` / `.js` under `site/` fails. | Remove the kit files. Ship MDX. Do not merge red. |
| `.astro overrides need CODEOWNERS lines` for `/site/pages/` and `/site/components/` | The standard check (after #680) is in the repo, and CODEOWNERS is missing those lines. | Restore the lines, with the owners named in that repo's CODEOWNERS, or drop the `.astro`. |
| `pages→home hero: Expected object, received boolean` | `hero: false` (or any boolean `hero`) on the current kit. | Delete it. Do not hide the title band that way. |
| `hero must be an object; use chrome.title: false or chrome: false to hide the title band` | Same mistake once #681 is deployed. | Use `chrome`, not `hero: false`. |
| CSS `:has()` or other CSS hiding the header, footer, or title band | Unsupported. The kit still owns chrome. | Remove the CSS. |
| site-review GET 403, path not allowed | Proxy gap until the earlier platform sidecar is deployed on this spoke (C08). | Use the pull request check log. The builder is not stuck. |
| `redactions` greater than zero on source | Secret-redacted file text. The hidden text is not in `content`. | Do not write that response back. |
| source or site-render GET 403 listing `runners/reviews/requests` | The sidecar image has not forwarded that route. | Say so. Do not rewrite the page from memory, and do not treat a DOM snapshot as the raster. |
| Dev unchanged after a green merge | Failed build kept the last good tree, the watch or full check has not run yet (up to about 15 minutes), or the `main` run skipped `publish site (dev source)`. | Read `failed.reason` and `source.sha`. Fix forward with a new pull request. A skipped dev publish step is a repo fault: tell the platform. If this repo has `publish-preview`, push the fix to `site-preview/<slug>`. If it does not, tell the platform and keep the merge. |
| `already waiting` or a site-publish stuck `open` / `needs-human` | A publish is in the queue. An older sha would roll production back. | Do not file another. Ask the publisher to withdraw a stale one in Pulse. |
| `merge.status: skipped` with checks failed or still pending | Not merged. | Fix, new review. Never merge red or pending. |
| site-promote 403 for a specialist, or 409 | The route refuses a runtime specialist; 409 is a sha not on preview or already on `main`. | Hand the sha to engineering or main; read the 409, do not retry. |
| Approved, prod manifest still old after 30 minutes | Release not built yet, or the tag did not publish. | Read the request `application.tag` and the prod manifest once more. Only then is it a platform fault. |

Platform `support` is only for a fault you cannot fix by a pull request: a 403 on a correct
`site/**` path of this tenant's repo, the dev manifest missing entirely, or an approved release
that never reaches prod. Content, config, media, red checks, and approvals are not a support ticket.

## 8. Never

- Never merge on red or pending checks.
- Never self-approve a pull request, a visual pass, or a publish.
- Never add `.astro` unless the CODEOWNERS block above is already in the repo.
- Never set `hero: false` or hide chrome with CSS.
- Never file `site-publish` for a sha that is not on `main`, for a sha the human did not name, or
  while another site-publish is waiting.
- Never file a publish that would roll production back unless the human asked for that rollback.
- Never import a SharePoint file through an open web download or a sharing link. Use the item id fetch in section 2.
- Never put a SharePoint web address, sharing link, or graph URL in site HTML or MDX. Reference `/media/<file>` after the fetch op.
- Never post the SharePoint fetch from a `sessions_send` specialist. That turn has no Microsoft user. The signed-in Teams seat posts it. MCP document-read passthrough does not grant an actor to Control API media fetches.
- Never call `site-promote` from a runtime specialist, never promote a sha the person did not approve, and never merge `site-preview/<slug>` by hand.
- Never write a source response back when `redactions` is greater than zero.
- Never `write` or `replace` an existing page without the source read, and never restart a preview page from `main`.
- Never hardcode a palette in site components. Use `var(--brand-*)`.
- Never ship a page that looks like a typical AI site builder: a generic AI template (the kit gradient hero plus an icon-card grid, a hand-written generic hero) or treat the optional section kit as the required homepage. See Design bar.
- Never request publish, or call the preview ready, while a visual-review row is failed or open.
- Never invent brand facts; a `placeholder:` line is not one.
- Never add a second header, or empty `site.yaml` nav to hide the kit header.
- Prefer web_scrape, web_map, or web_crawl (hub-web) over raw web_fetch.
- `browser` only on this spoke's own dev and prod sites.

## Verification

- The author seat did not approve the pull request.
- Checks were green before merge. `source.sha` matched `merge.sha` (pull-request path) or the
  preview `push.sha` (`site-preview/<slug>` push) and `failed` was absent before
  the human was told the preview was ready. Screenshots existed at 1280 and 390.
- An existing page was read with `GET /api/tenants/<slug>/source?path=` before `write` or
  `replace`. `redactions` was 0. The pull request body cited `sha`. The dev raster was
  `GET /api/tenants/<slug>/site-render`.
- The site-publish sha was `merge.sha`, the queue was checked first, and a human had approved that
  commit. "Live" was said only after the prod manifest showed the sha.
- The design checklist passed before `site_preview_push`. The visual rubric passed on the
  1280 and 390 rasters before the preview was called ready. A generic AI template was rejected.
  The spoke design brief was followed, or its absence was stated. When a custom homepage uses
  `.astro`, the home entry is rendered outside `Prose`. The section kit is optional.

A stale `sitePublishGate: open` note is not evidence of this tenant's gate. Read the current tenant policy; agents never approve production.

### PageForge diagrams

For reusable PageForge diagrams, read `pageforge__*`, call `pageforge_fetch_image`, save to `site/media/diagrams/`, and preview with `site_preview_push`. Delegate diagram edits to `pageforge` (`pageforge-module`).
