---
name: "marketing-team-collaboration"
description: "Marketing collab spine + SHIP-lock / disk-truth EDGE from VS-05/06 retro."
metadata:
  owner: sophia-marketing
  version: 1.2.2
  verification: fixtures/marketing-team-collaboration.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# Marketing Team Collaboration

**Fleet-portable orchestration skill** for multi-agent marketing production.  
The tenant's seats are an **adapter**; the spine, recipes, PM bus, and model policy are the product.

One **spine**, many **topology recipes**. The boards module is the bus. Implement ≠ verify.  
Self-improve via closeout scorecards + T8 — not unbounded polish loops.

## Shared factory vs team-specific planning (doctrine)

**Correct mental model:**

| Layer | Shared fleet-wide? | Home |
|-------|--------------------|------|
| Planka bus, lists as states, fixed labels, `## STATE` / `## REPORT` / `## REVIEW` shapes, Done-gate | **Yes** | `board-conventions` |
| Topology chooser T0–T8, EDGE_IN/OUT, scorecards | **Yes** | `work-topology` |
| Plan→cards→briefs→`## REPORT`→sweep pattern | **Yes** | `implementation-plan`, `cards-from-plan`, `card-execute`, `coder-dispatch` |
| Flag-scan orchestrator on wake | **Yes (pattern)** | this skill § Orchestrator flag scan |
| Coding `lane:budget` / `lane:premium` matrix | **Coding only** | `memory/model-matrix.md` Coding rows |
| **Which model is “judgment”** | **Team-specific** | matrix domain sections; marketing → **PM/Orchestration tier** until marketing evals exist |
| Marketing seats, spine, craft QA, claims freeze, external-OK | **Marketing-only** | this skill + `marketing-design-qa` + brand pack |

**Do not** invent a second coding loop for PageForge HTML. Author work is **domain craft** (`lane:persona`, the craft seat as assignee).

**Do** reuse the shared board/topology factory. **Planning content and model choice differ by team**.

## When to use

Any non-trivial marketing asset or campaign work that needs brief quality, build, independent craft QA, optional commercial gate, and a human external-OK before customer/prod:

- Brochures, one-pagers, leave-behind PDFs
- Diagrams / framework visuals
- Deck modules and sales visuals
- Website visual modules (dev → prod promote gate)
- Multi-asset GTM packages

**Skip** for one-shot Q&A, pure strategy chat, or a single verified copy tweak (`T0` mentally; no board).

## Related skills

| Skill | Owns |
|-------|------|
| `product-marketing-foundation` | Positioning SoT (`docs/marketing/<tenant>-product-marketing.md`) — ICP, differentiation, claims freeze, anti-persona. **Orchestrator MUST load before Author craft.** |
| `work-topology` | T0–T8, EDGE contracts, scorecards |
| `board-conventions` | Lists, labels, EPIC header, `## STATE` block, `## REPORT` / `## REVIEW` shapes |
| `implementation-plan` / `cards-from-plan` | Plan, EPIC stamp, card cut with disjoint `## OWNS`, briefs |
| boards MCP tools + PM protocol | Board mechanics |
| `marketing-design-qa` | Cold craft SHIP/FIX/VETO |
| `brand-extraction` / `brand-profile` | Brand masters, logo, tokens, catalog |
| `brand-extraction` | Tenant `BRAND.md` visual/voice tokens — **complementary** to foundation SoT (tokens ≠ positioning) |
| Execution surfaces | PageForge tools (mcp-pageforge), `office-documents` (Word/PowerPoint), `website-module` (website) |
| `coder-dispatch` / `card-execute` / `project-close` | Dispatch on the card, bounded execution with `## REPORT`, closeout and archive (stalls are the sweep's job, not a watchdog's) |
| `memory/model-matrix.md` | Live model pins |

## Portable seats

