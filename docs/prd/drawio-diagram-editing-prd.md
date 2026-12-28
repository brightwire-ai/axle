# Editable diagrams with draw.io (evaluation): product requirements

<!--
Template: docs/templates/prd-template.md. This is an evaluation PRD: it defines the tests that decide
whether Axle adds draw.io at all, and in which form. It approves no build. A build, if the gate in
section 8 says so, gets its own plan (docs/templates/plan-template.md).
-->

| Field | Value |
|---|---|
| Status | draft v0.10 (2026-12-22: `#2632` review revisions & unified folder/UX alignment). Direction and decisions D1-D18 accepted by the hub owner on 2026-12-11; D6, D9, D10, N4, §7, §8.1, and §8.2 amended 2026-12-20–2026-12-22 |
| Author | Hub-admin assistant session (Claude Code) with Casey |
| Critic | Codex (`gpt-6.1-sol`), read-only sessions against the repository, 2026-12-11. v0.5: revise (12 findings). v0.6: approve with changes (10 resolved, 2 partly, 2 new should-fix, no blocker) |
| Plan | [`docs/plan/pageforge-2-unified-plan.md`](../plan/pageforge-2-unified-plan.md) (consolidated Track A + decoupled Track B plan, awaiting owner review) |
| Date | 2026-12-11 |
| Cost estimate | evaluation and spikes: ~USD 130-240 LLM spend + 3-5 human hours · testbed build: ~USD 1,000-1,700 + 12-18 human hours, provisional · run: ~USD 5-15 a month (section 9) |

## 1. Problem and goals

People who use an Axle deployment draw diagrams by hand in tools such as Lucidchart: process flows, org
charts, architecture sketches. Today those drawings are outside the platform. An agent cannot open one, and
what an agent draws (Mermaid, rendered to an image) cannot be dragged around or corrected by a person.

[draw.io](https://www.drawio.com) is an open-source diagram editor whose file format is plain XML, and its
maintainers publish an MCP server for agents. It could close the gap in both directions:

- **Agent draws, person edits.** An agent produces a diagram a person can open and change.
- **Person draws, agent builds.** A person shares a drawing and an agent turns it into a website section,
  a document figure, or a piece of collateral.

The hub owner set the direction on 2026-12-11. The target is one loop in which a person and a spoke agent
work on the same diagram:

1. The person asks the spoke agent for a diagram in chat.
2. The agent creates it and replies with a link to that diagram in the spoke's Pulse app.
3. The person opens the link, looks at the diagram, and moves, relabels or adds things by hand.
4. Back in chat, the person asks the agent to use the diagram: in a website section, or in a marketing
   piece that PageForge builds.
5. The agent reads the diagram as the person left it. The diagram is a wireframe: it carries structure,
   and the destination (the site theme, or PageForge) gives it the tenant's brand.

Pulse is where people work with diagrams. The agent never asks a person to install a tool or open a
third-party site.

This PRD defines the tests that show whether the loop works, in what order to build it on the testbed, and
what must be true before any other deployment gets it.

| Goal | Evidence of success |
|---|---|
| G1 Know whether an Axle agent can produce a correct, editable draw.io diagram and get it to a person | Tests T1 and T3 (section 8) pass or fail on written criteria, with the files attached to the tracking card |
| G2 Know whether an agent can rebuild a person's drawing as platform content without losing meaning | Test T2: every shape, label and connection of three sample drawings is present in the agent's output |
| G3 Know what running draw.io inside the platform would take (service, storage, sign-in, egress, cost) | Spikes T3-T5 answer Q3, Q5 and Q10-Q14 with measured numbers; T6 answers Q7 |
| G4 Prove the whole loop on the testbed | Test T8: one diagram goes through all five steps above, and the person's hand edit is present in the agent's final output |
| G5 Reach one recorded decision on rollout beyond the testbed | The decision table in section 8.2 is filled in and accepted by the hub owner |

## 2. Current state (verified)

Verified against `brightwire-ai/axle` `main` at `d6b6656d` on 2026-12-11.

| Area | Today | Source |
|---|---|---|
| Agent-drawn diagrams | A hub render service turns Mermaid into SVG and PNG with geometry checks. Hub personas and the hub-admin session reach it through the Axle MCP tool `diagram_render`. Its diagram endpoint accepts Mermaid only (it also has an HTML-to-PDF endpoint) | `brightwire-ai/axle:services/render/README.md`; `brightwire-ai/axle:docs/runbooks/hub-render-service.md` |
| Spoke agents and the render service | The runbook says spoke agents (phase 2) are not wired yet. The plan lists units P2-1 to P2-5 for it. Live fleet state was not checked for this PRD | `brightwire-ai/axle:docs/runbooks/hub-render-service.md`; `brightwire-ai/axle:docs/plan/fleet-rendering-plan.md` |
| Diagram doctrine | Mermaid source is the record. "Screenshots of draw.io" is a listed anti-pattern, because an image without its source cannot be maintained | `brightwire-ai/axle:docs/prd/fleet-rendering-prd.md` |
| draw.io, Excalidraw, tldraw in the repository | No code or configuration mentions any of them | code search on `main`, 2026-12-11 |
| Modules | A module is a tenant-scoped app installed from `modules.yaml`, and it must have a data contract. MCP servers are not modules: they run on the hub and spokes reach them through the governed gateway | `brightwire-ai/axle:docs/architecture/modules.md`; `ADR-004` |
| Customer-brought MCP servers | Deferred. A server the platform does not ship is a package in this repository, or it is not wired | `brightwire-ai/axle:docs/architecture/modules.md`; `ADR-008` |
| PageForge | A phase 1a spike, installed on no spoke. Built so far: the collateral spec validator, a Typst generator skeleton, and the D2 diagram bake with arrow-direction and label-containment checks. Its checker, defect corpus and real template are not built. Planned, not built: collateral rendered with Typst with no browser in the pipeline, brand-critical diagrams in D2, ordinary Mermaid sent to the shared render service, and a module spine with scoped tools, an assets bucket, read-only review in Pulse and no publishing without an approval record | `brightwire-ai/axle:modules/pageforge/README.md`; `brightwire-ai/axle:docs/prd/pageforge-2-prd.md` |
| Charts | Pulse dashboards have a chart panel fed by tenant datasets. The render service has no chart engine | `brightwire-ai/axle:services/pulse/components/dashboards/panels/vega-panel.tsx`; `brightwire-ai/axle:services/render/README.md` |
| Pulse | The spoke console, a container in the spoke chart. People sign in with the tenant realm. It already has pages for dashboards, the wiki, the website and PageForge documents, and it serves static bundles from a tenant bucket (`/kiosk`). Tenant admins write shared dashboards from it; the wiki is read-only, published from the content repository | `brightwire-ai/axle:services/pulse/README.md`; `brightwire-ai/axle:docs/architecture/modules.md` |
| Website content | The site module builds Astro and MDX from the tenant content repository. A spoke persona edits `site/**` and the tenant reviewer approves | `brightwire-ai/axle:docs/architecture/modules.md` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Is there an agent interface to draw.io that its maintainers support? | Yes. `jgraph/drawio-mcp` offers a hosted endpoint, a Docker image and an npm package. Tools: `create_diagram` (Mermaid, PlantUML, CSV or draw.io XML in), `create_semantic_diagram`, `search_shapes` (about 10,000 shapes), `get_drawio_reference` | answered: upstream README, read 2026-12-11 |
| Q2 | What does a client get that cannot show the inline viewer (our chat channels cannot)? | Test T0, run 2026-12-11 against the upstream hosted endpoint (server `drawio-mcp-app` 1.12.0) with a five-step sample flowchart in Mermaid: the reply carried the full draw.io XML (5 shapes, 4 connectors, laid out and styled) and a link that opens it in the editor. No image came back | answered: T0 |
| Q3 | Does the self-hosted image behave the same with no outbound network? | Not tested. The README says it keeps no state and makes outbound calls only for the icon service and an optional layout service, both of which can be switched off | open: spike T3 |
| Q4 | Can a spoke agent write a `.drawio` file unaided and attach it in the tenant's chat channel? Can it read one a person attaches? | Not tested. Attachment handling for this file type is unverified on both chat channels | open: tests T1, T2 |
| Q5 | Can an agent see what a diagram looks like before a person does? | Not today. For Mermaid the render service already does this: checks measured from the rendered picture (overlapping shapes, clipped or overflowing labels) and a preview image the authoring agent looks at, with a three-round fix limit. It accepts Mermaid only. Rendering draw.io XML needs a browser; the render service carries Chromium | open: spike T4, now required |
| Q6 | Where does a person edit? | Decided: a Diagrams page in the spoke Pulse app, which embeds the editor in its embed mode. The editor is a client-side app with no storage or sign-in of its own; Pulse supplies both | answered: hub owner, 2026-12-11 (D6) |
| Q10 | Where does Pulse save the file, so that the agent reads the person's edit? | Decided: a tenant bucket, as shared dashboards are written today, keeping the previous version on every save. The write path for diagrams does not exist yet. The content repository route (history and review, slower saves) was the alternative | answered: hub owner, 2026-12-11 (D10); T5 builds it |
| Q13 | Which seat draws? | A diagrams specialist from the runtime-specialists catalog, commissioned through `main`, for rendered Mermaid and draw.io (D11, D14, D15). The specialist cohort PRD (draft) adds what it needs: a data domain a seat can own for writing while other seats read | answered: hub owner, 2026-12-11; T8 measures it |
| Q14 | Can the drawing seat's model read images? | Not checked per deployment. The visual check is worthless on a model without image input | open: checked in T4 on the testbed's model chain |
| Q11 | Can Pulse serve the editor's static files and frame them under its content security policy? | Not checked. The editor's code can be baked into the Pulse image or served as a static bundle. Diagram content is never served through the public `/kiosk` paths, which are cookie-free and open to any origin | open: spike T5 |
| Q12 | How does the agent create the file and get a stable Pulse link for it? | Not designed. The agent needs one tool that saves a diagram and returns its Pulse address, and one that reads it back | open: spike T5, then the plan |
| Q7 | Do draw.io SVG exports survive PageForge's non-browser renderer? | Believed not: draw.io labels are usually HTML inside SVG, which non-browser renderers drop. Not tested | open: test T6 |
| Q8 | Is the licence compatible with how Axle distributes third-party software? | Read 2026-12-11. `jgraph/drawio` and `jgraph/drawio-mcp`: `LICENSE` is Apache-2.0, unmodified. The `jgraph/drawio` README adds a term for the icon sets, stencil libraries and templates only: they may not be used in or distributed for Atlassian products or its marketplace without permission, and the term does not apply to diagrams people create. Axle is not an Atlassian product, so the term does not restrict this use. Upstream makes no copyright claim on diagrams. The packaging repository `jgraph/docker-drawio` is GPL-3.0, so its files are not copied into this repository: Axle builds its own image from the upstream release or pins the upstream image by digest. The stencil term goes in the third-party notices of any image that bundles the editor. This is an engineering reading, not legal advice | answered (D16) |
| Q9 | Do the people on our deployments want this? | The hub owner wants it built on the testbed. Demand on other deployments is unknown and gates rollout beyond the testbed (T7) | answered for the testbed; open for rollout |

### 3.2 What was read

- `jgraph/drawio-mcp` README and `mcp-app-server/README.md`: the four integration forms, the tools, self-hosting and its security notes, and the fallback to a link for clients without the inline viewer.
- draw.io embed mode reference: a host page loads and saves the file over `postMessage`; the editor stores nothing.
- `excalidraw/excalidraw-mcp` README: MIT; an inline chat widget; no server-side storage.
- tldraw licence pages: production use of the SDK needs a licence key.
- Penpot MCP help page: an open-source design tool with an MCP server that works on self-hosted instances.
- The Axle sources listed in section 2.

### 3.3 Exit

`plan_ok` for the evaluation and the testbed spikes. Q3-Q5, Q7, Q8 and Q10-Q12 are answered by the tests in section 8, not by more reading.

## 4. Users and scenarios

- **A spoke user with a process in their head.** They ask the assistant for a flowchart of customer
  onboarding. The assistant replies with a link. It opens the Diagrams page in Pulse with the draft on the
  canvas. The draft is already tidy: before it sent the link, the drawing seat rendered it, looked at the picture and
  fixed an arrow that crossed a label. They drag two steps into a better order, rename one and save. In chat they say "use that on the
  services page". The assistant reads the saved diagram, with their changes, and drafts the section on the
  dev site in the site's own style.
- **A spoke user with a drawing.** They drew a service map by hand, or exported one from Lucidchart
  (draw.io imports Lucidchart and Visio files). They attach it and ask for a "how it works" section on the
  website. The assistant reads the shapes and connections and writes the section.
- **A marketing persona producing collateral.** The diagram a person approved in Pulse is the wireframe
  for a brochure figure. The persona rewrites it in D2 or Mermaid, and PageForge renders it in brand type
  with its checks. The person did no styling.
- **A hub admin.** They need to know what was added to the fleet, what it costs, and that no tenant
  content leaves the deployment.

## 5. Requirements

These are requirements on the evaluation. Product requirements come with a build plan, if there is one.

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | Every test in section 8.1 has a written pass rule before it runs, and its inputs and outputs are attached to the tracking card | must | A reader can re-run a test from the card alone |
| F2 | Agent tests run on the testbed deployment first, as `MAINTAINER.md` requires. No test runs first on a customer tenant | must | Audit and card show the testbed slug only |
| F3 | Sample drawings contain no tenant business content | must | Samples are the three synthetic drawings defined in T2 |
| F4 | The self-hosted server is tested with outbound network denied | must | T3 report states each outbound call attempted and whether the tools still work |
| F5 | Results are recorded in section 8.2 as each test finishes | must | Table updated in this PRD |
| N1 | The upstream hosted endpoint is used only with synthetic content, and only until T3 gives a self-hosted server | must | No tenant-authored text in any call to it |
| N2 | No fleet pin, chart change or pack change is made during the evaluation and spikes. The spikes run on branches and a development cluster. On the testbed they may use tool grants and one runtime specialist created through `main`, both removed when the spike ends. The testbed build changes only the testbed | must | Fleet history; the specialist registry |
| N3 | Evaluation spend stays within the cap in section 9; over the estimate it warns, it does not halt | should | Spend report on the card |
| N4 | Authorization for saved diagrams. The bucket and prefix come from the authenticated tenant, never from the caller. A caller names a diagram by id only (or pastes its Pulse URL, from which the server extracts the validated id only): no bucket, no object path. People: **any signed-in tenant user in the spoke realm (excluding read-only operator/viewer tickets)** may view, organize folders, download, edit/save working diagram revisions, and restore revisions; external collateral publish stays separate (`spoke-admin` or `hub-admin` only, never `pulse-admins` or agents). Agents: every seat with the read tool reads; only the one seat that holds the write grant saves (during T8a, grants alternate exclusively between candidate seats), enforced on the server, not by the prompt. That seat is the diagrams specialist, or `main` if the T8a gate drops the specialist, in which case the checks that name the specialist apply to `main`. Read is a read-tier tool and save a write-tier tool on the governed gateway. Each save and read is audited without diagram content | must | T5 negative tests: another tenant's id, a seat without the grant, a path-shaped id, a read-only operator/viewer ticket, and no sign-in are each refused and audited |
| N5 | The save bridge between the framed editor and Pulse. The editor frame holds no credentials: it hands the file to the Pulse page, and the page saves it with the person's session. The page accepts messages only from the editor's frame and origin, checks them against a schema, and binds each editor session to the one diagram it was opened for. Saves carry request-forgery protection | must | T5 forged-message tests: a message from another origin, a save for a different diagram id, and a malformed message are each dropped |
| N6 | Hostile diagram files. The server and the preview renderer treat every diagram as untrusted: limits on size (compressed and expanded), shapes, pages and canvas; external entities off; no loading of outside resources; label HTML and links made safe; time and memory limits; per-tenant quotas; a fresh browser context per render; scratch files removed. Text inside a diagram is data, never instructions, when a seat that can write reads it | must | T3 and T4 hostile-input tests pass; two tenants rendering at once cannot see each other's output |
| N7 | A deployment ships with the full check of D12 or not at all. A seat whose model fails T4 (c) does not send diagram links | must | Gate in section 8.2 |
| X1 | Out of scope for this PRD: the build itself. The testbed build of O3 gets its own plan after T3, T4 and T5 | | |
| X5 | Out of scope: data charts, and inline Mermaid blocks in docs, wiki and chat (D15) | | |
| X4 | Out of scope: two people or a person and an agent editing the same diagram at the same moment | | |
| X2 | Out of scope: replacing Mermaid as the record for diagrams in docs and wikis | | |
| X3 | Out of scope: a general design tool for marketing artwork (Penpot or similar). Noted in section 6 as a separate question | | |

## 6. Decisions and alternatives

Options. O3 is the target; O1 and O2 are the steps on the way to it and the fallbacks if a spike fails:

| Option | What it is | New running parts |
|---|---|---|
| O0 | Do nothing. Mermaid through the render service stays the only path | none |
| O1 | An intake skill in the base pack: agents read `.drawio` and PNG drawings people share (the formats T2 tests; others are added when tested), and may write a `.drawio` file by hand-authoring XML | none |
| O2 | O1 plus a self-hosted draw.io MCP server on the hub behind the governed gateway, so agents get layout, styling and the shape library. Optionally a draw.io input on the render service for images | one small hub service |
| O3 | O2 plus a Diagrams page in the spoke Pulse app: the editor embedded, files saved to a tenant bucket, agent tools that save a diagram and return its Pulse link, a preview-and-check step, and a diagrams specialist template. **This is the target for the testbed** | hub service + static editor assets + a Pulse page + a save path |

Decisions:

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| D1 Form | draw.io is not an Axle module in the `modules.yaml` sense. If built, it is a hub MCP server (O2) and a Pulse feature (O3) | A standalone module: the editor keeps no data, so there is nothing for the data contract that `ADR-004` requires, and it would need its own sign-in proxy to protect an app that holds nothing |
| D2 Tool | Evaluate draw.io only | Excalidraw: good whiteboard, but the upstream MCP server is a chat widget and nothing stores drawings server-side. tldraw: strongest agent-on-canvas kit, but production use needs a licence key, which does not fit a fully open platform. Penpot: a design tool, heavier to run, and it overlaps PageForge; a separate question |
| D3 Relation to Mermaid | Mermaid stays the record where the destination renders it (docs, wiki, chat). draw.io is for diagrams a person needs to move by hand, and for drawings that arrive from people | Making draw.io the default: verbose XML costs more tokens per diagram and does not render in Markdown surfaces |
| D4 Relation to PageForge | draw.io is an input. The agent rewrites the drawing as D2 or Mermaid and PageForge renders it | Embedding draw.io exports in collateral: skips brand type and the arrow and label checks, and labels are at risk (Q7) |
| D5 Order | Cheapest test first. Build O3 on the testbed only after spikes T4 and T5 pass, and either T3 passes or the branch without the upstream server is taken (T1, T4 and T5 pass; section 8.2) | Building O3 and testing afterwards |
| D6 Where people work | **Amended 2026-12-20/22:** `/pageforge` structured folder browser inside unified spoke Pulse PageForge 2.0 (`featureFlags.pageforge`, replacing legacy HTML PageForge), with `/pageforge/diagrams/[id]` (plus `?fullscreen=1` pop-out new-tab view wrapping the same cross-origin editor iframe and save bridge), `/pageforge/mermaid/[id]`, one-click **Copy Link** and **Download** actions, and agent URL-to-ID resolution. An agent answers a diagram request with a clickable link to `/pageforge/diagrams/<id>` behind tenant sign-in. Raw editor URLs are never exposed as Pulse menu link-outs | The public draw.io editor through the upstream edit link: the person's changes stay in their browser, the agent cannot read them, and tenant content sits in a link to a third-party site. A standalone editor site per tenant: a second sign-in surface for an app that stores nothing. A separate `/diagrams` route: created duplicate UI/migration work against PageForge 2.0 |
| D7 Structure and look | The diagram is a wireframe. draw.io holds what exists, what it says and what connects to what. The destination applies the brand: the site theme for a website section, PageForge for collateral. New diagrams open in one plain style | Styling in draw.io: people spend time on colours that the destination replaces, and the same diagram could not serve a site and a brochure |
| D8 Record | The saved `.drawio` file is the record. An image of it is never the source | Keeping only a rendered image: it cannot be edited or re-read |
| D10 Save path | **Amended 2026-12-22:** A dedicated tenant `assets` bucket (`buckets.assets` / `PULSE_ASSETS_BUCKET`; temporary isolated staging prefix only for pre-provision spikes), written by Pulse for people and through a governed tool for agents, under N4. Every acknowledged save or restore writes a **create-only** immutable revision object (`ifNoneMatch: true`) and updates the `current.json` pointer using an **atomic version-conditional write** (`ifMatch: <observedVersion>` via `tools/objects/node/objects.js`). Concurrent edits from the same base revision yield **one winner and one recoverable `409 Conflict`**, keeping both revisions and writing no false-success audit row. Retention: last 50 revisions or 90 days per asset (whichever keeps more), never deleting the current revision (`docs/plan/pageforge-2-unified-plan.md` §4.3) | The content repository through a request: gives review, but a save takes a merge, and a person dragging boxes expects it to be instant. Unconditional "last save wins" overwrites: silently drops concurrent edits |
| D11 Who draws | A diagrams specialist: a template in the runtime-specialists catalog, shipped with the feature, default off, commissioned through `main` on a person's yes, as the accounting seat is. Its job is any diagram that becomes an image or an editable file: Mermaid rendered through the render service, and draw.io. It chooses between them (D14). It owns writing saved diagrams; `main`, the website seat and collateral seats read them. `main` delegates a drawing request to it and passes its Pulse link or image back. Commissioning is explicit, and its tools beyond the template's are a separate approval, as `ADR-009` requires. The plan names what the specialist scaling decisions ask of any seat: the function bundle that owns it, its lane contract, a model lane that passes T4 (c), the entitlement that makes the template available (the Diagrams feature on, meaning the save service and the preview; the upstream layout server is optional and not part of the entitlement), how it counts against the seat cap, and its conformance checks. Scope accepted by the hub owner on 2026-12-11; T8 can still overturn the seat itself | Tools on `main` only: the draw, render, look and fix loop puts the XML reference, verbose XML and preview images into the conversation seat's context, and adds tools to the seat nearest its cap. A seat created automatically when the feature is switched on: the accounting runbook's rule is that availability does not commission a seat. This is a craft role, not a wrapper around an integration, so it does not cut against "integrations are tools, not seats" |
| D12 Look before sending | No diagram link goes to a person as finished until the diagram has passed three things. Checks from the file: arrows attached at both ends, no overlapping sibling shapes, nothing of zero size or off the canvas. Checks from the rendered picture, measured as the Mermaid path measures them: clipped or overflowing labels, overlaps the file cannot show. A preview the drawing seat looks at. Each check answers pass, fail or unmeasured, and unmeasured is not a pass: the plan lists which constructs are measured (plain shapes, connectors, containers and swimlanes first). At most three fix rounds. If it still fails, the seat escalates as the Mermaid path does: it tells the person it could not get a clean diagram, names what failed, and may share the draft marked as not passed. A diagram a person has edited is not re-arranged by the agent without being asked | Trusting the XML: hand-placed coordinates often look wrong though the file is valid. File checks only: label fit depends on fonts and wrapping, which only the renderer knows. Sending the best attempt as if it were finished: hides the failure from the person |
| D13 Layout by the server first | The drawing seat describes the diagram (Mermaid or the server's fast mode) and lets the draw.io server place the shapes. It writes raw XML only for what those cannot express, and for changing a diagram a person has arranged | Raw XML first: this is where most wrong-looking results come from |
| D14 Mermaid or draw.io | The specialist uses Mermaid when the picture only has to be correct and will be regenerated from text, and draw.io when a person will move things by hand or the diagram needs a shape library. Both go through the same loop: render, checks, preview, fix | Two seats, one per tool: the loop and the render service are shared, and the choice between the tools is part of the skill |
| D15 What stays out of the seat | Inline Mermaid: where the destination renders a fenced block in place (docs, wiki, chat), any seat writes the block itself, as the rendering PRD already rules. Data charts: they stay with Pulse dashboards, which have a chart panel fed by tenant datasets, with the seats that own the data, and with PageForge for collateral | Sending every fenced block to the specialist: the hand-off costs more than the block. Charts in this seat: a chart is a data problem, and the seat would need to read books and CRM data that a drawing job has no reason to hold. A static chart drawn from numbers handed to the seat can join later, if the render service gains a chart engine |
| D16 Licence and packaging | Use the upstream source under Apache-2.0. Do not copy files from the GPL-3.0 packaging repository; build our own image or pin upstream's by digest. Record the stencil term in third-party notices. The hub owner may ask counsel before an image that bundles the stencils is distributed publicly | Vendoring upstream's Docker packaging into this repository: GPL-3.0 files in an Apache-2.0 tree |
| D17 Order | draw.io first. The specialist's Mermaid half waits for spoke seats to reach the render service (fleet rendering phase 2) and is accepted separately. The draw.io preview also has to reach a spoke seat as an image. T4 settles how: by the phase 2 route (plan units P2-1 to P2-3), or returned by the diagrams server's own tool through the governed gateway. If it needs the phase 2 units, the build waits for those units and says so | Waiting for all of phase 2: it would hold the loop for parts the loop does not need |
| D18 Upstream hosted endpoint | Allowed for synthetic diagrams only, until spike T3 gives a self-hosted server. Never for tenant content (N1) | Blocking every call until T3: slows the first tests for no gain in safety, since the content is made up |
| D9 PageForge | **Amended 2026-12-20:** Merged into PageForge 2.0 from day one as **Track A (Editable Diagrams)** under `/pageforge` and `featureFlags.pageforge` (replacing legacy HTML PageForge; `#2298` deletes only legacy HTML routes/UI). Track A proceeds immediately and is **decoupled** from Track B (the brochure pilot `C10`/`C11`/`C12`), so neither blocks the other. Both share the dedicated tenant `assets` bucket (`diagrams/` vs. `collateral/` and `published/`). Working diagram saves never constitute external publish approval (`collateral-publish` stays spoke-admin / hub-admin only). See [`docs/plan/pageforge-2-unified-plan.md`](../plan/pageforge-2-unified-plan.md) | Building a separate `/diagrams` surface first and migrating storage, tools, links, and auth into PageForge later (superseded 2026-12-20 to avoid duplicate work and resolve end-user presentation confusion) |

## 7. Risks and guardrails

- **Content leaving the deployment.** The hosted endpoint receives every diagram sent to it, and the edit link opens a public editor. The link carries the diagram in the URL fragment, which browsers do not send to a server, but the link itself is sensitive. Guardrail: N1 now; in any build, the self-hosted server with its editor base URL pointed at a platform-hosted editor.
- **A server built for one person on one machine.** Upstream says so. It has an optional bearer token and no tenant concept. Guardrail: in O2 it sits behind the governed gateway, reachable from nothing else, with outbound network denied. T3 proves it works that way.
- **Tool count.** The server adds four tools to every seat that gets it. Guardrail: grant per seat, and re-measure against the fleet's tool cap before any rollout.
- **Quality of hand-written XML.** An agent placing shapes by coordinate can produce overlaps and detached arrows. T1 measures this; O2 exists because the server does layout itself.
- **Upkeep.** One more image to pin, patch and carry through releases. This is the main cost of O2 and O3, and the reason O1 is tested first.
- **Licence wording (Q8).** Read before any build; record the result in the release distribution list.
- **Two writers.** A person and an agent (or two tabs) can change the same diagram concurrently. Guardrail: create-only immutable revisions (`ifNoneMatch: true`) plus atomic version-conditional pointer updates (`ifMatch`) for both saves and restores across Pulse and agent clients (same base → one winner, one recoverable `409 Conflict`, both revisions preserved, no false-success audit). The agent re-reads the file before each use. Live co-editing is out of scope.
- **Framing an editor inside Pulse.** The editor is third-party code running in the console. Guardrail: served from the platform, pinned by digest, framed on its own origin or sandbox so it cannot read the Pulse session, with outbound network limited to what T5 shows it needs, and the save bridge of N5.
- **Who may read and write.** A shared bucket and a shared hub server are where one tenant's content could reach another. Guardrail: N4, and the negative tests in T5.
- **Hostile files.** A diagram a person uploads or imports is parsed by a third-party server and drawn by a browser. Guardrail: N6. A label can also carry text written to steer an agent; the reading seat treats it as data.
- **Rollback.** The evaluation changes nothing that needs one. The testbed build sits behind a Pulse feature flag and a per-seat tool grant; turning off the flag, reverting the fleet PR, **and revoking agent diagram tool grants** removes it, while saved immutable revisions stay intact in the bucket.

## 8. Rollout and verification

### 8.1 Tests

Dependencies are stated per test; a pass on one test does not cancel another. Agent tests use the testbed deployment.

| Test | What it does | Pass rule | Answers | Needs |
|---|---|---|---|---|
| T0 | Call the upstream server as a plain MCP client with a sample flowchart | Editable XML and an edit link come back | Q2 | done 2026-12-11: pass |
| T1 | Ask the testbed's main persona for a seven-step onboarding flow with one decision and one loop, as a native `.drawio` file attached in chat, with no draw.io tool | The file opens in draw.io; all 7 steps and the decision are present and labelled; every arrow stays attached when a shape is dragged; no overlapping shapes | Q4 (write), G1 | nothing installed |
| T2 | Give the testbed's main persona three synthetic drawings (a flowchart as `.drawio`, an architecture sketch as PNG, an org chart exported from another tool as `.drawio`). Each has a written inventory of its shapes, labels and connections, kept by the person grading and never given to the agent. Ask for (a) a Mermaid version and (b) a draft website section on the dev site | **Amended 2026-12-22:** At least **52 of 57** inventory items recovered across the three drawings (strict 100% on the two `.drawio` XML inputs — 36 of 36 already passed — allowing minor visual ambiguity on the raster PNG sample), with the section building on dev | Q4 (read), G2 | nothing installed |
| T3 | Run the upstream image on a development cluster with outbound network denied and a bearer token. Repeat T0 against it, then `search_shapes`. Record memory, CPU and cold start, idle and under ten diagrams a minute. Send hostile inputs: oversized and deeply nested XML, a compressed payload that expands, external entities, labels with script and links, two callers at once. Then grant its tools to a testbed seat and repeat T1 | All four tools answer with no outbound call; each hostile input is refused or bounded within the time and memory limit, with no content shared between callers; the seat returns XML that meets T1's pass rule in one attempt | Q3, G3, N6 | development cluster; testbed tool grant (N2) |
| T4 | Spike: (a) file checks and (b) a draw.io input on the render service that returns a 2x PNG preview and rendered-geometry checks, using its existing Chromium with outbound network denied, a fresh context per render and the limits of N6; (c) on the testbed's model chain, give the drawing seat fixtures with one seeded defect each and matching clean ones, covering plain shapes, containers, nested shapes and wrapped labels; (d) get the preview to a spoke seat as an image by each route in D17 | (a) and (b) together flag every seeded defect and no clean fixture, and report unmeasured for constructs outside the supported list; (b) labels readable, inside the render service's time limit, two tenants isolated; (c) the seat names the defect in at least five of six and passes the clean ones; (d) one route works and its dependencies are listed | Q5, Q14, D12, D17, N6 | a branch, not merged |
| T5 | Spike on a Pulse branch: a Diagrams page that frames a platform-served editor in embed mode, loads a `.drawio` file by id from the tenant bucket on the testbed's own storage provider, and saves it back as a new revision. Report what the content security policy needed and which outbound calls the editor made. Run the negative tests of N4 and N5, two saves at once, and a save cut off midway | A signed-in person opens a link, edits, saves and reloads, and sees their change; a read from outside Pulse, as the agent would make it, returns the same file; an unchanged file is byte-stable; every acknowledged save can be read back and restored by its revision id; a cut-off save leaves the previous revision current; every negative test is refused | Q10, Q11, Q12, N4, N5 | a branch, not merged |
| T6 | Put a draw.io SVG export through PageForge's D2 and Typst toolchain as an image, then rewrite the same drawing as D2 and run the bake and checks | Records whether labels survive the direct route; the D2 route passes `arrow-direction` and `label-containment` | Q7, D4 | PageForge spike toolchain |
| T7 | Ask three people on another deployment who draw diagrams today whether they would use this, and what they draw | Demand is shown when at least two of the three name a specific diagram they would make with it in the next month | Q9 (rollout) | the hub owner |
| T8 | On the testbed, after the O3 build. T8a, the acceptance test: three diagram requests, each taken through the five-step loop of section 1 to a website section. Run each twice with the diagrams specialist and twice with the tools on `main`. Score each run: checks passed on the first attempt, fix rounds, every requested element present, the person's hand edit present in the output, tokens, and the size of the conversation seat's context afterwards. T8b, a PageForge figure, and T8c, a Mermaid image, are run when PageForge and fleet rendering phase 2 allow | T8a: every run ends in a Pulse link that opens a diagram that passed D12 and contains every requested element, with the hand edit in an output that carries the site's style. T8b and T8c are recorded as pending: they do not block acceptance and do not count as passed | G4, Q13 | the O3 testbed build |

T1 and T2 need nothing installed and run first, with the person downloading the file and attaching it back in chat to stand in for Pulse. T4 and T5 are required for every form of the testbed build. T3 is required for the form that uses the upstream server; the form without it requires T1 in its place. None of the three spikes depends on T1 or T2. T6 runs when PageForge can take a figure. T7 gates rollout beyond the testbed, not the testbed build.

### 8.2 Decision gate

Filled in as the tests finish; the hub owner accepts each row that applies.

| If | Then |
|---|---|
| T2 passes | Adopt O1: write the intake skill (a pack change, its own card). It is useful with or without the rest |
| T3, T4 and T5 pass | Re-estimate section 9 from the measurements, then write the plan for O3 on the testbed and build it |
| T3 fails with outbound network denied, and T1, T4 and T5 pass | Plan O3 without the upstream server: the specialist writes the XML itself and the checks of D12 still apply. Reconsider a thin package of our own for layout and shapes |
| T4 (a) or (b) fails | No build. The check of D12 cannot be met; bring the finding back to the hub owner |
| T4 (c) fails on the testbed's model chain | The gate stays pending until a model lane passes T4 (c). Having image input is not enough; the lane must pass the test (N7) |
| T5 fails (the editor cannot be framed, saved or authorized safely in Pulse) | Stop at O1. Bring the finding back to the hub owner before any other host for the editor is considered |
| T8a, compared over the six runs of each arrangement: the specialist has no more runs that pass the checks on the first attempt, no fewer median fix rounds, and a median token count above 1.5 times that of `main` | Drop D11: keep the tools on `main` and leave the template out of the catalog |
| T8a passes on the testbed and T7 shows demand on a deployment | Propose rollout to the canary, then that deployment, as its own decision |

Results:

| Test | Date | Result | Evidence |
|---|---|---|---|
| T0 | 2026-12-11 | pass | tracking card |
| T1 | 2026-12-12 | pass on the stated rule, with a layout defect | One turn on the testbed's main persona, 8.8 s, about USD 0.06. Native XML: seven shapes, the decision as a diamond, seven connectors attached at both ends, yes and no labelled, no shape overlaps. Rendered with the draw.io viewer, the no arrow and the return arrow lie on top of each other, so the loop is not visible. The XML was pasted in the reply; the attach-and-open step in chat was not run |
| T2 | 2026-12-15 | part run: the two `.drawio` samples pass, the PNG sample is not run | Flowchart: 19 of 19 shapes and connectors, both questions right, 20 s. Org chart (wrapped cells from the CSV import): 17 of 17, three questions right, 169 s. That is 36 of the 57 items; the rule needs 52, so the PNG sample (21 items) decides it. An added edit request (insert one step) kept every id and wired the step correctly but placed the new box over its neighbour |
| T3 | 2026-12-12 | part run: the server steps pass with gaps, the seat step is not run | Spike report on the draft pull request for the T3 issue. All four tools answer with outbound network denied; cold start about 0.2 s, about 118 MiB idle and 182 MiB after ten diagrams. Two outbound paths found, both can be turned off. Hostile inputs: body limit and external entities are safe; compressed payloads, nesting depth and script or link text in labels pass through untouched, so the gateway or the render service must bound them (N6) |
| T4 | 2026-12-15 | (a) and (b) not passed in the first round; second round asked for. (c) and (d) not run | Review of the spike branch in a real browser: a container with a child, and a labelled arrow, each fail as clean fixtures; wrapped cells lose their id and label; rotated shapes, ellipses and waypoints are counted as measured; the parser can hold the service for 18 s or more on a 2 KB request. Unit tests passed but did not run the renderer. The row "T4 (a) or (b) fails" is not applied until the second round is read |
| T5 | 2026-12-15 (draft PR closed 2026-12-20) | not runnable from the first round; clean re-implementation queued in `docs/plan/pageforge-2-unified-plan.md` (`D03`) | The branch is safe with its flag off, and authorization, id checks and write order hold in tests. No platform-served editor existed to frame, the same-origin sandbox default was unsafe, the out-of-Pulse agent read path was not built, and the report's content-security-policy and outbound-call statements were not measured. *(Correction: `PULSE_DRAWIO_EDITOR_URL` can already be set through the released chart via `pulse.config.serviceUrls.pulseDrawioEditor`.)* Draft PRs `#2150`, `#2151`, and `#2157` were closed 2026-12-20 pending clean re-implementation under `docs/plan/pageforge-2-unified-plan.md` |
| T6-T8 | | not run | |

What the first round showed, beyond the rows above:

1. In T1 and in the T2 edit the agent's logic was right and its geometry was wrong, and only a rendered check or an overlap check saw it. This is the case D12 and D13 exist for. No spoke should get drawing tools before T4 (a) and (b) pass.
2. The hub-to-spoke conversation call caps a message at 8,000 characters. Two small diagrams did not fit in one message. Pasting XML in chat is a stand-in for the tests only; the bucket (D10) is the route for files.
3. On the testbed today the spoke has no route to the render service, no vision model id is registered on the spoke gateway, and the namespace that holds hub MCP servers allows outbound internet. T4 (c), T4 (d) and the network denial in T3 each need a change there first.
4. The testbed has no path yet for running a build from an unmerged branch, so the live parts of T3, T4 and T5 wait on that path or on a named exception from the hub owner. Merging the spikes to reach the testbed was considered and rejected: T4 and T5 are branches by this section's own table, and neither could be exercised after a merge.
5. draw.io's CSV import wraps every cell in an object element that carries the id and the label. Any file check has to read that form; the first T4 round did not.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Evaluation (T1, T2) | ~USD 10-20 LLM spend, 1-2 human hours | Four agent turns on the testbed; reading the outputs | 1.5 x |
| Spikes (T3, T4, T5; T6 when reached) | ~USD 120-220 LLM and runner spend, 2-3 human hours | Three spikes on branches, with the security and hostile-input tests the critic review added | 1.5 x |
| O1 build, if chosen | ~USD 30-80, 1 human hour | One skill in the base pack plus tests | set in its card |
| O2 part of that build | ~USD 300-600, 4-8 human hours | Comparable to the render service, estimated at USD 350-550 in `docs/prd/fleet-rendering-prd.md` | set in its plan |
| O3 build on the testbed (includes O2) | ~USD 1,000-1,700, 12-18 human hours. Provisional until T3-T5 report | O2 as above, plus one Pulse page, static editor assets, a bucket save path with revisions and authorization, two agent tools, a draw.io input and checks on the render service, and a specialist template | set in its plan |
| T8a on the testbed | ~USD 40-80 LLM spend, 2-3 human hours | Twelve loop runs (three requests, two seat arrangements, twice each), each with preview renders and fix rounds; a person does the hand edits | 1.5 x |
| Run cost, O2 and O3 | ~USD 5-15 a month for the testbed. Provisional: re-estimated from T3 and T4 before the build plan is accepted | Assumes about 0.2 vCPU and under 1 GiB for the server, kept running, on the testbed's own cluster, at tens of diagrams a day. Not yet counted: preview renders on the render service (active compute and cold starts, per its runbook), specialist turns, and retained revisions. No licence fee | |
| Cost avoided | Diagram tool subscriptions for people who move to it | Not counted | |

## 10. Open questions for a human

1. **Who draws elsewhere?** Name three people on other deployments who draw diagrams today, for T7. This gates rollout beyond the testbed, not the testbed build.
2. **Counsel.** Whether to have counsel read the stencil term (D16) before an image that bundles the editor is distributed publicly.

Answered on 2026-12-11 and recorded as decisions: where people work (D6), the save path (D10), the specialist and its scope (D11, D14, D15), look-before-sending (D12), layout by the server first (D13), licence and packaging (D16), order against fleet rendering phase 2 (D17), the upstream hosted endpoint (D18).

## 11. Sources

- `brightwire-ai/axle:services/render/README.md`, `brightwire-ai/axle:docs/runbooks/hub-render-service.md`: what the render service does and who reaches it
- `brightwire-ai/axle:docs/prd/fleet-rendering-prd.md`, `brightwire-ai/axle:docs/plan/fleet-rendering-plan.md`: diagram doctrine, phases, cost basis
- `brightwire-ai/axle:docs/architecture/modules.md`: what a module is; where MCP servers run
- `brightwire-ai/axle:docs/runbooks/accounting-specialist.md`, `brightwire-ai/axle:docs/prd/specialist-cohort-architecture-prd.md` (draft): how a catalog specialist is commissioned and gated; domain ownership
- `brightwire-ai/axle:services/pulse/README.md`: what Pulse serves, reads and writes today
- `brightwire-ai/axle:modules/pageforge/README.md`, `brightwire-ai/axle:docs/prd/pageforge-2-prd.md`: PageForge state and its diagram path
- `brightwire-ai/axle:MAINTAINER.md`: testbed-first verification
- `ADR-004` (package types), `ADR-008` (hub ticket escalation)
- `ADR-009` (gateway agent shape), `brightwire-ai/axle:docs/plan/specialist-scaling-plan.md`, `brightwire-ai/axle:docs/prd/gateway-templates-prd.md`: what any specialist seat must carry; explicit commissioning and tool approval
- `brightwire-ai/axle:services/pulse/lib/objects/index.ts`, `brightwire-ai/axle:services/pulse/lib/dashboards/store.ts`, `brightwire-ai/axle:services/pulse/middleware.ts`: Pulse's storage interface has no version read; ownership checks live in API routes; `/kiosk` paths are public
- [jgraph/drawio-mcp](https://github.com/jgraph/drawio-mcp): the upstream MCP server; `LICENSE` read 2026-12-11
- [jgraph/drawio](https://github.com/jgraph/drawio): `LICENSE` and the README's licence section, read 2026-12-11; [jgraph/docker-drawio](https://github.com/jgraph/docker-drawio): `LICENSE` (GPL-3.0)
- [draw.io embed mode](https://www.drawio.com/docs/reference/embed-mode/): how a host page stores the file
- [excalidraw/excalidraw-mcp](https://github.com/excalidraw/excalidraw-mcp), [tldraw licence key](https://tldraw.dev/sdk-features/license-key), [Penpot MCP](https://help.penpot.app/mcp/): alternatives in D2

## 12. Changelog

- 2026-12-11: v0.1 draft (P0 research and test T0)
- 2026-12-11: v0.2. Hub owner's direction: the target is a person-and-agent loop on one diagram, people work in the spoke Pulse app, the agent replies with a Pulse link, the diagram is a wireframe the destination styles, built separately from PageForge first (section 1, D5-D9, Q6, Q9-Q12, T5, T7, T8, gate, costs)
- 2026-12-11: v0.3. Owner chose the tenant bucket (D10). Proposed: a diagrams specialist from the catalog (D11), checks and a preview before any link is sent (D12), server-side layout first (D13). T4 is now required and tests the visual check; T8 compares the specialist with tools on `main`
- 2026-12-11: v0.4. Owner accepted the specialist and widened it: rendered Mermaid and draw.io in one diagrams seat (D11, D14); inline Mermaid blocks and data charts stay out (D15, X5)
- 2026-12-11: v0.5. Owner accepted the remaining recommendations: look-before-sending (D12), layout by the server first (D13), draw.io first (D17), hosted endpoint for synthetic content only (D18). Licence files read (Q8, D16)
- 2026-12-11: v0.6. Answers the critic review of v0.5 (revise; findings 1-12). Blockers: authorization for saved diagrams (N4), the editor-to-Pulse save bridge (N5), hostile diagram files (N6). Also: no partial visual check and escalation after three rounds (D12, N7); the preview's route to a spoke seat and the spike harness (D17, N2); T4 and T5 required for every build branch; T8 split into T8a, T8b, T8c with a scoring rule; a demand threshold for T7; inventories for T2; measured versus unmeasured checks; immutable revisions tested on the testbed's storage (D10, T5); what the specialist's plan must name (D11); the PageForge move as its own migration (D9); section 2 wording; provisional costs with T8 budgeted
- 2026-12-11: v0.7. Critic re-review of v0.6: approve with changes. Made them: the branch without the upstream server in D5 and the dependency note; the write grant and entitlement when the specialist is dropped or the server is absent (N4, D11); T2 inventories withheld from the agent; T8a requires every requested element and the comparison gate names its measures
- 2026-12-15: v0.8. First results recorded in section 8.2 (T1, T2 in part, T3 in part, T4 and T5 first round) with five findings from the testbed. No requirement or decision changed
- 2026-12-20: v0.9. Consolidated into PageForge 2.0 unified plan ([`docs/plan/pageforge-2-unified-plan.md`](../plan/pageforge-2-unified-plan.md)): D6 and D9 amended (`/pageforge/diagrams` replacing legacy HTML `/pageforge` under `featureFlags.pageforge`, plus `?fullscreen=1` pop-out new-tab view; Track A decoupled from Track B brochure pilot); corrected T5 row note on `pulse.config.serviceUrls.pulseDrawioEditor` and recorded 2026-12-20 closure of draft spike PRs `#2150`, `#2151`, and `#2157`
- 2026-12-22: v0.10. Incorporated `#2632` review revisions and unified UX alignment: open working edits for any signed-in tenant user (excl. read-only operator/viewer tickets, N4); structured folder browser + Mermaid + Copy Link/Download + no editor menu link-out (D6); replaced "last save wins" with create-only (`ifNoneMatch`) + atomic conditional (`ifMatch`) pointer updates & retention policy (D10, §7); added tool-grant revocation to rollback (§7); aligned T2 pass rule to `≥ 52/57` (§8.1); removed obsolete D9 migration gate row (§8.2)