| Seat | Job | Must never |
|------|-----|------------|
| **Requestor** | Priority, scope, external-OK | — |
| **Orchestrator** | Brief quality, recipe, delegation, loop caps, marketing GO, Done-gate | Default-build craft; craft-SHIP own work; parallel FIX lists after first cold pack |
| **ArtDirector** | AD pack, WIREFRAME draft, mid-build geometry gates | Final PF HTML; replace DesignQA CRAFT_SHIP |
| **Author** | Archetype + build + export | Craft-SHIP own work; write after SHIP without REOPEN; invent geometry post-lock |
| **DesignQA** | Cold SHIP/FIX/VETO | Become the builder |
| **AdversarialCritic** | T8 second cold pass (CONCUR/DISSENT/ESCALATE) | Build HTML; replace DesignQA as default gate |
| **CommercialGate** | Claims + 5-sec | Art-direct pixels |
| **HumanExternalOK** | Customer send / prod publish | — |

### Tenant adapter (example seat map)

| Seat | Agent id |
|------|----------|
| Requestor / HumanExternalOK | the tenant admin |
| Orchestrator | `sophia-marketing` |
| ArtDirector | `iris-artdirector` |
| Author | `diana-designer` |
| DesignQA | `quinton-quality` |
| AdversarialCritic | `vera-critic` |
| CommercialGate | `santiago-sales` |

## Wireframe gate (2026-08-26 — skills not memory)

Flagship / multi-page PageForge / post-KILL reopen:

```
foundation + claims → ArtDirector AD pack (`marketing-art-direction`)
  → WIREFRAME_LOCK (`marketing-wireframe`)
  → Orchestrator DIRECTION_LOCK + BUILD GO
  → Author (`marketing-pageforge-author`)
  → DesignQA T7 (`marketing-design-qa*`) → AdversarialCritic T8 (`marketing-adversarial-critique`)
  → CommercialGate → Orchestrator GO → HumanExternalOK
```

**Ban:** BUILD GO without `wireframe_status: LOCKED` on those asset classes.  
**SoT:** skill bodies under seeded `skills/` (+ optional tenant brief under `docs/briefs/`).  
**Distribution:** skills ship with the marketing department pack; a change is a pack PR. Do not rely on MEMORY for procedure.

Related skills: `marketing-wireframe`, `marketing-art-direction`, `marketing-pageforge-author`, `marketing-adversarial-critique`.

## Model policy (orchestration tier default)

**Principle:** Pay judgment where taste/claims/story compound.

1. Marketing **judgment** seats → **PM/Orchestration** tier in `memory/model-matrix.md`.  
2. **Do not** default craft to Coding premium/budget.  
3. Later marketing evals may override matrix.  
4. Resolve live model ids from matrix at run time.

### Labels

| Label | Meaning |
|-------|---------|
Only the fixed set of `board-conventions` section 2; marketing adds no state-carrying label.

| On a craft card | Meaning |
|-------|---------|
| `lane:persona` + the seat's persona as assignee | Required (craft is never `lane:coder`) |
| `tier:premium` | Judgment work: PM/Orchestration tier in the matrix |
| `tier:budget` | Mechanics, only after the downshift criteria |

### Seat defaults

| Seat | Tier |
|------|------|
| Orchestrator / Author / DesignQA / CommercialGate | Judgment → PM/Orchestration |
| DesignQA | Judgment **always** (never downshift) |
| Mechanics export from SHIP’d master | Mechanics after criteria |

### Cost controls (prefer over down-tiering)

1. FIX cap = 2 → escalate with options  
2. Archetype lock before dense build (no soft autolock)  
3. Claims freeze  
4. Reuse SHIP’d masters  
5. Tight briefs  
6. Width ≤4  
7. Measure first-pass SHIP + FIX themes  
8. **SHIP lock + disk-truth EDGE** (below)  

### Downshift criteria (`tier:budget` mechanics — all must be true)

1. Archetype class stable  
2. Briefs repeatable  
3. First-pass craft-SHIP ≥70% over last ≥5 similar assets  
4. Mechanical derivative of craft-SHIP’d master  
5. DesignQA + Orchestrator remain judgment  

---

## SHIP lock + write-freeze (P0 — 2026-08-21 retro)

After DesignQA **SHIP** on a version id:

1. Orchestrator records **canonical hashes** (at minimum labeled-1280 PNG md5; PDF if leave-behind).  
2. Author is **write-frozen** on that version path (HTML master + `out/<slug>/` + GCS assets for that version).  
3. Any change requires Orchestrator **REOPEN**: reason, new version suffix (`-v1.1` / `-v2`), new brief delta if claims move.  
4. **Never** silent overwrite of the same filename after SHIP.  
5. Hub may enforce FS `a-w` + session hard-stop if soft hold fails (lesson VS-05/06).  
6. Rejected thrash hashes stay in discard/; catalog cites canon only.

**False complete is a process failure:** Author must not claim BUILD/FIX complete without disk proof (next section).

---

## Disk-truth EDGE_OUT (P0)

Before DesignQA stamp or Commercial gate, EDGE_OUT on the **card** (and A2A) must include:

| Field | Required |
|-------|----------|
| Openable Pulse URL | Yes |
| GCS HTML + assets paths | Yes |
| Local `out/<version>/` path | Yes |
| **`md5sum` of labeled-1280** (Author shell) | Yes |
| mtime or `ls -la` line | Yes |
| **`grep`/string proof** of locked claim or product-tag lines from HTML | Yes when claims/tags locked |
| Build note path | Yes |

**Orchestrator verifies** md5 + strings on disk (or trusted mirror) **before** routing QA re-stamp or SE.  
Mismatch → reject handoff; do not stamp; do not SE-gate.

---

## Single craft director (P0)

| Phase | Who issues FIX |
|-------|----------------|
| Before first cold QA pack | Orchestrator may clarify brief/archetype only |
| **After first cold pack** | **DesignQA only** issues numbered FIX |
| After 2 FIX loops | Orchestrator escalates **options** (not a third silent redesign) |
| Emergency restore to canon hash | Orchestrator/hub restore — not “improve” |

Orchestrator must **not** run a parallel cold-FIX track that competes with DesignQA after pack-1 (VS-05/06 scar).

---

## Status truth (P0)

Pilot/status replies cite:

1. Freeze / CRAFT-SHIP block in `memory/` or pack `CRAFT-SHIP.md`  
2. **Live** labeled-1280 md5 from disk  
3. Gate table (craft / SE / external)

Do **not** narrate the last emotional A2A claim if it contradicts disk.

---

## Product-tag grammar (brief lock)

At brief lock, declare one:

- **Product names** (e.g. the tenant's product names), or  
- **Service/role lines** (e.g. … · Managed operate)

Mixed grammar without a brief decision is a DesignQA FIX. VS-06 locked **Managed operate** as intentional service line after SE GO — document that choice in brief.

---

## Orchestrator flag scan (every wake)

| Flag | Action |
|------|--------|
| QA + pack ready | DesignQA owned; paths + md5 on card |
| QA + SHIP | Record hashes; Author write-freeze; `## REVIEW approve` on the card, card to Done |
| QA + FIX | Fix brief ≤2; count on EPIC |
| QA + VETO | Escalate options |
| Question / Blockers | Answer on the card; `human-gate` if only a human can clear it |
| Stale In Progress / missing `## REPORT` | Post the missing `## REPORT` (or move to Question / Blockers) before more A2A; the sweep flags what is left |
| Author write after SHIP without REOPEN | Reject; restore canon; hub freeze if repeat |

## Dispatch

1. Own board per asset when multi-card (`board-conventions` lists; `workflow-board` for the standing Content / Website boards)  
2. Handoff brief + taskName  
3. `## DISPATCH` comment on the card (who, brief, `expectBy`); worker answers with `## REPORT`  
4. EDGE_OUT paths + **md5** on card before `sessions_send`  
5. Author moves Build→QA; DesignQA verdict on card  
6. Card-first, chat-second  

## Foundation-first load order (hard rule)

**Before any Author craft begins, the Orchestrator MUST:**

1. Read `docs/marketing/<tenant>-product-marketing.md` (the positioning SoT maintained by `product-marketing-foundation` skill).
2. Confirm `status` is DRAFT or LOCKED. If the file is missing, halt craft and run the foundation skill first.
3. Extract ICP, differentiation, claims freeze, and anti-persona into the brief.
4. Verify no UNVERIFIED claims are scheduled for customer-facing materials without CommercialGate approval.

**This is non-trivial.** Craft produced without reading the SoT will contain freestyle claims, vague ICPs, and unsubstantiated differentiation — all of which are process failures.

### Mechanical push-back checklist for briefs

Before locking a brief, the Orchestrator runs this checklist (from `product-marketing-foundation` § Step 3):

| # | Check | Fail action |
|---|-------|-------------|
| PB1 | ICP in brief matches SoT (specific, not vague) | Reject brief; re-read SoT |
| PB2 | Every claim in brief has proof source or UNVERIFIED tag | Strip unproven claims; CommercialGate if needed |
| PB3 | Anti-persona considered (asset is NOT targeted at them) | Add exclusion note |
| PB4 | Alternative/status quo acknowledged in messaging | Add "vs. status quo" framing |
| PB5 | Differentiation is specific (not "better/faster/ai-powered") | Rewrite from SoT §5 |
| PB6 | Top 3 objections addressed | Pull from SoT §7 |
| PB7 | No fabricated quotes or metrics | Remove immediately |
| PB8 | Claims freeze status checked (CommercialGate-locked vs external-OK) | Route to gate if needed |
| PB9 | Brand tokens referenced from BRAND.md, not re-defined | Pointer only |

Brief lock requires all checks passed or admin-waived with note.

### Skill dependency graph

```
product-marketing-foundation (SoT: docs/marketing/<tenant>-product-marketing.md)
  │
  ├── marketing-team-collaboration (Orchestrator loads SoT before brief)
  │     ├── copy / CRO craft (read SoT first)
  │     ├── launch / campaign craft (read SoT first)
  │     └── DesignQA / CommercialGate (verify against SoT claims)
  │
  └── brand-extraction (complementary — tokens ≠ positioning)
```

**Foundation → craft.** No craft skill produces output without reading the SoT first.

**Craft checklists** (P2): `docs/marketing/checklists/copywriting.md` and `docs/marketing/checklists/cro.md` — before-writing gates for Author seats. Index at `docs/marketing/checklists/README.md`.

## The spine

1. **Foundation load** — Orchestrator reads `docs/marketing/<tenant>-product-marketing.md`; runs push-back checklist
2. **Brief lock** (+ CommercialGate claims if sales-facing) — model posture `judgment` / `pm_orchestration`; product-tag grammar if relevant  
2. **Archetype lock** (Author proposes, Orchestrator accepts) — card Done; no soft autolock  
3. **Build** (Author) — preview + PDF + PNGs + build note + versioned paths + **disk-truth EDGE**  
4. **Design QA** (cold) — SHIP | FIX | VETO; max **2** FIX; only QA issues FIX after pack-1  
5. **SHIP lock** — hashes recorded; Author write-freeze  
6. **Commercial 5-sec** if sales-facing  
7. **Human external-OK** before customer/prod  
8. **Publish pack** (default: labeled-only PDF; bare = embed)  
9. **Closeout scorecard → T8**

## Hard rules

- Implement ≠ verify  
- Orchestrator does not default-build when Author exists  
- Loop thrash = process failure (cap 2)  
- One canonical thread per asset  
- No prod/customer send without HumanExternalOK  
- Claims freeze in craft  
- Evidence over prose (**md5 on disk**)  
- **No post-SHIP overwrite without REOPEN**  
- **No coding lanes on craft seats**  
- **Judgment = PM/Orchestration, not coding premium**  
- Planka-native EDGE handoff  

## Topology recipes

```text
recipe: R_mkt_diagram | R_mkt_leavebehind
topology: T1_pipeline + T7_implement_verify + T8_improve
width_budget: 3
critical_path: brief → archetype → build → qa → ship-lock → (se) → external-ok → publish
human_edges: [external-ok]
risk_class: R0|R1|R2
model_posture: judgment_default
model_tier: pm_orchestration
```

| Recipe | When |
|--------|------|
| `R_mkt_leavebehind` | Brochure / one-pager |
| `R_mkt_diagram` | Diagram / framework visual |
| `R_mkt_web_module` | Site module; human edge = prod promote |
| `R_domain_deck` / `R_launch_content` | Deck / launch |
| `R_mkt_campaign` | Multi-asset GTM |
| `T8_improve` | Closeout patches |

Default width ≤4.

## Planka bus

Lists, labels, card brief and comment shapes are `board-conventions` (the seven project-board
lists `Backlog` · `In Progress` · `QA` · `Question` · `Blockers` · `Admin Review` · `Done`; no
other list set). Orchestrator only moves to `Done` after verification evidence.

### Card brief minimum

The `board-conventions` work-card brief (`## GOAL` · `## ACCEPTANCE` · `## OWNS` · `## INPUTS` ·
`## CONSTRAINTS` · `## BUDGET` · `## TIER` · `## REPORT`); EDGE_IN goes in `## INPUTS`, EDGE_OUT
(+ md5 fields when craft pack) in `## ACCEPTANCE`. Labels as in Labels above.

## Design QA / Commercial

- Full craft: `marketing-design-qa`  
- DesignQA at judgment always  
- SE: “Would I send this?” — not pixels  

## Closeout scorecard

```markdown
## TOPOLOGY_SCORECARD
- recipe / topology:
- model_posture / model_tier:
- model_ids_used:
- first_pass_ship: yes/no
- loops_used: 0–2
- kickbacks:
- ship_lock_hashes:
- planka_bus_ok / disk_truth_ok:
- archetype_reused:
- t8_log_appended:
- residuals / skill_patch_candidates:
```

**T8 log:** `docs/marketing-asset-improvement-log.md`

## RACI (example)

| Step | Requestor | Orchestrator | Author | DesignQA | Commercial |
|------|-----------|--------------|--------|----------|------------|
| Brief lock | C | R/A | I | I | C/R claims if sales |
| Archetype | I | A | R | C | I |
| Build | I | C | R | I | I |
| Design QA | I | I | C (FIX) | R/A | I |
| SHIP lock | I | R/A | C (freeze) | C | I |
| Commercial 5-sec | I | C | I | I | R/A |
| External-OK | A | R (ask) | I | I | C |
| T8 closeout | I | R | C | C | C |

## Anti-patterns

- Coding budget/premium on Designer/QA  
- Unbounded polish / post-SHIP thrash  
- Author self-SHIP / DesignQA redesigns  
- Chat as system of record  
- Complete without md5 on disk  
- Orchestrator parallel FIX after cold pack-1  
- Separate marketing coding orchestration fork  

## Verification (skill applied)

- [ ] SHIP lock + write-freeze  
- [ ] Disk-truth EDGE (md5 + grep)  
- [ ] Single craft director after pack-1  
- [ ] Status from freeze + live md5  
- [ ] Product-tag grammar at brief  
- [ ] Judgment → PM/Orchestration  
- [ ] Spine + FIX cap 2 + T8  

# marketing-team-collaboration — board + sweep delta (merge)

**Merge into live skill** — do not replace full spine / model policy / SHIP-lock body.

## Dedicated board per asset 

Every non-trivial marketing asset / gym family:

1. **Own project board** in the `Marketing` Planka project (`board-conventions` section 0; `Cross-department` only when the spoke admin drives cross-department work) with the `board-conventions` lists and fixed labels. Personas never create Planka projects: a missing `Marketing` project is a blocker per `human-gate`, not a reason to use another project
2. EPIC (with its `## STATE` block) + stage cards only on that board; every card carries `## GOAL / ACCEPTANCE / OWNS`
3. On finish: **archive** board through `project-close` (keep history; declutter active space)
4. Standing workflow boards (Content / Website / Layout Catalog index, `workflow-board`) live in the same `Marketing` project

## Stale protection is the sweep, not a watchdog

There is no registry to fill and no marker to remember: the platform's hourly **no-model sweep** reads
lists, labels, due dates and the `## REPORT` / `## REVIEW` comment shapes on every board, posts
`## SWEEP <rule>` on what it finds and moves a card stalled three times to Admin Review. A card is
healthy when its last move came with a `## REPORT`; a card in In Progress without one is the defect.

### Same turn as board create (illegal to skip)

Create the board through the boards MCP tools with the `board-conventions` lists and labels
(`planka_create_board_from_template` with `project: "Marketing"`), then the EPIC card with its `## STATE` block
and the stage cards with disjoint `## OWNS`. Nothing else to register.

### Same turn as every A2A / sub-agent card dispatch

```
## DISPATCH
who: <persona>   brief: <path or card>   taskName: …   sessionKey: <parent>   expectBy: <ISO>
```

For a bounded sub-agent job, put `BRIEF`, `BUDGET` (`runner: subagent` and `budget_usd`), and
`SCOPE` (`agent: <seat>`) on the card and ask `main` to dispatch it via the Control API.
Worker: `## REPORT` on the card when it moves it (to QA, Question or Blockers) · Orch: `## REVIEW approve` after real verify, card to Done.  
Iris / Diana / Quinton A2A is **not** exempt.

### CLOSEOUT

`project-close`: retro on the EPIC, `status: done` in `## STATE`, archive the Planka board.

## Refs

- `board-conventions` (lists, labels, `## STATE`, `## REPORT`, `## REVIEW`, `## SWEEP`)
- `card-execute`, `coder-dispatch`, `project-close`, `workflow-board`, the boards MCP tools

## Closeout / T8 — MANDATORY every marketing project 

**Planka does not auto-retro.** T8 cards are inert until orch runs them.  
**Illegal:** EPIC `status: done` without T8 artifacts on any non-trivial marketing board.

### Trigger (same turn — no waiting for “should we retro?”)

the tenant admin **APPROVED** / CLEAR on human-review, **or** Marketing GO with craft closed, **or** the tenant admin STOP/cancel with lessons.

### Orch checklist (hard)

1. Lane-move human-review / craft cards → Done as appropriate  
2. Open T8 / Closeout card → In Progress  
3. File `docs/briefs/YYYY-MM-DD-<asset>-retro.md`  
4. Append `docs/marketing-asset-improvement-log.md`  
5. Map misses → wire / brief / author / QA / harness / skill  
6. **Sophia reviews** skill patch recommendations (orchestrator judgment gate)  
7. `skill_workshop` proposals for accepted patches  
8. **Skill promotion** via a Control API `skill-promotion` request for durable fleet rollout, not spoke-workspace-only
9. Propose skill text changes as a pack PR (or a `skill-promotion` request) while the hub applies  
10. Mark T8 Done; only then EPIC closeout / thread close as appropriate  

Policy SoT: `docs/briefs/2026-08-28-marketing-t8-hub-rollout-policy.md`

### Plan-time

Every multi-card marketing board **must** include a T8/Closeout card at cut (`T8_improve` or closeout unit).

### Comment pickup

Planka comments are **not** auto-watched. Pickup = @mention (`planka_list_mentions`), `sessions_send`, or the sweep's finding; no polling loop.

### One board SoT per asset

Dedicated gym/asset board only; no silent dual pilot+dedicated stage cards.

### Gym packs vs catalog

Primary goal of golden-clone gym = **sharpen skills**. Do **not** default-promote training clones into customer/Sales catalogs. Light gym pack index + skill/archetype lessons only; net-new BW leave-behinds earn real catalog rows.
